//! Epoch-based millennial time representation for MERIDIAN CHRONOS.
//!
//! Signed 64-bit nanosecond counters overflow after `i64::MAX` ns (~292.47 Gregorian years).
//! Chronos obligations span milliseconds (1 ms) to millennia (1,000+ years) and 10,000-year
//! stress simulations, so every timestamp is represented as `(epoch_millennia: i64, sub_millennium_ns: u128)`
//! normalized to `[0, NS_PER_MILLENNIUM)`.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

pub const NS_PER_MS: u128 = 1_000_000;
pub const NS_PER_SEC: u128 = 1_000_000_000;
pub const NS_PER_MIN: u128 = 60 * NS_PER_SEC;
pub const NS_PER_HOUR: u128 = 60 * NS_PER_MIN;
pub const NS_PER_DAY: u128 = 24 * NS_PER_HOUR;
/// Mean Gregorian year = 365.2425 days = 31,556,952 seconds.
pub const SECS_PER_YEAR: u128 = 31_556_952;
pub const NS_PER_YEAR: u128 = SECS_PER_YEAR * NS_PER_SEC;
pub const NS_PER_MILLENNIUM: u128 = 1_000 * NS_PER_YEAR;

/// Approximate years until signed 64-bit nanosecond overflow (`i64::MAX / NS_PER_YEAR`).
pub const I64_NS_MAX: u128 = i64::MAX as u128;

/// Returns true iff `years` Gregorian years expressed in nanoseconds exceeds `i64::MAX`.
pub fn i64_nanos_overflows_years(years: u64) -> bool {
    (years as u128).saturating_mul(NS_PER_YEAR) > I64_NS_MAX
}

/// Epoch-based nanosecond timestamp capable of representing > 9e18 millennia with 1 ns resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ChronosTime {
    pub epoch_millennia: i64,
    pub sub_millennium_ns: u128,
}

impl ChronosTime {
    pub const ZERO: Self = Self {
        epoch_millennia: 0,
        sub_millennium_ns: 0,
    };

    pub fn from_ns(total_ns: u128) -> Self {
        let millennia = (total_ns / NS_PER_MILLENNIUM) as i64;
        let rem = total_ns % NS_PER_MILLENNIUM;
        Self {
            epoch_millennia: millennia,
            sub_millennium_ns: rem,
        }
    }

    pub fn from_years(years: u64) -> Self {
        let millennia = (years / 1_000) as i64;
        let rem_years = (years % 1_000) as u128;
        Self {
            epoch_millennia: millennia,
            sub_millennium_ns: rem_years * NS_PER_YEAR,
        }
    }

    pub fn from_millis(ms: u128) -> Self {
        Self::from_ns(ms.saturating_mul(NS_PER_MS))
    }

    pub fn add_ns(self, delta_ns: u128) -> Self {
        let sum = self.sub_millennium_ns + (delta_ns % NS_PER_MILLENNIUM);
        let extra_m = (delta_ns / NS_PER_MILLENNIUM) + (sum / NS_PER_MILLENNIUM);
        Self {
            epoch_millennia: self.epoch_millennia.saturating_add(extra_m as i64),
            sub_millennium_ns: sum % NS_PER_MILLENNIUM,
        }
    }

    pub fn checked_sub(self, earlier: Self) -> Option<u128> {
        if self < earlier {
            return None;
        }
        let m_diff = (self.epoch_millennia - earlier.epoch_millennia) as u128;
        if self.sub_millennium_ns >= earlier.sub_millennium_ns {
            Some(
                m_diff
                    .checked_mul(NS_PER_MILLENNIUM)?
                    .checked_add(self.sub_millennium_ns - earlier.sub_millennium_ns)?,
            )
        } else {
            let borrow = earlier.sub_millennium_ns - self.sub_millennium_ns;
            let whole = (m_diff - 1).checked_mul(NS_PER_MILLENNIUM)?;
            whole.checked_add(NS_PER_MILLENNIUM - borrow)
        }
    }

    /// Total nanoseconds since epoch 0 for non-negative timestamps fitting in `u128` (~10^19 years).
    pub fn to_total_ns_u128(self) -> Option<u128> {
        if self.epoch_millennia < 0 {
            return None;
        }
        (self.epoch_millennia as u128)
            .checked_mul(NS_PER_MILLENNIUM)?
            .checked_add(self.sub_millennium_ns)
    }
}

impl Ord for ChronosTime {
    fn cmp(&self, other: &Self) -> Ordering {
        self.epoch_millennia
            .cmp(&other.epoch_millennia)
            .then_with(|| self.sub_millennium_ns.cmp(&other.sub_millennium_ns))
    }
}

impl PartialOrd for ChronosTime {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
