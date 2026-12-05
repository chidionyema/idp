//! # Bounded in-process event bus (spec §11)
//!
//! Slow consumers never block the engine: a full queue **drops** and the drop
//! is *counted and reported* — never silent (F-BUS-1).
//!
//! Day-one invariants #3 and #5 (from the Python reference review): the loss
//! callback was an optional setter that was never wired, and when it *was*
//! finally called its signature didn't match the handler. In Rust:
//!
//! - #3 — the callback is a **constructor argument**: a `Bus` cannot exist
//!   without loss reporting being wired;
//! - #5 — the callback signature is fixed by the type alias: `(topic,
//!   cumulative_count)` — exactly what the estate aggregator consumes.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use serde_json::Value;

/// `topic`, cumulative dropped count for that topic (invariant #5).
pub type LossCallback = Arc<dyn Fn(&str, u64) + Send + Sync>;

#[derive(Clone)]
pub struct QueueHandle {
    q: Arc<Mutex<VecDeque<Value>>>,
    cap: usize,
}

impl QueueHandle {
    pub fn poll(&self) -> Option<Value> {
        self.q.lock().expect("bus queue lock").pop_front()
    }
    pub fn len(&self) -> usize {
        self.q.lock().expect("bus queue lock").len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn capacity(&self) -> usize {
        self.cap
    }
}

pub struct Bus {
    topics: HashMap<String, Vec<QueueHandle>>,
    loss_counts: HashMap<String, u64>,
    total_dropped: u64,
    on_loss: LossCallback,
}

impl Bus {
    /// INVARIANT #3: the loss reporter is required at construction. There is
    /// no setter to forget.
    pub fn new(on_loss: LossCallback) -> Self {
        Self { topics: HashMap::new(), loss_counts: HashMap::new(), total_dropped: 0, on_loss }
    }

    pub fn subscribe(&mut self, topic: &str, capacity: usize) -> QueueHandle {
        let h = QueueHandle { q: Arc::new(Mutex::new(VecDeque::new())), cap: capacity.max(1) };
        self.topics.entry(topic.to_string()).or_default().push(h.clone());
        h
    }

    pub fn publish(&mut self, topic: &str, payload: Value) {
        let mut dropped = 0u64;
        if let Some(subs) = self.topics.get(topic) {
            for q in subs {
                let mut guard = q.q.lock().expect("bus queue lock");
                if guard.len() < q.cap {
                    guard.push_back(payload.clone());
                } else {
                    dropped += 1;
                }
            }
        }
        if dropped > 0 {
            let entry = self.loss_counts.entry(topic.to_string()).or_insert(0);
            *entry += dropped;
            let cumulative = *entry;
            self.total_dropped += dropped;
            // Invariants #3 + #5: report every drop, with (topic, count).
            (self.on_loss)(topic, cumulative);
        }
    }

    pub fn loss_count(&self, topic: &str) -> u64 {
        self.loss_counts.get(topic).copied().unwrap_or(0)
    }

    pub fn loss_counts(&self) -> &HashMap<String, u64> {
        &self.loss_counts
    }

    pub fn total_dropped(&self) -> u64 {
        self.total_dropped
    }

    pub fn subscriber_count(&self, topic: &str) -> usize {
        self.topics.get(topic).map(|v| v.len()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex as StdMutex;

    #[test]
    fn publish_poll_roundtrip() {
        let mut bus = Bus::new(Arc::new(|_, _| {}));
        let h = bus.subscribe("events", 8);
        bus.publish("events", json!({"seq": 1}));
        bus.publish("events", json!({"seq": 2}));
        assert_eq!(h.poll().unwrap(), json!({"seq": 1}));
        assert_eq!(h.poll().unwrap(), json!({"seq": 2}));
        assert!(h.poll().is_none());
    }

    /// F-BUS-1: slow consumer → drops counted, not silent.
    #[test]
    fn slow_consumer_drops_counted_f_bus_1() {
        let mut bus = Bus::new(Arc::new(|_, _| {}));
        let h = bus.subscribe("events", 2);
        for i in 0..5 {
            bus.publish("events", json!({"i": i}));
        }
        assert_eq!(h.len(), 2, "queue holds only capacity");
        assert_eq!(bus.loss_count("events"), 3);
        assert_eq!(bus.total_dropped(), 3);
    }

    /// Invariants #3 + #5: the callback fires on drops and carries
    /// (topic, cumulative count) — and it was wired at construction.
    #[test]
    fn loss_callback_carries_topic_and_cumulative_count_invariants_3_5() {
        let calls: Arc<StdMutex<Vec<(String, u64)>>> = Arc::new(StdMutex::new(Vec::new()));
        let sink = calls.clone();
        let mut bus = Bus::new(Arc::new(move |topic: &str, count: u64| {
            sink.lock().unwrap().push((topic.to_string(), count));
        }));
        let h = bus.subscribe("events", 1);
        bus.publish("events", json!(1)); // fits
        bus.publish("events", json!(2)); // drop #1
        bus.publish("events", json!(3)); // drop #2
        bus.publish("events", json!(4)); // drop #3
        assert_eq!(h.len(), 1);
        let got = calls.lock().unwrap().clone();
        assert_eq!(
            got,
            vec![
                ("events".to_string(), 1),
                ("events".to_string(), 2),
                ("events".to_string(), 3),
            ],
            "cumulative per-topic counts, one call per publishing drop-batch"
        );
        drop(h);
    }

    #[test]
    fn topics_counted_separately() {
        let count = Arc::new(AtomicU64::new(0));
        let c2 = count.clone();
        let mut bus = Bus::new(Arc::new(move |_, _| {
            c2.fetch_add(1, Ordering::SeqCst);
        }));
        let a = bus.subscribe("a", 1);
        let b = bus.subscribe("b", 1);
        bus.publish("a", json!(1));
        bus.publish("a", json!(2));
        bus.publish("a", json!(3));
        bus.publish("b", json!(1));
        assert_eq!(bus.loss_count("a"), 2);
        assert_eq!(bus.loss_count("b"), 0);
        assert_eq!(a.len(), 1);
        assert_eq!(b.len(), 1);
        assert_eq!(count.load(Ordering::SeqCst), 2, "callback fired for topic a only, once per drop-batch");
    }

    #[test]
    fn publish_to_unknown_topic_is_not_an_error() {
        let mut bus = Bus::new(Arc::new(|_, _| {}));
        bus.publish("void", json!({}));
        assert_eq!(bus.total_dropped(), 0);
        assert_eq!(bus.subscriber_count("void"), 0);
    }
}
