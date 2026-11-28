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

/// Saturates instead of wrapping: the frontend date is unbounded and overflows `u64` ticks at
/// 1.8·10¹² seconds.
pub(crate) fn from_unix_secs(unix_secs: u64) -> FILETIME {
    let ticks = unix_secs
        .checked_add(SECONDS_BEFORE_UNIX_EPOCH)
        .and_then(|secs| secs.checked_mul(TICKS_PER_SECOND))
        .unwrap_or(u64::MAX);
    FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_seconds_survive_the_round_trip() {
        for secs in [0, 1, 1_700_000_000, 4_102_444_800] {
            assert_eq!(to_unix_secs(&from_unix_secs(secs)), secs);
        }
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
    fn date_beyond_filetime_range_saturates_instead_of_wrapping() {
        let farthest = from_unix_secs(u64::MAX);
        assert_eq!(
            (farthest.dwHighDateTime, farthest.dwLowDateTime),
            (u32::MAX, u32::MAX)
        );
    }
}
