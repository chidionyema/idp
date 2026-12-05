//! # Secure time (spec §4)
//!
//! Rules from the v2.0 spec:
//!
//! - `received_ts` — produced by *this* clock — is authoritative; `device_ts`
//!   is advisory and only ever degrades confidence (F-TIME-2, see `schema`).
//! - F-TIME-1: a backwards wall-clock step must never move the trusted
//!   timeline backwards. The clock *holds* on the monotonic projection and
//!   degrades `time_confidence`. Cross-scope authority actions refuse to
//!   execute on degraded time (fail-closed, see `policy`).
//!
//! Day-one invariant #4 (from the Python reference review): the hold-at value
//! must be derived from pre-call state (last wall + monotonic projection)
//! *before* any stored anchor is mutated, so a hold can never be poisoned by
//! an already-updated value. [`TrustedClock::step_at`] is the deterministic
//! core; tests drive it with explicit `(wall, mono)` pairs.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// How much we trust the current timeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeConfidence {
    /// Wall and monotonic agree; authority actions may run.
    Synced,
    /// A backwards step was absorbed; cross-scope execution refuses.
    Degraded,
    /// No usable timeline (e.g. exhausted scripted clock in tests).
    Unknown,
}

impl TimeConfidence {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Synced => "synced",
            Self::Degraded => "degraded",
            Self::Unknown => "unknown",
        }
    }
}

/// A timestamp plus the confidence it was produced with.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedNow {
    pub ts_ms: u64,
    pub confidence: TimeConfidence,
}

/// Sane wall readings required after a hold before confidence is restored.
pub const SANE_READS_BEFORE_RESYNC: u32 = 10;

/// Backwards steps absorbed by this clock since construction (diagnostics).
#[derive(Debug)]
pub struct TrustedClock {
    started: bool,
    last_wall_ms: u64,
    anchor: Instant,
    max_backstep_ms: u64,
    confidence: TimeConfidence,
    backsteps_seen: u32,
    sane_reads: u32,
}

impl TrustedClock {
    /// `max_backstep_ms` — wall steps smaller than this are absorbed without
    /// degrading confidence (NTP slewing); larger steps trigger the hold.
    pub fn new(max_backstep_ms: u64) -> Self {
        Self {
            started: false,
            last_wall_ms: system_now_ms(),
            anchor: Instant::now(),
            max_backstep_ms,
            confidence: TimeConfidence::Synced,
            backsteps_seen: 0,
            sane_reads: 0,
        }
    }

    /// Deterministic core: caller supplies both the wall reading and the
    /// monotonic elapsed-since-anchor reading. Production uses
    /// [`TrustedClock::trusted_now`]; tests use this directly.
    pub fn step_at(&mut self, wall_ms: u64, mono_ms: u64) -> TrustedNow {
        // First reading: adopt the wall clock as the timeline origin.
        if !self.started {
            self.started = true;
            self.last_wall_ms = wall_ms;
            self.sane_reads = 0;
            return TrustedNow { ts_ms: wall_ms, confidence: self.confidence };
        }
        let expected = self.last_wall_ms.saturating_add(mono_ms);
        if wall_ms.saturating_add(self.max_backstep_ms) < expected {
            // F-TIME-1: wall clock stepped backwards beyond tolerance
            // (NTP correction, VM resume, or attack). Hold on the monotonic
            // projection. INVARIANT #4: hold-at is computed from pre-call
            // state only — no stored field has been mutated yet.
            let hold_at = expected;
            self.confidence = TimeConfidence::Degraded;
            self.backsteps_seen = self.backsteps_seen.saturating_add(1);
            self.sane_reads = 0;
            self.last_wall_ms = hold_at;
            return TrustedNow { ts_ms: hold_at, confidence: self.confidence };
        }
        // Plausible reading (forward jump, or backstep within tolerance).
        // Stored wall never regresses even inside tolerance.
        self.last_wall_ms = wall_ms.max(self.last_wall_ms);
        self.sane_reads = self.sane_reads.saturating_add(1);
        if self.confidence == TimeConfidence::Degraded
            && self.sane_reads >= SANE_READS_BEFORE_RESYNC
        {
            self.confidence = TimeConfidence::Synced;
            self.backsteps_seen = 0;
            self.sane_reads = 0;
        }
        TrustedNow { ts_ms: self.last_wall_ms, confidence: self.confidence }
    }

    /// Production entry point: reads the real clocks.
    pub fn trusted_now(&mut self) -> TrustedNow {
        let mono_ms = self.anchor.elapsed().as_millis() as u64;
        let out = self.step_at(system_now_ms(), mono_ms);
        self.anchor = Instant::now();
        out
    }

    pub fn confidence(&self) -> TimeConfidence {
        self.confidence
    }

    pub fn backsteps_seen(&self) -> u32 {
        self.backsteps_seen
    }
}

/// Anything that can serve trusted time. The engine depends on this trait, so
/// production (system clock) and tests (scripted clock) share one code path.
pub trait TimeSource {
    fn now(&mut self) -> TrustedNow;
    fn confidence(&self) -> TimeConfidence;
}

impl TimeSource for TrustedClock {
    fn now(&mut self) -> TrustedNow {
        self.trusted_now()
    }
    fn confidence(&self) -> TimeConfidence {
        self.confidence
    }
}

/// Scripted clock for deterministic tests: yields the given readings in order,
/// then repeats the last one forever.
pub struct ScriptedClock {
    steps: VecDeque<TrustedNow>,
    last: Option<TrustedNow>,
}

impl ScriptedClock {
    pub fn new(steps: Vec<TrustedNow>) -> Self {
        Self { steps: steps.into(), last: None }
    }
}

impl TimeSource for ScriptedClock {
    fn now(&mut self) -> TrustedNow {
        if let Some(n) = self.steps.pop_front() {
            self.last = Some(n);
            n
        } else {
            self.last
                .unwrap_or(TrustedNow { ts_ms: 0, confidence: TimeConfidence::Unknown })
        }
    }
    fn confidence(&self) -> TimeConfidence {
        self.last.map(|n| n.confidence).unwrap_or(TimeConfidence::Unknown)
    }
}

/// Mutable shared test clock: tests hold a clone, the engine holds the trait
/// object. Lets integration tests move time forward deterministically.
#[derive(Clone)]
pub struct SharedTestClock(Arc<Mutex<TestClockState>>);

#[derive(Debug)]
struct TestClockState {
    now_ms: u64,
    confidence: TimeConfidence,
}

impl SharedTestClock {
    pub fn new(now_ms: u64) -> Self {
        Self(Arc::new(Mutex::new(TestClockState { now_ms, confidence: TimeConfidence::Synced })))
    }
    pub fn set(&self, now_ms: u64) {
        self.0.lock().expect("test clock lock").now_ms = now_ms;
    }
    pub fn set_confidence(&self, confidence: TimeConfidence) {
        self.0.lock().expect("test clock lock").confidence = confidence;
    }
    pub fn get(&self) -> (u64, TimeConfidence) {
        let s = self.0.lock().expect("test clock lock");
        (s.now_ms, s.confidence)
    }
}

impl TimeSource for SharedTestClock {
    fn now(&mut self) -> TrustedNow {
        let s = self.0.lock().expect("test clock lock");
        TrustedNow { ts_ms: s.now_ms, confidence: s.confidence }
    }
    fn confidence(&self) -> TimeConfidence {
        self.0.lock().expect("test clock lock").confidence
    }
}

/// Milliseconds since the Unix epoch; 0 if the clock is pre-epoch (never in
/// practice, but a panic here would take down the node — 0 degrades instead).
pub fn system_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Convenience for the background loop cadence.
pub const TICK_SLEEP: Duration = Duration::from_secs(5);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_jump_is_accepted_and_resyncs() {
        let mut c = TrustedClock::new(2_000);
        let a = c.step_at(1_000, 0);
        assert_eq!((a.ts_ms, a.confidence), (1_000, TimeConfidence::Synced));
        // Wall jumps far ahead of the monotonic projection: accept (NTP step).
        let b = c.step_at(9_000, 1_000);
        assert_eq!(b.ts_ms, 9_000);
        assert_eq!(b.confidence, TimeConfidence::Synced);
    }

    #[test]
    fn small_backstep_within_tolerance_does_not_regress() {
        let mut c = TrustedClock::new(2_000);
        c.step_at(10_000, 0);
        let b = c.step_at(9_500, 1_000); // 500 ms backstep, inside tolerance
        assert_eq!(b.ts_ms, 10_000, "served time never regresses");
        assert_eq!(b.confidence, TimeConfidence::Synced);
    }

    /// F-TIME-1: a large backwards wall step holds on the monotonic
    /// projection and degrades confidence.
    #[test]
    fn big_backstep_holds_and_degrades_f_time_1() {
        let mut c = TrustedClock::new(2_000);
        c.step_at(10_000, 0);
        let b = c.step_at(1_000, 5_000);
        assert_eq!(b.ts_ms, 15_000);
        assert_eq!(b.confidence, TimeConfidence::Degraded);
        assert_eq!(c.backsteps_seen(), 1);
    }

    /// INVARIANT #4 (day-one): the hold-at value is derived from pre-call
    /// state (last wall + monotonic projection), never from an anchor the
    /// same call already mutated. This is the exact bug class found in the
    /// Python `trusted_now()`.
    #[test]
    fn hold_value_derived_from_pre_call_state_invariant_4() {
        let mut c = TrustedClock::new(2_000);
        c.step_at(10_000, 0);
        let last_wall_before = 10_000u64;
        let mono = 5_000u64;
        let expected_before_mutation = last_wall_before + mono;
        let b = c.step_at(1_000, mono);
        assert_eq!(b.ts_ms, expected_before_mutation);
        // A subsequent hold continues on the held timeline, still monotone.
        let d = c.step_at(1_000, 1_000);
        assert_eq!(d.ts_ms, expected_before_mutation + 1_000);
        assert_eq!(d.confidence, TimeConfidence::Degraded);
    }

    /// The served timeline never regresses regardless of the wall step.
    #[test]
    fn served_time_never_regresses_under_hostile_steps() {
        let mut c = TrustedClock::new(2_000);
        let steps = [
            (10_000u64, 0u64),
            (9_000, 100),
            (1, 2),
            (99_999, 3),
            (99_000, 4),
            (2, 5),
            (100_000, 6),
            (5, 7),
            (101_000, 8),
            (100_500, 9),
        ];
        let mut prev = 0u64;
        for (w, m) in steps {
            let n = c.step_at(w, m);
            assert!(n.ts_ms >= prev, "regression at wall={w} mono={m}");
            prev = n.ts_ms;
        }
    }

    /// Confidence is only restored after sustained sanity, not instantly.
    #[test]
    fn recovery_requires_sustained_sanity() {
        let mut c = TrustedClock::new(2_000);
        c.step_at(10_000, 0);
        let d = c.step_at(1_000, 5_000);
        assert_eq!(d.confidence, TimeConfidence::Degraded);
        // Wall must catch up past the held timeline to count as sane.
        for i in 1..SANE_READS_BEFORE_RESYNC {
            let r = c.step_at(20_000 + u64::from(i) * 100, 100);
            assert_eq!(r.confidence, TimeConfidence::Degraded, "read {i}");
        }
        let r = c.step_at(21_000, 100);
        assert_eq!(r.confidence, TimeConfidence::Synced);
    }

    #[test]
    fn scripted_clock_repeats_last_when_exhausted() {
        let mut s =
            ScriptedClock::new(vec![TrustedNow { ts_ms: 5, confidence: TimeConfidence::Synced }]);
        assert_eq!(s.now().ts_ms, 5);
        assert_eq!(s.now().ts_ms, 5);
    }

    #[test]
    fn shared_test_clock_is_mutably_scripted() {
        let c = SharedTestClock::new(1_000);
        let mut boxed: Box<dyn TimeSource + Send> = Box::new(c.clone());
        assert_eq!(boxed.now().ts_ms, 1_000);
        c.set(2_000);
        c.set_confidence(TimeConfidence::Degraded);
        let n = boxed.now();
        assert_eq!((n.ts_ms, n.confidence), (2_000, TimeConfidence::Degraded));
        assert_eq!(boxed.confidence(), TimeConfidence::Degraded);
    }

    /// The production wrapper never panics and never regresses.
    #[test]
    fn production_wrapper_advances_monotonically() {
        let mut c = TrustedClock::new(2_000);
        let a = c.trusted_now();
        std::thread::sleep(Duration::from_millis(2));
        let b = c.trusted_now();
        assert!(b.ts_ms >= a.ts_ms);
    }
}
