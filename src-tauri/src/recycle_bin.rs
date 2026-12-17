//! Recent entries of the Windows recycle bin, read from its `$I` records. The shell lists the
//! whole bin, with several property reads per entry.

use std::ffi::OsString;
use std::fs::DirEntry;
use std::io::{Error, ErrorKind, Read, Result};
use std::ops::RangeInclusive;
use std::os::windows::ffi::OsStringExt;
use std::path::{Component, Path, PathBuf, Prefix};
use trash::TrashItem;

/// How far the creation time of a record may lie from the deletion time written in it.
const RECORD_DELAY_SECS: i64 = 2;

const FILETIME_UNIX_OFFSET_SECS: i64 = 11_644_473_600;

const FILETIME_TICKS_PER_SEC: u64 = 10_000_000;

/// Version, file size and deletion time, eight bytes each.
const HEADER_BYTES: usize = 24;

/// Longest record: the header, the name length and a 32,767-character path.
const MAX_RECORD_BYTES: u64 = 24 + 4 + 2 * 32_768;

/// Entries deleted within `seconds` (Unix time) from the drive of `original`. Fails for a path
/// without a drive letter and for a drive whose bin is elsewhere, such as a network one.
pub fn deleted_within(original: &Path, seconds: RangeInclusive<i64>) -> Result<Vec<TrashItem>> {
    let Some(Component::Prefix(prefix)) = original.components().next() else {
        return Err(Error::from(ErrorKind::InvalidInput));
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return Err(Error::from(ErrorKind::Unsupported));
    };
    let user = crate::single_instance::current_user_sid()?;
    let folder = PathBuf::from(format!(r"{}:\$Recycle.Bin", char::from(letter))).join(user);
    records_in(&folder, &seconds)
}

fn records_in(folder: &Path, seconds: &RangeInclusive<i64>) -> Result<Vec<TrashItem>> {
    let mut items = Vec::new();
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        let Some(content) = content_of(&entry) else {
            continue;
        };
        if !created_near(&entry, seconds) {
            continue;
        }
        let record = read_record(&entry.path())?;
        if let Some(item) = parse_record(&record, content)
            && seconds.contains(&item.time_deleted)
            && Path::new(&item.id).exists()
        {
            items.push(item);
        }
    }
    Ok(items)
}

/// `$Rabc.jpg` holds the content of the file that `$Iabc.jpg` describes.
fn content_of(record: &DirEntry) -> Option<PathBuf> {
    let name = record.file_name();
    let suffix = name.to_str()?.strip_prefix("$I")?;
    Some(record.path().with_file_name(format!("$R{suffix}")))
}

/// The time comes with the directory listing, so old records are skipped without opening them.
fn created_near(record: &DirEntry, seconds: &RangeInclusive<i64>) -> bool {
    let created = record.metadata().and_then(|metadata| metadata.created());
    let Some(created) = crate::utils::since_unix_epoch(created) else {
        return true;
    };
    let created = i64::try_from(created.as_secs()).unwrap_or(i64::MAX);
    let earliest = seconds.start().saturating_sub(RECORD_DELAY_SECS);
    let latest = seconds.end().saturating_add(RECORD_DELAY_SECS);
    (earliest..=latest).contains(&created)
}

fn read_record(path: &Path) -> Result<Vec<u8>> {
    let mut record = Vec::new();
    std::fs::File::open(path)?
        .take(MAX_RECORD_BYTES)
        .read_to_end(&mut record)?;
    Ok(record)
}

/// Version 2 stores the length of the original path, version 1 a fixed 260-character field.
fn parse_record(record: &[u8], content: PathBuf) -> Option<TrashItem> {
    let (header, rest) = record.split_at_checked(HEADER_BYTES)?;
    let version = u64::from_le_bytes(*header.first_chunk()?);
    let deleted = u64::from_le_bytes(*header.last_chunk()?);
    let path = match version {
        1 => rest,
        2 => {
            let (length, path) = rest.split_first_chunk::<4>()?;
            let bytes = usize::try_from(u32::from_le_bytes(*length))
                .ok()?
                .checked_mul(2)?;
            path.get(..bytes)?
        }
        _ => return None,
    };
    let units: Vec<u16> = path
        .as_chunks::<2>()
        .0
        .iter()
        .map(|unit| u16::from_le_bytes(*unit))
        .take_while(|unit| *unit != 0)
        .collect();
    let original = PathBuf::from(OsString::from_wide(&units));
    let seconds = i64::try_from(deleted / FILETIME_TICKS_PER_SEC).ok()?;
    Some(TrashItem {
        id: content.into_os_string(),
        name: original.file_name()?.to_os_string(),
        original_parent: original.parent()?.to_path_buf(),
        time_deleted: seconds - FILETIME_UNIX_OFFSET_SECS,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DELETED: i64 = 1_600_000_000;

    fn record(version: u64, original: &str) -> Vec<u8> {
        let ticks = u64::try_from(DELETED + FILETIME_UNIX_OFFSET_SECS).expect("ticks")
            * FILETIME_TICKS_PER_SEC
            + 5_000_000;
        let mut units: Vec<u16> = original.encode_utf16().chain([0]).collect();
        let mut bytes = Vec::new();
        bytes.extend(version.to_le_bytes());
        bytes.extend(6_u64.to_le_bytes());
        bytes.extend(ticks.to_le_bytes());
        if version == 2 {
            bytes.extend(u32::try_from(units.len()).expect("length").to_le_bytes());
        } else {
            units.resize(260, 0);
        }
        bytes.extend(units.into_iter().flat_map(u16::to_le_bytes));
        bytes
    }

    #[test]
    fn both_record_versions_give_the_original_path_and_time() {
        for version in [1, 2] {
            let item = parse_record(
                &record(version, "D:\\Фото\\кот.jpg"),
                PathBuf::from("D:\\$Recycle.Bin\\S-1\\$RABC.jpg"),
            )
            .expect("record");

            assert_eq!(item.original_path(), Path::new("D:\\Фото\\кот.jpg"));
            assert_eq!(item.time_deleted, DELETED);
            assert_eq!(item.id, "D:\\$Recycle.Bin\\S-1\\$RABC.jpg");
        }
    }

    #[test]
    fn a_truncated_or_unknown_record_is_rejected() {
        let whole = record(2, "D:\\a.jpg");
        for broken in [
            &whole[..10],
            &whole[..26],
            &whole[..whole.len() - 4],
            &record(3, "D:\\a.jpg"),
        ] {
            assert!(parse_record(broken, PathBuf::from("$RA.jpg")).is_none());
        }
    }

    #[test]
    fn only_entries_of_the_window_with_content_are_listed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let write = |name: &str, bytes: &[u8]| {
            std::fs::write(dir.path().join(name), bytes).expect("write");
        };
        write("$IAAAAAA.jpg", &record(2, "D:\\a.jpg"));
        write("$RAAAAAA.jpg", b"pixels");
        write("$IBBBBBB.jpg", &record(2, "D:\\purged.jpg"));
        write("desktop.ini", b"");
        let created = std::fs::metadata(dir.path().join("$IAAAAAA.jpg"))
            .expect("metadata")
            .created();
        let created = crate::utils::since_unix_epoch(created).expect("created");
        let now = i64::try_from(created.as_secs()).expect("seconds");

        let listed = |seconds| {
            records_in(dir.path(), &seconds)
                .expect("list")
                .iter()
                .map(TrashItem::original_path)
                .collect::<Vec<_>>()
        };

        assert_eq!(listed(DELETED..=now), [PathBuf::from("D:\\a.jpg")]);
        assert!(listed(now..=now).is_empty(), "deleted outside the window");
        assert!(
            listed(DELETED..=DELETED).is_empty(),
            "a record created long after the window is skipped"
        );
    }
}
