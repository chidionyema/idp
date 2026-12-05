//! # BLE GATT payload decoding
//!
//! Decoders for the standard Bluetooth SIG characteristics Tempo consumes.
//! These are pure byte-in/value-out functions — fully testable without any
//! radio hardware. The radio transport lives in [`crate::ble_btleplug`]
//! (feature `ble`) and is exercised by the physical spike (F-HW-1..3).

use serde::Serialize;

#[derive(Clone, Debug, PartialEq)]
pub enum DecodeError {
    TooShort(String),
    Invalid(String),
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooShort(d) => write!(f, "payload too short: {d}"),
            Self::Invalid(d) => write!(f, "invalid payload: {d}"),
        }
    }
}

impl std::error::Error for DecodeError {}

/// Decoded Heart Rate Measurement (characteristic 0x2A37).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct HrMeasurement {
    pub bpm: u16,
    /// Energy Expended field (kilojoules), present when flags bit 3 set.
    pub energy_kj: Option<u16>,
    /// RR-Interval raw values (1/1024 s units), present when flags bit 4 set.
    pub rr_intervals: Vec<u16>,
}

/// Decode a Heart Rate Measurement per the Bluetooth SIG GATT spec:
///
/// - flags bit 0 (0x01): heart rate value format — 0 = u8, 1 = u16 LE
/// - flags bit 3 (0x08): Energy Expended (u16 LE) present
/// - flags bit 4 (0x10): one or more RR-Intervals (u16 LE each) present
pub fn decode_hr_measurement(data: &[u8]) -> Result<HrMeasurement, DecodeError> {
    let Some(&flags) = data.first() else {
        return Err(DecodeError::TooShort("missing flags octet".into()));
    };
    let mut i = 1usize;
    let bpm: u16 = if flags & 0x01 != 0 {
        let b = data
            .get(i..i + 2)
            .ok_or_else(|| DecodeError::TooShort("u16 bpm truncated".into()))?;
        i += 2;
        u16::from_le_bytes([b[0], b[1]])
    } else {
        let v = *data.get(i).ok_or_else(|| DecodeError::TooShort("u8 bpm missing".into()))?;
        i += 1;
        u16::from(v)
    };
    let energy_kj = if flags & 0x08 != 0 {
        let b = data
            .get(i..i + 2)
            .ok_or_else(|| DecodeError::TooShort("energy expended truncated".into()))?;
        i += 2;
        Some(u16::from_le_bytes([b[0], b[1]]))
    } else {
        None
    };
    let mut rr_intervals = Vec::new();
    if flags & 0x10 != 0 {
        while i + 2 <= data.len() {
            rr_intervals.push(u16::from_le_bytes([data[i], data[i + 1]]));
            i += 2;
        }
    }
    if bpm == 0 {
        // Per spec 0 is not a valid measurement; treat as sensor artifact and
        // surface an error (the caller may raise an anomaly instead).
        return Err(DecodeError::Invalid(
            "bpm of 0 is not a valid measurement (likely sensor artifact, F-HW-2)".into(),
        ));
    }
    Ok(HrMeasurement { bpm, energy_kj, rr_intervals })
}

/// Decode a Battery Level (characteristic 0x2A19): one octet, 0–100.
pub fn decode_battery_level(data: &[u8]) -> Result<u8, DecodeError> {
    match data.first() {
        Some(v) if *v <= 100 => Ok(*v),
        Some(v) => Err(DecodeError::Invalid(format!("battery level {v} exceeds 100%"))),
        None => Err(DecodeError::TooShort("empty battery payload".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn u8_bpm_format() {
        let m = decode_hr_measurement(&[0x00, 72]).unwrap();
        assert_eq!(m.bpm, 72);
        assert_eq!(m.energy_kj, None);
        assert!(m.rr_intervals.is_empty());
    }

    #[test]
    fn u16_bpm_format_little_endian() {
        // flags 0x01 → u16 LE; 0x0148 = 328
        let m = decode_hr_measurement(&[0x01, 0x48, 0x01]).unwrap();
        assert_eq!(m.bpm, 328);
    }

    #[test]
    fn energy_expended_field_parsed() {
        // flags 0b00001001: u16 bpm + energy; bpm=0x003C=60, energy=0x012E=302
        let m = decode_hr_measurement(&[0x09, 0x3C, 0x00, 0x2E, 0x01]).unwrap();
        assert_eq!(m.bpm, 60);
        assert_eq!(m.energy_kj, Some(302));
        assert!(m.rr_intervals.is_empty());
    }

    #[test]
    fn rr_intervals_parsed() {
        // flags 0b00010001: u16 bpm + RR; bpm=72, rr=[1024, 512]
        let m = decode_hr_measurement(&[0x11, 0x48, 0x00, 0x00, 0x04, 0x00, 0x02]).unwrap();
        assert_eq!(m.bpm, 72);
        assert_eq!(m.rr_intervals, vec![1024, 512]);
    }

    #[test]
    fn truncated_u16_bpm_is_error() {
        assert!(matches!(decode_hr_measurement(&[0x01, 0x48]), Err(DecodeError::TooShort(_))));
    }

    #[test]
    fn empty_payload_is_error() {
        assert!(matches!(decode_hr_measurement(&[]), Err(DecodeError::TooShort(_))));
    }

    /// Zero bpm is not a measurement — surfacing it as an error lets the
    /// engine raise an anomaly instead of logging a bogus reading (F-HW-2).
    #[test]
    fn zero_bpm_is_invalid_f_hw_2() {
        assert!(matches!(decode_hr_measurement(&[0x00, 0x00]), Err(DecodeError::Invalid(_))));
    }

    #[test]
    fn battery_level_decode() {
        assert_eq!(decode_battery_level(&[85]).unwrap(), 85);
        assert_eq!(decode_battery_level(&[0]).unwrap(), 0);
        assert_eq!(decode_battery_level(&[100]).unwrap(), 100);
        assert!(matches!(decode_battery_level(&[101]), Err(DecodeError::Invalid(_))));
        assert!(matches!(decode_battery_level(&[]), Err(DecodeError::TooShort(_))));
    }
}
