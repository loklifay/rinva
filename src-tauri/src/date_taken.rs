//! Date taken: reading, recomputing by a chosen rule and writing.
//!
//! Reading matches the EXIF panel: `DateTimeOriginal`, else `DateTime`. Writing updates
//! `DateTimeOriginal`, `DateTimeDigitized` and the [`XMP_DATES`] already in the packet, which
//! Lightroom and digiKam read. Time zones stay as they are. Removing the date also takes off
//! `DateTime`, `SubSecTime*`, `OffsetTime*` and the XMP dates with `xmp:ModifyDate`.

use crate::commands::exif::{open_for_write, write_metadata_with_xmp};
use crate::error::{CommandError, CommandResult, ErrorCode};
use crate::file_edit::FileEdit;
use crate::xmp::{self, Property, Value};
use little_exif::exif_tag::ExifTag;
use serde::{Deserialize, Serialize};
use std::path::Path;
use time::{Date, Duration, Month, OffsetDateTime, PrimitiveDateTime, Time, UtcOffset};

/// XMP properties that different programs read as the date taken.
const XMP_DATES: [Property; 4] = [
    Property {
        qname: "exif:DateTimeOriginal",
        namespace: "http://ns.adobe.com/exif/1.0/",
    },
    Property {
        qname: "exif:DateTimeDigitized",
        namespace: "http://ns.adobe.com/exif/1.0/",
    },
    Property {
        qname: "photoshop:DateCreated",
        namespace: "http://ns.adobe.com/photoshop/1.0/",
    },
    Property {
        qname: "xmp:CreateDate",
        namespace: "http://ns.adobe.com/xap/1.0/",
    },
];

/// XMP twin of EXIF `DateTime`: not written with the date, but removed with it like `DateTime`,
/// since catalogs fall back to it.
const XMP_MODIFY_DATE: Property = Property {
    qname: "xmp:ModifyDate",
    namespace: "http://ns.adobe.com/xap/1.0/",
};

/// How to obtain a file's new date taken.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum DateChange {
    /// One date for all files, in EXIF notation: `YYYY:MM:DD hh:mm:ss`.
    Set { value: String },
    /// Shift by seconds in either direction, to correct a camera clock or zone.
    Shift { seconds: i64 },
    /// The file modification date in the machine's local time.
    FromModified,
}

/// Date taken before and after the change, in EXIF notation. `None` if there is no date or it
/// cannot be computed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatePreview {
    pub before: Option<String>,
    pub after: Option<String>,
}

pub fn parse_exif(text: &str) -> Option<PrimitiveDateTime> {
    let (date, time) = text.trim().split_once(' ')?;
    let [year, month, day] = exif_fields(date)?;
    let [hour, minute, second] = exif_fields(time.trim_start())?;
    let month = Month::try_from(u8::try_from(month).ok()?).ok()?;
    let date = Date::from_calendar_date(year, month, u8::try_from(day).ok()?).ok()?;
    let time = Time::from_hms(
        u8::try_from(hour).ok()?,
        u8::try_from(minute).ok()?,
        u8::try_from(second).ok()?,
    )
    .ok()?;
    Some(PrimitiveDateTime::new(date, time))
}

/// Three colon-separated numbers, digits only: a sign or spaces inside a field mean it is not a
/// date.
fn exif_fields(text: &str) -> Option<[i32; 3]> {
    let mut parts = text.split(':').map(|part| {
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse::<i32>().ok()
    });
    let fields = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(fields)
}

fn format_exif(value: PrimitiveDateTime) -> String {
    format_with(value, ':', ' ')
}

/// XMP date notation without a zone: `YYYY-MM-DDThh:mm:ss`.
pub(crate) fn format_xmp(value: PrimitiveDateTime) -> String {
    format_with(value, '-', 'T')
}

fn format_with(value: PrimitiveDateTime, date_separator: char, time_separator: char) -> String {
    format!(
        "{:04}{date_separator}{:02}{date_separator}{:02}{time_separator}{:02}:{:02}:{:02}",
        value.year(),
        u8::from(value.month()),
        value.day(),
        value.hour(),
        value.minute(),
        value.second()
    )
}

/// Machine local time at `instant`, using the zone offset in effect then, not the current one.
fn local_time(instant: std::time::SystemTime) -> CommandResult<PrimitiveDateTime> {
    let utc = OffsetDateTime::from(instant);
    let offset = UtcOffset::local_offset_at(utc)
        .map_err(|error| invalid(format!("Local time zone is unknown: {error}")))?;
    let local = utc.to_offset(offset);
    Ok(PrimitiveDateTime::new(local.date(), local.time()))
}

/// Date taken of a file. An unfilled camera field (`    :  :     :  :  `) reads as no date.
pub fn read(path: &str) -> Option<PrimitiveDateTime> {
    parse_exif(&crate::commands::exif::read_date_taken_text(path)?)
}

fn invalid(detail: String) -> CommandError {
    CommandError::new(ErrorCode::ExifWriteFailed, detail)
}

/// New date taken of a file by rule. A year outside 1-9999 is rejected: EXIF notation has exactly
/// four year digits.
pub fn resolve(path: &str, change: &DateChange) -> CommandResult<PrimitiveDateTime> {
    let value = match change {
        DateChange::Set { value } => {
            parse_exif(value).ok_or_else(|| invalid(format!("Invalid date: {value}")))?
        }
        DateChange::Shift { seconds } => {
            let current = read(path).ok_or_else(|| {
                CommandError::new(ErrorCode::DateTakenMissing, format!("{path} has no date"))
            })?;
            current
                .checked_add(Duration::seconds(*seconds))
                .ok_or_else(|| invalid(format!("Shift by {seconds}s is out of range")))?
        }
        DateChange::FromModified => local_time(std::fs::metadata(path)?.modified()?)?,
    };

    if !(1..=9999).contains(&value.year()) {
        return Err(invalid(format!(
            "Date {} does not fit EXIF",
            format_exif(value)
        )));
    }
    Ok(value)
}

pub fn preview(path: &str, change: &DateChange) -> DatePreview {
    DatePreview {
        before: read(path).map(format_exif),
        after: resolve(path, change).ok().map(format_exif),
    }
}

/// Sets the date tags in a metadata set that is later written to the file in one pass.
pub(crate) fn set_exif_tags(
    metadata: &mut little_exif::metadata::Metadata,
    value: PrimitiveDateTime,
) {
    let text = format_exif(value);
    metadata.set_tag(ExifTag::DateTimeOriginal(text.clone()));
    metadata.set_tag(ExifTag::CreateDate(text));
}

/// Removes the tags [`read`] takes the date from and [`set_exif_tags`] writes, with the
/// sub-second and zone tags that qualify them: left alone, they would attach to a date set later.
pub(crate) fn remove_exif_tags(metadata: &mut little_exif::metadata::Metadata) {
    for tag in [
        ExifTag::DateTimeOriginal(String::new()),
        ExifTag::CreateDate(String::new()),
        ExifTag::ModifyDate(String::new()),
        ExifTag::SubSecTimeOriginal(String::new()),
        ExifTag::SubSecTimeDigitized(String::new()),
        ExifTag::SubSecTime(String::new()),
        ExifTag::OffsetTimeOriginal(String::new()),
        ExifTag::OffsetTimeDigitized(String::new()),
        ExifTag::OffsetTime(String::new()),
    ] {
        metadata.remove_tag(tag);
    }
}

/// Writes the date taken to all its locations.
pub fn write(path: &str, value: PrimitiveDateTime) -> CommandResult<()> {
    write_locked(&FileEdit::begin(path), value)
}

/// Recomputes the date by rule and writes it in one file edit, reading the base date under it.
pub fn apply(path: &str, change: &DateChange) -> CommandResult<()> {
    let edit = FileEdit::begin(path);
    let value = resolve(path, change)?;
    write_locked(&edit, value)
}

fn write_locked(edit: &FileEdit, value: PrimitiveDateTime) -> CommandResult<()> {
    let mut metadata = open_for_write(Path::new(edit.path()))?;
    set_exif_tags(&mut metadata, value);
    write_metadata_with_xmp(&mut metadata, edit, |properties| {
        xmp_edits(properties, value)
    })
}

/// New values for the XMP date properties already in the packet.
pub(crate) fn xmp_edits(
    properties: &xmp::Properties,
    value: PrimitiveDateTime,
) -> Vec<(Property, Option<Value>)> {
    XMP_DATES
        .iter()
        .filter_map(|property| {
            let existing = properties.text(*property)?;
            let text = format!("{}{}", format_xmp(value), zone_suffix(existing));
            Some((*property, Some(Value::Simple(text))))
        })
        .collect()
}

/// Removals of the XMP date properties present in the packet, [`XMP_MODIFY_DATE`] included.
pub(crate) fn xmp_removals(properties: &xmp::Properties) -> Vec<(Property, Option<Value>)> {
    XMP_DATES
        .iter()
        .chain([&XMP_MODIFY_DATE])
        .filter(|property| properties.text(**property).is_some())
        .map(|property| (*property, None))
        .collect()
}

/// Zone suffix of an XMP value (`Z`, `+03:00`, `-05:00` or none), searched after `T` only.
fn zone_suffix(text: &str) -> &str {
    let Some((_, time)) = text.split_once('T') else {
        return "";
    };
    match time.rfind(['Z', '+', '-']) {
        Some(index) => &time[index..],
        None => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageBuffer, Rgba};

    fn sample(dir: &Path, name: &str) -> String {
        let path = dir.join(name);
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(8, 8, Rgba([10u8, 20, 30, 255])))
            .save(&path)
            .expect("write sample");
        path.to_string_lossy().to_string()
    }

    fn date(text: &str) -> PrimitiveDateTime {
        parse_exif(text).expect("valid date")
    }

    #[test]
    fn placeholder_and_truncated_dates_are_not_dates() {
        assert_eq!(
            parse_exif("2024:01:15 10:30:05"),
            Some(PrimitiveDateTime::new(
                Date::from_calendar_date(2024, Month::January, 15).expect("date"),
                Time::from_hms(10, 30, 5).expect("time"),
            ))
        );
        assert_eq!(parse_exif("0000:00:00 00:00:00"), None);
        assert_eq!(parse_exif("2024:01:15"), None);
        assert_eq!(parse_exif("    :  :     :  :  "), None);
        assert_eq!(parse_exif("2024:01:15 10:30:05:00"), None);
        assert_eq!(parse_exif("2024:-1:15 10:30:05"), None);
        assert_eq!(parse_exif("2024:02:30 10:30:05"), None);
    }

    #[test]
    fn exif_and_xmp_records_are_zero_padded() {
        let value = date("0987:1:2 3:4:5");

        assert_eq!(format_exif(value), "0987:01:02 03:04:05");
        assert_eq!(format_xmp(value), "0987-01-02T03:04:05");
    }

    fn exif_dates(path: &str) -> (Option<String>, Option<String>) {
        use exif::{In, Reader, Tag};
        let file = std::fs::File::open(path).expect("open");
        let exif = Reader::new()
            .read_from_container(&mut std::io::BufReader::new(file))
            .expect("exif");
        let text = |tag| {
            exif.get_field(tag, In::PRIMARY)
                .map(|field| field.display_value().to_string())
        };
        (text(Tag::DateTimeOriginal), text(Tag::DateTimeDigitized))
    }

    #[test]
    fn written_date_lands_in_both_exif_tags() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, date("2024:01:15 10:30:00")).expect("write date");

        assert_eq!(read(&path), Some(date("2024:01:15 10:30:00")));
        assert_eq!(
            exif_dates(&path),
            (
                Some("2024-01-15 10:30:00".to_string()),
                Some("2024-01-15 10:30:00".to_string())
            )
        );
    }

    #[test]
    fn shift_moves_the_date_across_midnight() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        write(&path, date("2024:12:31 23:30:00")).expect("write date");

        let shifted = resolve(&path, &DateChange::Shift { seconds: 3600 }).expect("shift");

        assert_eq!(shifted, date("2025:01:01 00:30:00"));
    }

    #[test]
    fn shift_without_a_date_is_reported_not_invented() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        let error = resolve(&path, &DateChange::Shift { seconds: 60 }).expect_err("no date");

        assert_eq!(error.code(), ErrorCode::DateTakenMissing);
        assert_eq!(
            preview(&path, &DateChange::Shift { seconds: 60 }),
            DatePreview {
                before: None,
                after: None
            }
        );
    }

    #[test]
    fn set_rejects_a_malformed_value() {
        let error = resolve(
            "unused.jpg",
            &DateChange::Set {
                value: "2024-01-15".into(),
            },
        )
        .expect_err("malformed");

        assert_eq!(error.code(), ErrorCode::ExifWriteFailed);
    }

    #[test]
    fn date_from_modified_is_local_time_of_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let modified = std::fs::metadata(&path)
            .and_then(|metadata| metadata.modified())
            .expect("mtime");

        let value = resolve(&path, &DateChange::FromModified).expect("from mtime");

        let utc = OffsetDateTime::from(modified);
        let expected = utc.to_offset(UtcOffset::local_offset_at(utc).expect("local offset"));
        assert_eq!(
            format_exif(value),
            format_exif(PrimitiveDateTime::new(expected.date(), expected.time()))
        );
    }

    #[test]
    fn writing_the_date_keeps_the_file_modification_time() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let before = std::fs::metadata(&path)
            .and_then(|metadata| metadata.modified())
            .expect("mtime");

        write(&path, date("2020:05:05 05:05:05")).expect("write date");

        let after = std::fs::metadata(&path)
            .and_then(|metadata| metadata.modified())
            .expect("mtime");
        let seconds = |time: std::time::SystemTime| {
            time.duration_since(std::time::UNIX_EPOCH)
                .map(|since| since.as_secs())
                .unwrap_or_default()
        };
        assert_eq!(seconds(after), seconds(before));
    }

    #[test]
    fn existing_xmp_dates_follow_and_keep_their_zone() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        write(&path, date("2024:01:15 10:30:00")).expect("write date");
        let packet = "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
xmlns:photoshop=\"http://ns.adobe.com/photoshop/1.0/\" \
xmp:CreateDate=\"2024-01-15T10:30:00+03:00\">\
<photoshop:DateCreated>2024-01-15</photoshop:DateCreated>\
</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>";
        xmp::write_packet(&FileEdit::begin(&path), Some(packet)).expect("write packet");

        write(&path, date("2024:01:15 12:00:00")).expect("rewrite date");

        let stored = xmp::parse(&xmp::read_packet(&path).expect("packet"));
        assert_eq!(stored.text(XMP_DATES[3]), Some("2024-01-15T12:00:00+03:00"));
        assert_eq!(stored.text(XMP_DATES[2]), Some("2024-01-15T12:00:00"));
        assert_eq!(stored.text(XMP_DATES[0]), None);
        assert_eq!(read(&path), Some(date("2024:01:15 12:00:00")));
    }

    /// A second XMP chunk after the pixels makes the packet unsafe to edit, so the XMP half of the
    /// write fails after the EXIF half is prepared.
    #[test]
    fn a_failed_xmp_date_write_leaves_the_exif_date_unchanged() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "screen.png");
        write(&path, date("2024:01:15 10:30:00")).expect("write date");
        let packet = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" \
xmp:CreateDate=\"2024-01-15T10:30:00\"/></rdf:RDF></x:xmpmeta>";
        xmp::write_packet(&FileEdit::begin(&path), Some(packet)).expect("write packet");
        let bytes = std::fs::read(&path).expect("read png");
        let chunks: Vec<crate::png_chunks::Chunk> = crate::png_chunks::in_memory(&bytes).collect();
        let packet_chunk = chunks
            .iter()
            .find(|chunk| &chunk.kind == b"iTXt")
            .expect("packet chunk");
        let mut doubled = crate::png_chunks::SIGNATURE.to_vec();
        for chunk in &chunks {
            if &chunk.kind == b"IEND" {
                doubled.extend_from_slice(&bytes[packet_chunk.whole.clone()]);
            }
            doubled.extend_from_slice(&bytes[chunk.whole.clone()]);
        }
        std::fs::write(&path, &doubled).expect("write doubled");

        let shifted = apply(&path, &DateChange::Shift { seconds: 3600 });

        assert!(shifted.is_err(), "the packet cannot be edited");
        assert!(
            std::fs::read(&path).expect("read png") == doubled,
            "the file must stay byte for byte as it was"
        );
        assert_eq!(
            std::fs::read_dir(dir.path()).expect("list dir").count(),
            1,
            "the staged copy must be removed"
        );
        assert_eq!(read(&path), Some(date("2024:01:15 10:30:00")));
    }

    #[test]
    fn zone_suffix_is_taken_from_the_time_only() {
        assert_eq!(zone_suffix("2024-01-15T10:30:00Z"), "Z");
        assert_eq!(zone_suffix("2024-01-15T10:30:00-05:00"), "-05:00");
        assert_eq!(zone_suffix("2024-01-15T10:30:00"), "");
        assert_eq!(zone_suffix("2024-01-15"), "");
    }

    /// `little_exif` stores EXIF in PNG as a "Raw profile type exif" chunk. Metadata is searched
    /// only before `IDAT`, so that not every PNG has to be read in full.
    #[test]
    fn png_date_is_read_back_from_before_the_pixels_only() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "screen.png");
        write(&path, date("2024:01:15 10:30:00")).expect("write date");
        assert_eq!(read(&path), Some(date("2024:01:15 10:30:00")));

        let bytes = std::fs::read(&path).expect("read png");
        let chunks: Vec<crate::png_chunks::Chunk> = crate::png_chunks::in_memory(&bytes).collect();
        let profile = chunks
            .iter()
            .find(|chunk| &chunk.kind == b"zTXt")
            .expect("raw profile chunk");
        let mut moved = crate::png_chunks::SIGNATURE.to_vec();
        for chunk in chunks.iter().filter(|chunk| &chunk.kind != b"zTXt") {
            if &chunk.kind == b"IEND" {
                moved.extend_from_slice(&bytes[profile.whole.clone()]);
            }
            moved.extend_from_slice(&bytes[chunk.whole.clone()]);
        }
        std::fs::write(&path, moved).expect("write moved");
        assert_eq!(read(&path), None);
    }
}
