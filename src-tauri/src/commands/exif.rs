use crate::atomic_write::{TempExtension, TempFile};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::exif_block::{self, ExifBlock};
use crate::file_edit::{FileEdit, FileRevision};
use crate::models::{BasicExifInfo, ExifData, ExifWriteData, FieldEdit, FrameSize, GpsCoords};
use crate::utils::{container_ext, ext_of};
use crate::xmp;
use exif::{In, Reader, Tag, Value};
use std::fs::{File, FileTimes};
use std::io::{BufReader, Read, Seek};
use std::path::Path;

/// ASCII tags skip `display_value()`, which adds quotes. An empty string equals a missing tag.
fn get_exif_string(exif: &exif::Exif, tag: Tag) -> Option<String> {
    let field = exif.get_field(tag, In::PRIMARY)?;
    let text = match field.value {
        // `Artist` stores several authors as separate strings of one tag.
        Value::Ascii(ref parts) => parts
            .iter()
            .map(|part| String::from_utf8_lossy(part).trim().to_string())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("; "),
        _ => field.display_value().to_string(),
    };
    let text = text.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn get_exif_u32(exif: &exif::Exif, tag: Tag) -> Option<u32> {
    exif.get_field(tag, In::PRIMARY).and_then(|f| {
        if let Value::Short(ref v) = f.value {
            v.first().map(|&x| x as u32)
        } else if let Value::Long(ref v) = f.value {
            v.first().copied()
        } else {
            None
        }
    })
}

fn read_gps(exif: &exif::Exif) -> Option<GpsCoords> {
    let latitude = parse_gps_coord(exif, Tag::GPSLatitude, Tag::GPSLatitudeRef)?;
    let longitude = parse_gps_coord(exif, Tag::GPSLongitude, Tag::GPSLongitudeRef)?;

    let altitude = exif
        .get_field(Tag::GPSAltitude, In::PRIMARY)
        .and_then(|f| {
            if let Value::Rational(ref v) = f.value {
                v.first().map(|r| r.to_f64()).filter(|a| a.is_finite())
            } else {
                None
            }
        })
        .map(|alt| if below_sea_level(exif) { -alt } else { alt });

    Some(GpsCoords {
        latitude,
        longitude,
        altitude,
    })
}

/// Whether the point is below sea level. `GPSAltitude` holds the magnitude; the sign is carried
/// by the `GPSAltitudeRef` byte (0 above, 1 below).
fn below_sea_level(exif: &exif::Exif) -> bool {
    exif.get_field(Tag::GPSAltitudeRef, In::PRIMARY)
        .and_then(|f| match f.value {
            Value::Byte(ref v) => v.first().copied(),
            _ => None,
        })
        == Some(1)
}

fn parse_gps_coord(exif: &exif::Exif, coord_tag: Tag, ref_tag: Tag) -> Option<f64> {
    let field = exif.get_field(coord_tag, In::PRIMARY)?;
    let ref_field = exif.get_field(ref_tag, In::PRIMARY)?;

    if let Value::Rational(ref rationals) = field.value
        && rationals.len() >= 3
    {
        let degrees = rationals[0].to_f64();
        let minutes = rationals[1].to_f64();
        let seconds = rationals[2].to_f64();

        let mut coord = degrees + minutes / 60.0 + seconds / 3600.0;

        if !coord.is_finite() {
            return None;
        }

        let ref_str = ref_field.display_value().to_string();
        if ref_str.contains('S') || ref_str.contains('W') {
            coord = -coord;
        }

        return Some(coord);
    }

    None
}

/// EXIF as the fallback source for [`crate::metadata`], after XMP and IPTC. Missing EXIF is not
/// a failure, hence [`Option`].
pub fn read_sync(path: &str) -> Option<ExifData> {
    read(path).ok()
}

fn read(path: &str) -> CommandResult<ExifData> {
    let file = File::open(path).context("Failed to open file")?;
    let exif = exif_of(file).context("Failed to read EXIF")?;
    Ok(build(&exif))
}

/// EXIF of a file in any format; for PNG see [`png_exif`]. Display and filtering reads go
/// through this function, not `read_from_container` directly.
pub(crate) fn exif_of(file: File) -> Result<exif::Exif, exif::Error> {
    let mut reader = BufReader::new(file);
    if crate::png_chunks::read_signature(&mut reader) {
        return png_exif(&mut reader).map_or(Err(exif::Error::NotFound("PNG")), |data| {
            Reader::new().read_raw(data)
        });
    }
    reader.rewind()?;
    Reader::new().read_from_container(&mut reader)
}

/// Largest `eXIf` chunk worth reading: a photo's whole EXIF is tens of kilobytes, and the chunk
/// length comes from an untrusted file.
const MAX_PNG_EXIF_BYTES: u32 = 16 * 1024 * 1024;

/// Keyword of the text chunk where ImageMagick and early releases of the app store EXIF, with its
/// NUL separator.
const RAW_PROFILE_EXIF: &[u8] = b"Raw profile type exif\0";

/// PNG EXIF as TIFF, from `eXIf` or a [`RAW_PROFILE_EXIF`] chunk. Stops at the first `IDAT`; the
/// `exif` crate scans to `IEND` and ignores the text chunk.
fn png_exif(reader: &mut BufReader<File>) -> Option<Vec<u8>> {
    loop {
        let chunk = crate::png_chunks::next_header(reader)?;
        let wanted = matches!(&chunk.kind, b"eXIf" | b"zTXt" | b"tEXt");
        if &chunk.kind == b"IDAT" || &chunk.kind == b"IEND" {
            return None;
        }
        if !wanted || chunk.length > MAX_PNG_EXIF_BYTES {
            crate::png_chunks::skip_rest(reader, chunk.length).ok()?;
            continue;
        }
        let mut payload = vec![0u8; usize::try_from(chunk.length).ok()?];
        reader.read_exact(&mut payload).ok()?;
        crate::png_chunks::skip_rest(reader, 0).ok()?;
        let found = match &chunk.kind {
            b"eXIf" => Some(payload),
            compressed => raw_profile_exif(&payload, compressed == b"zTXt"),
        };
        if found.is_some() {
            return found;
        }
    }
}

pub(crate) fn png_exif_block(path: &str) -> Option<Vec<u8>> {
    let mut reader = BufReader::new(File::open(path).ok()?);
    crate::png_chunks::read_signature(&mut reader)
        .then(|| png_exif(&mut reader))
        .flatten()
}

/// The TIFF block of a [`RAW_PROFILE_EXIF`] chunk, as far as its digits go.
fn raw_profile_exif(payload: &[u8], compressed: bool) -> Option<Vec<u8>> {
    let (length, digits) = raw_profile_digits(payload, compressed)?;
    profile_bytes(length, &digits)
}

/// Payload after the keyword (zlib-compressed in `zTXt`): `\nexif\n<length>\n`, then hex bytes
/// starting with an APP1-style `Exif\0\0` header. Returns the length and the hex digits.
fn raw_profile_digits(payload: &[u8], compressed: bool) -> Option<(usize, Vec<u8>)> {
    let text = match payload.strip_prefix(RAW_PROFILE_EXIF)? {
        [0, deflated @ ..] if compressed => {
            let limit = usize::try_from(MAX_PNG_EXIF_BYTES).ok()?;
            miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(deflated, limit).ok()?
        }
        plain if !compressed => plain.to_vec(),
        _ => return None,
    };
    let mut words = text
        .split(u8::is_ascii_whitespace)
        .filter(|word| !word.is_empty());
    if words.next()? != b"exif" {
        return None;
    }
    let length: usize = std::str::from_utf8(words.next()?).ok()?.parse().ok()?;
    Some((length, words.flatten().copied().collect()))
}

fn profile_bytes(length: usize, digits: &[u8]) -> Option<Vec<u8>> {
    let mut bytes = Vec::with_capacity(length.min(digits.len() / 2));
    let digit = |byte: u8| char::from(byte).to_digit(16);
    for &[high, low] in digits.as_chunks::<2>().0.iter().take(length) {
        bytes.push(u8::try_from(digit(high)? * 16 + digit(low)?).ok()?);
    }
    match bytes.strip_prefix(b"Exif\0\0") {
        Some(tiff) => Some(tiff.to_vec()),
        None => Some(bytes),
    }
}

#[tauri::command]
pub async fn get_exif(path: String) -> CommandResult<ExifData> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || read(&path)).await?
}

/// Date taken in EXIF notation: `DateTimeOriginal`, else `DateTime`. A tag that holds no date,
/// such as the zeros of a camera without a clock, counts as missing.
fn date_taken_text(exif: &exif::Exif) -> Option<String> {
    [Tag::DateTimeOriginal, Tag::DateTime]
        .into_iter()
        .filter_map(|tag| get_exif_string(exif, tag))
        .find(|text| crate::date_taken::parse_exif(text).is_some())
}

/// [`date_taken_text`] of a file, without preparing the other panel fields.
pub(crate) fn read_date_taken_text(path: &str) -> Option<String> {
    let file = File::open(path).ok()?;
    date_taken_text(&exif_of(file).ok()?)
}

fn build(exif: &exif::Exif) -> ExifData {
    ExifData {
        camera_make: get_exif_string(exif, Tag::Make),
        camera_model: get_exif_string(exif, Tag::Model),
        date_taken: date_taken_text(exif),
        exposure_time: get_exif_string(exif, Tag::ExposureTime),
        f_number: get_exif_string(exif, Tag::FNumber),
        iso: get_exif_u32(exif, Tag::PhotographicSensitivity),
        focal_length: get_exif_string(exif, Tag::FocalLength),
        flash: get_exif_string(exif, Tag::Flash),
        orientation: get_exif_u32(exif, Tag::Orientation),
        width: get_exif_u32(exif, Tag::PixelXDimension)
            .or_else(|| get_exif_u32(exif, Tag::ImageWidth)),
        height: get_exif_u32(exif, Tag::PixelYDimension)
            .or_else(|| get_exif_u32(exif, Tag::ImageLength)),
        software: get_exif_string(exif, Tag::Software),
        artist: get_exif_string(exif, Tag::Artist),
        copyright: get_exif_string(exif, Tag::Copyright),
        description: get_exif_string(exif, Tag::ImageDescription),
        gps: read_gps(exif),
    }
}

pub(crate) fn file_times(path: &Path) -> Option<FileTimes> {
    let metadata = std::fs::metadata(path).ok()?;
    let mut times = FileTimes::new();
    if let Ok(modified) = metadata.modified() {
        times = times.set_modified(modified);
    }
    #[cfg(windows)]
    if let Ok(created) = metadata.created() {
        use std::os::windows::fs::FileTimesExt;
        times = times.set_created(created);
    }
    Some(times)
}

pub(crate) fn restore_file_times(edit: &FileEdit, times: FileTimes) {
    let path = Path::new(edit.path());
    let _own = crate::own_writes::begin([path]);
    edit.publishing();
    let restored = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|file| {
            let before = FileRevision::of_file(&file).ok();
            file.set_times(times)?;
            edit.changed_in_place(before, &file);
            Ok(())
        });
    if let Err(error) = restored {
        tracing::warn!("file times of {} not restored: {error}", edit.path());
    }
}

/// Denominator of the seconds in a coordinate: 1/10000 of a second, about 3 mm of latitude.
const DMS_SECOND_SCALE: u32 = 10_000;

/// Seconds are in units of [`DMS_SECOND_SCALE`]. Rounds once over the total, as per-component
/// rounding yields "48° 59′ 60″" for 48.99999999.
fn to_dms(value: f64) -> (u32, u32, u32) {
    let total_units = (value * 3600.0 * f64::from(DMS_SECOND_SCALE)).round() as u64;
    let units_per_minute = u64::from(DMS_SECOND_SCALE) * 60;
    let units_per_degree = units_per_minute * 60;

    let degrees = total_units / units_per_degree;
    let minutes = (total_units % units_per_degree) / units_per_minute;
    let seconds = total_units % units_per_minute;
    (degrees as u32, minutes as u32, seconds as u32)
}

/// Degrees, minutes and seconds of the magnitude. The hemisphere goes in a separate tag.
fn dms_fractions(coordinate: f64) -> Vec<(u32, u32)> {
    let (degrees, minutes, seconds) = to_dms(coordinate.abs());
    vec![(degrees, 1), (minutes, 1), (seconds, DMS_SECOND_SCALE)]
}

const GPS_POSITION_TAGS: [exif_block::Tag; 4] = [
    exif_block::Tag::GPS_LATITUDE_REF,
    exif_block::Tag::GPS_LATITUDE,
    exif_block::Tag::GPS_LONGITUDE_REF,
    exif_block::Tag::GPS_LONGITUDE,
];
const GPS_ALTITUDE_TAGS: [exif_block::Tag; 2] = [
    exif_block::Tag::GPS_ALTITUDE_REF,
    exif_block::Tag::GPS_ALTITUDE,
];

fn set_gps(block: &mut ExifBlock, gps: &GpsCoords) -> CommandResult<()> {
    use exif_block::{Tag, Value};

    // The range check also rejects NaN and infinity.
    if !(-90.0..=90.0).contains(&gps.latitude) || !(-180.0..=180.0).contains(&gps.longitude) {
        return Err(CommandError::new(
            ErrorCode::ExifWriteFailed,
            format!(
                "GPS coordinates out of range: {}, {}",
                gps.latitude, gps.longitude
            ),
        ));
    }
    let hemisphere = |coordinate: f64, positive: &str, negative: &str| {
        let letter = if coordinate >= 0.0 {
            positive
        } else {
            negative
        };
        Value::Ascii(letter.to_string())
    };
    let mut fields = vec![
        (Tag::GPS_LATITUDE_REF, hemisphere(gps.latitude, "N", "S")),
        (
            Tag::GPS_LATITUDE,
            Value::Rationals(dms_fractions(gps.latitude)),
        ),
        (Tag::GPS_LONGITUDE_REF, hemisphere(gps.longitude, "E", "W")),
        (
            Tag::GPS_LONGITUDE,
            Value::Rationals(dms_fractions(gps.longitude)),
        ),
    ];
    match gps.altitude {
        Some(altitude) if !altitude.is_finite() => {
            return Err(CommandError::new(
                ErrorCode::ExifWriteFailed,
                format!("GPS altitude is not a number: {altitude}"),
            ));
        }
        Some(altitude) => {
            let centimeters = (altitude.abs() * 100.0).round() as u32;
            fields.extend([
                (Tag::GPS_ALTITUDE_REF, Value::Byte(u8::from(altitude < 0.0))),
                (
                    Tag::GPS_ALTITUDE,
                    Value::Rationals(vec![(centimeters, 100)]),
                ),
            ]);
        }
        None => block.remove(&GPS_ALTITUDE_TAGS)?,
    }
    block.set(&fields)
}

#[tauri::command]
pub async fn set_exif(path: String, data: ExifWriteData) -> CommandResult<()> {
    crate::read_only::deny_write(&path)?;
    crate::blocking::spawn(move || -> CommandResult<()> {
        let edit = FileEdit::begin(&path);
        let mut block = open_for_write(Path::new(&path))?;

        let date_taken = match &data.date_taken {
            FieldEdit::Keep => FieldEdit::Keep,
            FieldEdit::Set(text) => {
                FieldEdit::Set(crate::date_taken::parse_exif(text).ok_or_else(|| {
                    CommandError::new(ErrorCode::ExifWriteFailed, format!("Invalid date: {text}"))
                })?)
            }
            FieldEdit::Remove => FieldEdit::Remove,
        };
        match &date_taken {
            FieldEdit::Keep => {}
            FieldEdit::Set(value) => crate::date_taken::set_exif_tags(&mut block, *value)?,
            FieldEdit::Remove => crate::date_taken::remove_exif_tags(&mut block)?,
        }
        match &data.gps {
            FieldEdit::Keep => {}
            FieldEdit::Set(gps) => set_gps(&mut block, gps)?,
            FieldEdit::Remove => {
                block.remove(&GPS_POSITION_TAGS)?;
                block.remove(&GPS_ALTITUDE_TAGS)?;
            }
        }

        write_metadata_with_xmp(&block, &edit, |properties| match date_taken {
            FieldEdit::Keep => Vec::new(),
            FieldEdit::Set(value) => crate::date_taken::xmp_edits(properties, value),
            FieldEdit::Remove => crate::date_taken::xmp_removals(properties),
        })
    })
    .await?
}

/// Capture date of the first file before and after the edit, for a "was → now" line. Uses the
/// same [`crate::date_taken::resolve`] as the write, so the preview matches what is written.
#[tauri::command]
pub async fn preview_date_taken(
    path: String,
    change: crate::date_taken::DateChange,
) -> CommandResult<crate::date_taken::DatePreview> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || crate::date_taken::preview(&path, &change))
        .await
        .context("Task failed")
}

/// The frontend sends chunks under one `request_id`.
#[tauri::command]
pub async fn update_date_taken(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    paths: Vec<String>,
    change: crate::date_taken::DateChange,
) -> CommandResult<crate::commands::batch::BatchEditOutcome> {
    crate::commands::batch::edit_each(&cancel, request_id, paths, move |path| {
        crate::date_taken::apply(path, &change)
    })
    .await
}

/// A TIFF is an EXIF block as a whole. RAW formats with its signature do not count.
fn is_tiff(path: &Path) -> bool {
    matches!(
        container_ext(&path.to_string_lossy()).as_str(),
        "tif" | "tiff"
    )
}

/// The EXIF an edit replaces. The writer drops every block of the container, so a damaged block or
/// two different ones make the edit unsafe.
enum StoredExif {
    Absent,
    Block(Vec<u8>),
    Unreadable,
}

impl StoredExif {
    /// Takes in one more block of the same file, `None` for one that cannot be read.
    fn and(self, block: Option<Vec<u8>>) -> Self {
        match (self, block) {
            (Self::Absent, Some(block)) => Self::Block(block),
            (Self::Block(held), Some(block)) if held == block => Self::Block(held),
            _ => Self::Unreadable,
        }
    }

    fn of_jpeg(path: &str) -> Self {
        let mut found = Self::Absent;
        let Some(mut reader) = crate::jpeg_segments::open(path) else {
            return found;
        };
        while let Some((marker, length)) = crate::jpeg_segments::next_segment(&mut reader) {
            let mut payload = vec![0u8; length];
            if reader.read_exact(&mut payload).is_err() {
                break;
            }
            if marker == 0xE1
                && let Some(block) = payload.strip_prefix(b"Exif\0\0")
            {
                found = found.and(Some(block.to_vec()));
            }
        }
        found
    }

    /// Walks all chunks, as the writer does, unlike [`png_exif`].
    fn of_png(path: &str) -> CommandResult<Self> {
        let mut reader = BufReader::new(File::open(path).context("Failed to read image")?);
        let mut found = Self::Absent;
        if !crate::png_chunks::read_signature(&mut reader) {
            return Ok(found);
        }
        while let Some(chunk) = crate::png_chunks::next_header(&mut reader) {
            let keyword: &[u8] = match &chunk.kind {
                b"eXIf" => b"",
                b"tEXt" | b"zTXt" | b"iTXt" => RAW_PROFILE_EXIF,
                _ => {
                    crate::png_chunks::skip_rest(&mut reader, chunk.length)?;
                    continue;
                }
            };
            let mut payload = Vec::new();
            (&mut reader)
                .take(u64::from(chunk.length).min(keyword.len() as u64))
                .read_to_end(&mut payload)?;
            if payload == keyword {
                if chunk.length > MAX_PNG_EXIF_BYTES {
                    return Ok(Self::Unreadable);
                }
                (&mut reader)
                    .take(u64::from(chunk.length) - payload.len() as u64)
                    .read_to_end(&mut payload)?;
                found = found.and(match &chunk.kind {
                    b"eXIf" => Some(std::mem::take(&mut payload)),
                    b"iTXt" => None,
                    kind => whole_raw_profile(&payload, kind == b"zTXt"),
                });
                crate::png_chunks::skip_rest(&mut reader, 0)?;
            } else {
                let unread = chunk.length.saturating_sub(keyword.len() as u32);
                crate::png_chunks::skip_rest(&mut reader, unread)?;
            }
        }
        Ok(found)
    }

    fn of_other(file_path: &Path, ext: &str) -> Self {
        if let Ok(block) = little_exif::block::read(file_path) {
            return Self::Block(block);
        }
        let held = match ext {
            "jxl" => crate::bmff_metadata::jxl_holds_exif(&file_path.to_string_lossy()),
            "webp" | "heic" | "heif" | "avif" => File::open(file_path).is_ok_and(|file| {
                let exif = Reader::new().read_from_container(&mut BufReader::new(file));
                !matches!(exif, Err(exif::Error::NotFound(_)))
            }),
            _ => false,
        };
        if held { Self::Unreadable } else { Self::Absent }
    }
}

/// [`raw_profile_exif`] of a chunk whose digits match its declared length.
fn whole_raw_profile(payload: &[u8], compressed: bool) -> Option<Vec<u8>> {
    let (length, digits) = raw_profile_digits(payload, compressed)?;
    (length.checked_mul(2) == Some(digits.len()))
        .then(|| profile_bytes(length, &digits))
        .flatten()
}

/// The EXIF block to edit, an empty one only for a file without EXIF. EXIF that is damaged or
/// stored in several different copies is an error, since a write would erase it.
pub(crate) fn open_for_write(file_path: &Path) -> CommandResult<ExifBlock> {
    let path = file_path.to_string_lossy();
    let stored = match container_ext(&path).as_str() {
        "tif" | "tiff" => {
            StoredExif::Block(std::fs::read(file_path).context("Failed to read TIFF")?)
        }
        "jpg" | "jpeg" => StoredExif::of_jpeg(&path),
        "png" => StoredExif::of_png(&path)?,
        ext => StoredExif::of_other(file_path, ext),
    };
    let block = match stored {
        StoredExif::Absent => return Ok(ExifBlock::empty()),
        // Some writers keep the marker of a JPEG segment in other containers too.
        StoredExif::Block(block) => ExifBlock::parse(match block.strip_prefix(b"Exif\0\0") {
            Some(tiff) => tiff.to_vec(),
            None => block,
        })
        .ok()
        .filter(ExifBlock::has_directory),
        StoredExif::Unreadable => None,
    };
    block.ok_or_else(|| {
        CommandError::new(
            ErrorCode::ExifReadFailed,
            "Failed to read existing EXIF; refusing to overwrite it",
        )
    })
}

/// The [`TempFile`] keeps the destination's extension, which `little_exif` uses to pick the format.
fn write_metadata_from(source: &Path, block: &ExifBlock, edit: &FileEdit) -> CommandResult<()> {
    // Replacing by rename brings in the temporary copy's times.
    let original_times = file_times(source);
    let staged = stage_metadata(source, block, Path::new(edit.path()))?;
    publish_staged(staged, edit, original_times)
}

fn stage_metadata(source: &Path, block: &ExifBlock, dest: &Path) -> CommandResult<TempFile> {
    let tmp = TempFile::beside(dest, TempExtension::SameAsDestination)?;
    std::fs::copy(source, tmp.path())
        .map_err(|e| CommandError::from(e).context("Failed to create temp copy"))?;
    let written = if is_tiff(source) {
        std::fs::write(tmp.path(), block.as_bytes())
    } else {
        little_exif::block::write(tmp.path(), block.as_bytes())
    };
    written.map_err(|e| {
        CommandError::new(
            ErrorCode::ExifWriteFailed,
            format!("Failed to write EXIF: {e}"),
        )
    })?;
    Ok(tmp)
}

fn publish_staged(
    staged: TempFile,
    edit: &FileEdit,
    original_times: Option<FileTimes>,
) -> CommandResult<()> {
    // `little_exif` does not expose the file handle, so the file is reopened for fsync.
    std::fs::OpenOptions::new()
        .write(true)
        .open(staged.path())
        .and_then(|f| f.sync_all())
        .map_err(|e| CommandError::from(e).context("Failed to sync EXIF write"))?;

    edit.publish(staged)?;

    if let Some(times) = original_times {
        restore_file_times(edit, times);
    }
    Ok(())
}

/// XMP property changes derived from the packet they apply to.
type XmpEdits = Vec<(xmp::Property, Option<xmp::Value>)>;

/// Writes EXIF with the XMP properties `xmp_edits` derives from it. A JPEG or PNG is published
/// once with both, other formats get the sidecar between staging and publishing.
pub(crate) fn write_metadata_with_xmp(
    block: &ExifBlock,
    edit: &FileEdit,
    xmp_edits: impl FnOnce(&xmp::Properties) -> XmpEdits,
) -> CommandResult<()> {
    let staged = StagedExif::new(block, edit)?;
    let path = edit.path();
    if matches!(ext_of(path).as_str(), "jpg" | "jpeg" | "png") {
        return staged.publish_with_xmp(edit, xmp_edits, None);
    }

    let edits = xmp_edits(&properties_of(xmp::read_packet(path)));
    if edits.is_empty() {
        return staged.publish(edit);
    }
    xmp::update(edit, &edits)?;
    staged
        .publish(edit)
        .map_err(|error| error.context("XMP sidecar is updated, EXIF is not"))
}

fn properties_of(packet: Option<String>) -> xmp::Properties {
    packet.map(|packet| xmp::parse(&packet)).unwrap_or_default()
}

/// A copy of the edit's file with EXIF written into it, not yet published.
pub(crate) struct StagedExif {
    copy: TempFile,
    original_times: Option<FileTimes>,
}

impl StagedExif {
    pub(crate) fn new(block: &ExifBlock, edit: &FileEdit) -> CommandResult<Self> {
        let file_path = Path::new(edit.path());
        // Replacing by rename brings in the copy's times.
        let original_times = file_times(file_path);
        let copy = stage_metadata(file_path, block, file_path)?;
        Ok(Self {
            copy,
            original_times,
        })
    }

    fn publish(self, edit: &FileEdit) -> CommandResult<()> {
        publish_staged(self.copy, edit, self.original_times)
    }

    /// Publishes a JPEG or PNG copy once, with the XMP properties `xmp_edits` derives from the
    /// copy's own packet (`little_exif` rewrites it in a PNG) and a JPEG's rebuilt `iim` block.
    pub(crate) fn publish_with_xmp(
        self,
        edit: &FileEdit,
        xmp_edits: impl FnOnce(&xmp::Properties) -> XmpEdits,
        iim: Option<&crate::iptc::Rewrite>,
    ) -> CommandResult<()> {
        let staged = self.copy.path();
        let edits = xmp_edits(&properties_of(xmp::read_packet_for_edit(
            edit.path(),
            staged,
        )));
        match iim {
            Some(iim) => {
                xmp::update_jpeg_from(edit, staged, &edits, |jpeg, out| iim.write(jpeg, out))
            }
            None if edits.is_empty() => self.publish(edit),
            None => xmp::update_from(edit, staged, &edits),
        }
    }
}

/// EXIF orientation of the file; a missing or corrupt value counts as 1.
pub fn read_orientation(path: &Path) -> crate::utils::Orientation {
    let tag = File::open(path)
        .ok()
        .and_then(|file| exif_of(file).ok())
        .and_then(|exif| {
            exif.get_field(Tag::Orientation, In::PRIMARY)?
                .value
                .get_uint(0)
        })
        .unwrap_or(1);
    crate::utils::Orientation::from_exif(tag as u8)
}

/// For lossless JPEG rotation. `block` is the EXIF of `source` from [`open_for_write`].
pub(crate) fn write_orientation(
    source: &Path,
    mut block: ExifBlock,
    edit: &FileEdit,
    orientation: crate::utils::Orientation,
) -> CommandResult<()> {
    block.set(&[(
        exif_block::Tag::ORIENTATION,
        exif_block::Value::Short(u16::from(orientation.to_exif())),
    )])?;
    write_metadata_from(source, &block, edit)
}

#[tauri::command]
pub async fn get_basic_exif(path: String) -> CommandResult<BasicExifInfo> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || -> CommandResult<BasicExifInfo> {
        let file = File::open(&path).context("Failed to open file")?;
        let exif = exif_of(file).ok();

        let dimensions = crate::frame_geometry::read_source_dimensions(&path)
            .filter(|&(width, height)| width > 0 && height > 0)
            .map(|(width, height)| FrameSize { width, height });

        match exif {
            Some(exif) => {
                let camera = {
                    let make = get_exif_string(&exif, Tag::Make);
                    let model = get_exif_string(&exif, Tag::Model);
                    match (make, model) {
                        (Some(m), Some(mo)) => Some(format!("{} {}", m, mo)),
                        (None, Some(mo)) => Some(mo),
                        (Some(m), None) => Some(m),
                        _ => None,
                    }
                };

                Ok(BasicExifInfo {
                    camera,
                    date: date_taken_text(&exif),
                    dimensions,
                    iso: get_exif_u32(&exif, Tag::PhotographicSensitivity),
                    exposure: get_exif_string(&exif, Tag::ExposureTime),
                    aperture: get_exif_string(&exif, Tag::FNumber),
                    focal_length: get_exif_string(&exif, Tag::FocalLength),
                    gps: read_gps(&exif),
                })
            }
            None => Ok(BasicExifInfo {
                camera: None,
                date: None,
                dimensions,
                iso: None,
                exposure: None,
                aperture: None,
                focal_length: None,
                gps: None,
            }),
        }
    })
    .await?
}

/// Capture date as `YYYY-MM-DDTHH:MM:SS`, by the same [`crate::date_taken::read`] rule as the EXIF
/// panel. There is no UTC offset: JavaScript parses such a string as the camera clock's local time.
fn read_capture_date(path: &str) -> Option<String> {
    crate::date_taken::read(path).map(crate::date_taken::format_xmp)
}

/// Capture dates for a batch of files in path order; `None` means no date in EXIF. Cancellable
/// by `request_id`.
#[tauri::command]
pub async fn get_capture_dates_batch(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    paths: Vec<String>,
) -> CommandResult<Vec<Option<String>>> {
    crate::commands::batch::read_ordered(&cancel, request_id, paths, read_capture_date).await
}

#[cfg(test)]
mod tests {
    use super::{DMS_SECOND_SCALE, get_basic_exif, to_dms};

    use crate::models::{BasicExifInfo, ExifData, FrameSize, GpsCoords};

    #[test]
    fn dms_carries_seconds_into_minutes_and_degrees() {
        assert_eq!(to_dms(48.99999999), (49, 0, 0));
        assert_eq!(to_dms(0.0), (0, 0, 0));
        assert_eq!(to_dms(90.0), (90, 0, 0));

        let (deg, min, sec) = to_dms(55.755826);
        assert_eq!((deg, min), (55, 45));
        assert!(sec < 60 * DMS_SECOND_SCALE, "seconds must be < 60");
        // 55.755826° = 55° 45′ 20,9736″
        assert_eq!(sec, 209_736);
    }

    #[test]
    fn exif_data_default_all_none() {
        let exif = ExifData::default();
        assert!(exif.camera_make.is_none());
        assert!(exif.camera_model.is_none());
        assert!(exif.date_taken.is_none());
        assert!(exif.gps.is_none());
        assert!(exif.iso.is_none());
        assert!(exif.width.is_none());
        assert!(exif.height.is_none());
    }

    async fn dimensions_of(path: &std::path::Path) -> Option<FrameSize> {
        get_basic_exif(path.to_string_lossy().to_string())
            .await
            .expect("basic exif")
            .dimensions
    }

    #[tokio::test]
    async fn dimensions_recognize_a_file_under_a_foreign_extension() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("actually-png.jpg");
        image::RgbaImage::new(7, 3)
            .save_with_format(&path, image::ImageFormat::Png)
            .expect("write png");

        assert_eq!(
            dimensions_of(&path).await,
            Some(FrameSize {
                width: 7,
                height: 3
            })
        );
    }

    #[tokio::test]
    async fn dimensions_of_an_svg_come_from_its_canvas() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("logo.svg");
        std::fs::write(
            &path,
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"/>"#,
        )
        .expect("write svg");

        assert_eq!(
            dimensions_of(&path).await,
            Some(FrameSize {
                width: 120,
                height: 40
            })
        );
    }

    #[tokio::test]
    async fn dimensions_of_an_unknown_format_are_absent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("photo.cr2");
        std::fs::write(&path, b"not an image").expect("write file");

        assert_eq!(dimensions_of(&path).await, None);
    }

    #[test]
    fn basic_exif_info_serde_roundtrip() {
        let info = BasicExifInfo {
            camera: Some("Canon EOS R5".to_string()),
            date: Some("2024:01:15 10:30:00".to_string()),
            dimensions: Some(FrameSize {
                width: 6000,
                height: 4000,
            }),
            iso: Some(400),
            exposure: Some("1/250".to_string()),
            aperture: Some("f/2.8".to_string()),
            focal_length: Some("85 mm".to_string()),
            gps: Some(GpsCoords {
                latitude: 48.8566,
                longitude: 2.3522,
                altitude: None,
            }),
        };
        let json = serde_json::to_string(&info).expect("serialize BasicExifInfo");
        let deserialized: BasicExifInfo =
            serde_json::from_str(&json).expect("deserialize BasicExifInfo");
        assert_eq!(deserialized.camera.expect("camera field"), "Canon EOS R5");
        assert_eq!(deserialized.iso.expect("iso field"), 400);
        assert_eq!(
            deserialized.dimensions,
            Some(FrameSize {
                width: 6000,
                height: 4000
            })
        );
        assert_eq!(deserialized.gps.expect("gps field").latitude, 48.8566);
    }

    #[test]
    fn gps_coords_serde_roundtrip() {
        let coords = GpsCoords {
            latitude: 48.8566,
            longitude: 2.3522,
            altitude: Some(35.0),
        };
        let json = serde_json::to_string(&coords).expect("serialize GpsCoords");
        let deserialized: GpsCoords = serde_json::from_str(&json).expect("deserialize GpsCoords");
        assert!((deserialized.latitude - 48.8566).abs() < 0.0001);
        assert!((deserialized.longitude - 2.3522).abs() < 0.0001);
        assert_eq!(deserialized.altitude.expect("altitude field"), 35.0);
    }

    #[test]
    fn gps_altitude_below_sea_level_round_trips() {
        use super::read_sync;
        use little_exif::exif_tag::ExifTag;
        use little_exif::metadata::Metadata;
        use little_exif::rational::uR64;

        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("dead-sea.jpg");
        image::DynamicImage::ImageRgba8(image::ImageBuffer::from_pixel(
            8,
            8,
            image::Rgba([1u8, 2, 3, 255]),
        ))
        .save(&path)
        .expect("write jpeg");

        let dms = |deg: u32| {
            vec![
                uR64 {
                    nominator: deg,
                    denominator: 1,
                },
                uR64 {
                    nominator: 0,
                    denominator: 1,
                },
                uR64 {
                    nominator: 0,
                    denominator: 1,
                },
            ]
        };
        let mut meta = Metadata::new();
        meta.set_tag(ExifTag::GPSLatitude(dms(31)));
        meta.set_tag(ExifTag::GPSLatitudeRef("N".to_string()));
        meta.set_tag(ExifTag::GPSLongitude(dms(35)));
        meta.set_tag(ExifTag::GPSLongitudeRef("E".to_string()));
        meta.set_tag(ExifTag::GPSAltitude(vec![uR64 {
            nominator: 43000,
            denominator: 100,
        }]));
        meta.set_tag(ExifTag::GPSAltitudeRef(vec![1u8]));
        meta.write_to_file(&path).expect("write gps exif");

        let altitude = read_sync(&path.to_string_lossy())
            .expect("read exif")
            .gps
            .expect("gps present")
            .altitude
            .expect("altitude present");
        assert!(altitude < 0.0, "below sea level must be read as negative");
        assert!(
            (altitude + 430.0).abs() < 1.0,
            "expected about -430 m, got {altitude}"
        );
    }
}
