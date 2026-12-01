//! Conversion between Windows `FILETIME` and Unix epoch seconds, the scale used for file dates
//! over IPC and in the thumbnail cache key.

use windows::Win32::Foundation::FILETIME;

const TICKS_PER_SECOND: u64 = 10_000_000;
/// Seconds from 1601-01-01, the start of the `FILETIME` scale, to the Unix epoch.
const SECONDS_BEFORE_UNIX_EPOCH: u64 = 11_644_473_600;

/// Times before the Unix epoch become zero, as in [`crate::utils::modified_unix_secs`], so cache
/// keys match whichever source read the date.
pub(crate) fn to_unix_secs(time: &FILETIME) -> u64 {
    let ticks = (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    (ticks / TICKS_PER_SECOND).saturating_sub(SECONDS_BEFORE_UNIX_EPOCH)
}

/// `None` outside the range a file time can hold: before 1601 (zero ticks included), or with the
/// top bit set, which Windows rejects or reads as a "do not change" marker.
pub(crate) fn from_unix_secs(unix_secs: i64) -> Option<FILETIME> {
    let ticks = unix_secs
        .checked_add(SECONDS_BEFORE_UNIX_EPOCH as i64)?
        .checked_mul(TICKS_PER_SECOND as i64)
        .filter(|ticks| *ticks > 0)?;
    let ticks = ticks as u64;
    Some(FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_seconds_survive_the_round_trip() {
        for secs in [0, 1, 1_700_000_000, 4_102_444_800] {
            let time = from_unix_secs(secs).expect("in range");
            assert_eq!(to_unix_secs(&time), secs as u64);
        }
    }

    #[test]
    fn a_date_before_the_unix_epoch_is_a_file_time() {
        let year_1960 = from_unix_secs(-315_619_200).expect("in range");
        let ticks =
            (u64::from(year_1960.dwHighDateTime) << 32) | u64::from(year_1960.dwLowDateTime);

        assert_eq!(
            ticks / TICKS_PER_SECOND,
            SECONDS_BEFORE_UNIX_EPOCH - 315_619_200
        );
    }

    #[test]
    fn time_before_unix_epoch_reads_as_zero() {
        let year_1601 = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        assert_eq!(to_unix_secs(&year_1601), 0);
    }

    #[test]
    fn a_date_outside_the_file_time_range_is_refused() {
        let first_second = -(SECONDS_BEFORE_UNIX_EPOCH as i64);

        assert!(from_unix_secs(first_second).is_none());
        assert!(from_unix_secs(first_second + 1).is_some());
        assert!(from_unix_secs(i64::MAX / TICKS_PER_SECOND as i64).is_none());
        assert!(from_unix_secs(i64::MAX).is_none());
        assert!(from_unix_secs(i64::MIN).is_none());
    }
}
