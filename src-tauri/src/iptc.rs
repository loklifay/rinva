//! IPTC IIM: photo captions that predate XMP.
//!
//! Per MWG, IIM is written only where it already exists: the application's fields are made equal
//! to the XMP values ([`Iptc::rewrite`]); other records and Photoshop resources pass through.
//!
//! In a JPEG, one or more consecutive `APP13` segments with the `Photoshop 3.0\0` header carry
//! `8BIM` resources. Resource `0x0404` is IIM: records of marker `0x1C`, record number, field
//! number, length, value.

use crate::error::{CommandError, CommandResult, ErrorCode};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::ops::Range;

const APP13_HEADER: &[u8] = b"Photoshop 3.0\0";

const RESOURCE_IPTC: u16 = 0x0404;

/// MD5 of the IIM block (PSIR 1061); MWG readers use it to tell the XMP is in sync with the block.
const RESOURCE_DIGEST: u16 = 0x0425;

/// Photoshop resource signatures ExifTool accepts. IIM lives only under `8BIM`.
const RESOURCE_SIGNATURES: [&[u8]; 5] = [b"8BIM", b"PHUT", b"DCSR", b"AgHg", b"MeSa"];

const TAG_MARKER: u8 = 0x1C;

/// IIM record with the descriptive fields.
const RECORD_APPLICATION: u8 = 2;

/// Record with the envelope settings; field 90 declares the value encoding.
const RECORD_ENVELOPE: u8 = 1;
const FIELD_CODED_CHARACTER_SET: u8 = 90;

/// Field 0 of every record is its version; IIM requires it in any non-empty record. The value is
/// the one ExifTool writes.
const FIELD_RECORD_VERSION: u8 = 0;
const RECORD_VERSION: [u8; 2] = [0, 4];

/// Record 2 fields holding numbers and binary preview data, which text re-encoding would corrupt.
const BINARY_APPLICATION_FIELDS: [u8; 4] = [FIELD_RECORD_VERSION, 200, 201, 202];

/// ISO 2022 escape sequence that declares UTF-8 in IIM.
const UTF8_ESCAPE: &[u8] = b"\x1B%G";

/// Cap on Photoshop resources joined from segments. Each segment is under 64 KiB, but the file
/// sets their count.
const MAX_RESOURCES_BYTES: usize = 16 * 1024 * 1024;

/// Resource bytes per segment; the Photoshop header repeats in each. Resources are split at this
/// boundary regardless of resource boundaries, as ExifTool does.
const SEGMENT_RESOURCE_BYTES: usize = 0xFFFD - APP13_HEADER.len();

/// Record 2 field numbers the application can show.
pub mod field {
    /// `2:05` Object Name, the photo title.
    pub const TITLE: u8 = 5;
    /// `2:25` Keywords, one word per record.
    pub const KEYWORDS: u8 = 25;
    /// `2:40` Special Instructions.
    pub const INSTRUCTIONS: u8 = 40;
    /// `2:80` By-line, the author; repeatable.
    pub const CREATOR: u8 = 80;
    /// `2:90` City.
    pub const CITY: u8 = 90;
    /// `2:95` Province/State.
    pub const STATE: u8 = 95;
    /// `2:101` Country/Primary Location Name.
    pub const COUNTRY: u8 = 101;
    /// `2:105` Headline.
    pub const HEADLINE: u8 = 105;
    /// `2:110` Credit.
    pub const CREDIT: u8 = 110;
    /// `2:115` Source.
    pub const SOURCE: u8 = 115;
    /// `2:116` Copyright Notice.
    pub const COPYRIGHT: u8 = 116;
    /// `2:120` Caption/Abstract, the description.
    pub const DESCRIPTION: u8 = 120;

    /// Maximum value length in bytes per IIM 4.2 (ExifTool `IPTC.pm`); longer values are
    /// truncated and the full text stays in XMP. `None` for fields the application does not write.
    pub(crate) fn limit(field: u8) -> Option<usize> {
        Some(match field {
            TITLE | KEYWORDS | COUNTRY => 64,
            INSTRUCTIONS | HEADLINE => 256,
            CREATOR | CITY | STATE | CREDIT | SOURCE => 32,
            COPYRIGHT => 128,
            DESCRIPTION => 2000,
            _ => return None,
        })
    }
}

/// Parsed record 2: field number to its values in order.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Iptc {
    fields: HashMap<u8, Vec<String>>,
    source: Option<Source>,
}

/// Where the IIM block sat in the file, kept for rewriting.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Source {
    /// Joined payloads of consecutive `APP13` segments, without headers.
    resources: Vec<u8>,
    /// Data of resource `0x0404` within `resources`.
    block: Range<usize>,
    digest: [u8; 16],
    /// The Photoshop segments form one run and parse to the end; rewriting would drop foreign
    /// data otherwise.
    rewritable: bool,
}

impl Iptc {
    /// First non-empty value of the field.
    pub fn text(&self, field: u8) -> Option<&str> {
        self.fields
            .get(&field)?
            .iter()
            .map(String::as_str)
            .find(|value| !value.is_empty())
    }

    /// All values of the field; repeated records form a list.
    pub fn list(&self, field: u8) -> &[String] {
        self.fields
            .get(&field)
            .map_or(&[] as &[String], Vec::as_slice)
    }

    pub fn is_empty(&self) -> bool {
        self.fields.is_empty()
    }

    /// MD5 of the `0x0404` resource data, without the `8BIM` header and padding byte, as ExifTool
    /// (`CurrentIPTCDigest`) and Adobe compute it. `None` if the file has no IIM block.
    pub fn digest(&self) -> Option<[u8; 16]> {
        self.source.as_ref().map(|source| source.digest)
    }

    /// `APP13` with the fields in `values` set (an empty list removes a field) and the new block's
    /// MD5 in `0x0425`. Values are UTF-8 with a `1:90` declaration (MWG). `None` if there is no
    /// block or it cannot be rebuilt.
    pub fn rewrite(&self, values: &[(u8, Vec<String>)]) -> Option<Rewrite> {
        let source = self.source.as_ref().filter(|source| source.rewritable)?;
        let block = rewrite_block(&source.resources[source.block.clone()], values)?;
        let digest = digest_of(&block);
        let resources = rebuild_resources(&source.resources, &block, &digest);
        Some(Rewrite {
            before: source.resources.clone(),
            after: resources,
            digest,
        })
    }
}

/// Rebuilt Photoshop resources that replace the file's `APP13` segments.
#[derive(Debug)]
pub struct Rewrite {
    before: Vec<u8>,
    after: Vec<u8>,
    digest: [u8; 16],
}

impl Rewrite {
    /// MD5 of the new IIM block, as stored in resource `0x0425`.
    pub fn digest(&self) -> [u8; 16] {
        self.digest
    }

    /// Writes `jpeg` to `out` with new `APP13` segments (see [`SEGMENT_RESOURCE_BYTES`]).
    /// [`ErrorCode::FileChanged`], before any write, if the file's segments changed since the build.
    pub fn write(&self, jpeg: &[u8], out: &mut dyn Write) -> CommandResult<()> {
        let written = |result: std::io::Result<()>| {
            result.map_err(|e| CommandError::from(e).context("Failed to write image"))
        };
        if self.before == self.after {
            return written(out.write_all(jpeg));
        }
        let changed = || {
            CommandError::new(
                ErrorCode::FileChanged,
                "The IPTC block changed while the captions were being written",
            )
        };
        let segments: Vec<(u8, Range<usize>)> = crate::jpeg_segments::in_memory(jpeg).collect();
        let is_photoshop = |(marker, segment): &(u8, Range<usize>)| {
            *marker == 0xED && jpeg[segment.start + 4..segment.end].starts_with(APP13_HEADER)
        };
        let Some(first) = segments.iter().position(is_photoshop) else {
            return Err(changed());
        };
        let run = &segments[first
            ..first
                + segments[first..]
                    .iter()
                    .take_while(|segment| is_photoshop(segment))
                    .count()];
        if segments[first + run.len()..].iter().any(is_photoshop) {
            return Err(changed());
        }
        let before: Vec<u8> = run
            .iter()
            .flat_map(|(_, segment)| &jpeg[segment.start + 4 + APP13_HEADER.len()..segment.end])
            .copied()
            .collect();
        if before != self.before {
            return Err(changed());
        }
        let (Some((_, head)), Some((_, tail))) = (run.first(), run.last()) else {
            return Err(changed());
        };

        written(self.write_replacing(jpeg, head.start..tail.end, out))
    }

    fn write_replacing(
        &self,
        jpeg: &[u8],
        run: Range<usize>,
        out: &mut dyn Write,
    ) -> std::io::Result<()> {
        out.write_all(&jpeg[..run.start])?;
        for part in self.after.chunks(SEGMENT_RESOURCE_BYTES) {
            out.write_all(&[0xFF, 0xED])?;
            out.write_all(&((2 + APP13_HEADER.len() + part.len()) as u16).to_be_bytes())?;
            out.write_all(APP13_HEADER)?;
            out.write_all(part)?;
        }
        out.write_all(&jpeg[run.end..])
    }
}

fn digest_of(data: &[u8]) -> [u8; 16] {
    use md5::Digest as _;
    md5::Md5::digest(data).into()
}

/// IIM records of a file; empty for a non-JPEG or a file without the segment.
pub fn read(path: &str) -> Iptc {
    let Some((resources, single_run)) = read_app13(path) else {
        return Iptc::default();
    };
    let (found, complete) = walk_resources(&resources);
    let Some(iptc) = found.iter().find(|resource| resource.is_iptc()) else {
        return Iptc::default();
    };
    let block = iptc.data.clone();
    let parsed = parse(&resources[block.clone()]);
    Iptc {
        source: Some(Source {
            digest: digest_of(&resources[block.clone()]),
            rewritable: single_run && complete,
            block,
            resources,
        }),
        ..parsed
    }
}

/// Photoshop resources of the first run of consecutive `APP13` segments, joined, and whether it
/// is the only run. As in ExifTool, a foreign segment ends the run.
fn read_app13(path: &str) -> Option<(Vec<u8>, bool)> {
    // TIFF keeps IIM in tag 33723, which is not read.
    if !matches!(crate::utils::ext_of(path).as_str(), "jpg" | "jpeg") {
        return None;
    }

    let mut reader = crate::jpeg_segments::open(path)?;
    let mut resources: Option<Vec<u8>> = None;
    let mut in_run = false;
    while let Some((marker, length)) = crate::jpeg_segments::next_segment(&mut reader) {
        let photoshop = if marker == 0xED && length > APP13_HEADER.len() {
            let mut payload = vec![0u8; length];
            if reader.read_exact(&mut payload).is_err() {
                return resources.map(|resources| (resources, false));
            }
            payload.strip_prefix(APP13_HEADER).map(<[u8]>::to_vec)
        } else {
            if reader.seek_relative(length as i64).is_err() {
                return resources.map(|resources| (resources, false));
            }
            None
        };
        match (photoshop, resources.as_mut()) {
            (None, _) => in_run = false,
            (Some(part), None) => {
                resources = Some(part);
                in_run = true;
            }
            (Some(part), Some(found))
                if in_run && found.len() + part.len() <= MAX_RESOURCES_BYTES =>
            {
                found.extend_from_slice(&part);
            }
            (Some(_), Some(_)) => return resources.map(|resources| (resources, false)),
        }
    }
    resources.map(|resources| (resources, true))
}

/// Photoshop resource inside `APP13`: signature, id, Pascal-string name, data length and data;
/// name and data are padded to even length.
struct Resource {
    signature: [u8; 4],
    id: u16,
    /// The whole resource including padding.
    span: Range<usize>,
    /// End of the name, where the data length starts.
    name_end: usize,
    data: Range<usize>,
}

impl Resource {
    fn is(&self, id: u16) -> bool {
        &self.signature == b"8BIM" && self.id == id
    }

    fn is_iptc(&self) -> bool {
        self.is(RESOURCE_IPTC)
    }
}

/// Resources in order, and whether parsing reached the end of the data. It stops at garbage
/// between blocks, keeping what was found.
fn walk_resources(data: &[u8]) -> (Vec<Resource>, bool) {
    let mut found = Vec::new();
    let mut position = 0usize;
    while position + 8 <= data.len() {
        let start = position;
        let mut signature = [0u8; 4];
        signature.copy_from_slice(&data[position..position + 4]);
        if !RESOURCE_SIGNATURES.contains(&&signature[..]) {
            return (found, false);
        }
        let id = u16::from_be_bytes([data[position + 4], data[position + 5]]);
        position += 6;

        let name_length = usize::from(data[position]);
        // The Pascal string including its length byte is padded to even length.
        position += 1 + name_length + usize::from(name_length % 2 == 0);
        let name_end = position;

        let Some(size) = data.get(position..position + 4) else {
            return (found, false);
        };
        let size = u32::from_be_bytes([size[0], size[1], size[2], size[3]]) as usize;
        position += 4;

        let Some(end) = position.checked_add(size).filter(|end| *end <= data.len()) else {
            return (found, false);
        };
        let data_range = position..end;
        position = (end + size % 2).min(data.len());
        found.push(Resource {
            signature,
            id,
            span: start..position,
            name_end,
            data: data_range,
        });
    }
    (found, true)
}

/// Resources with the new IIM block and its digest, the rest byte for byte. A missing `0x0425`
/// resource is appended with an empty name, as ExifTool does.
fn rebuild_resources(resources: &[u8], block: &[u8], digest: &[u8; 16]) -> Vec<u8> {
    let (found, _) = walk_resources(resources);
    let mut out = Vec::with_capacity(resources.len() + block.len());
    let mut digest_written = false;
    for resource in &found {
        let data: &[u8] = if resource.is_iptc() {
            block
        } else if resource.is(RESOURCE_DIGEST) {
            digest_written = true;
            digest
        } else {
            out.extend_from_slice(&resources[resource.span.clone()]);
            continue;
        };
        out.extend_from_slice(&resources[resource.span.start..resource.name_end]);
        push_resource_data(&mut out, data);
    }
    let tail = found.last().map_or(0, |resource| resource.span.end);
    out.extend_from_slice(&resources[tail..]);
    if !digest_written {
        out.extend_from_slice(b"8BIM");
        out.extend_from_slice(&RESOURCE_DIGEST.to_be_bytes());
        out.extend_from_slice(&[0, 0]);
        push_resource_data(&mut out, digest);
    }
    out
}

fn push_resource_data(out: &mut Vec<u8>, data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(data);
    if data.len() % 2 == 1 {
        out.push(0);
    }
}

/// IIM record inside a block.
struct Entry {
    record: u8,
    field: u8,
    /// The whole record including its header.
    span: Range<usize>,
    value: Range<usize>,
    /// Length stored in extended form, used for binary data rather than captions.
    extended: bool,
}

/// Records of a block in order, and whether it parsed to the end; zeros after the last record are
/// padding. A set high bit in the length marks an extended record.
fn entries(block: &[u8]) -> (Vec<Entry>, bool) {
    let mut found = Vec::new();
    let mut position = 0usize;
    while position + 5 <= block.len() {
        if block[position] != TAG_MARKER {
            break;
        }
        let start = position;
        let record = block[position + 1];
        let field = block[position + 2];
        let size = u16::from_be_bytes([block[position + 3], block[position + 4]]);
        position += 5;

        let extended = size & 0x8000 != 0;
        let size = if extended {
            let count = usize::from(size & 0x7FFF);
            let Some(bytes) = block.get(position..position + count).filter(|_| count <= 8) else {
                return (found, false);
            };
            position += count;
            let size = bytes
                .iter()
                .fold(0u64, |size, byte| (size << 8) | u64::from(*byte));
            let Ok(size) = usize::try_from(size) else {
                return (found, false);
            };
            size
        } else {
            usize::from(size)
        };
        let Some(end) = position.checked_add(size).filter(|end| *end <= block.len()) else {
            return (found, false);
        };
        found.push(Entry {
            record,
            field,
            span: start..end,
            value: position..end,
            extended,
        });
        position = end;
    }
    (found, block[position..].iter().all(|byte| *byte == 0))
}

/// Record 2 entries of an IIM block.
fn parse(block: &[u8]) -> Iptc {
    let mut found: HashMap<u8, Vec<String>> = HashMap::new();
    // Without a declaration, values are Latin-1 or undeclared UTF-8 (see `decode`).
    let mut utf8 = false;

    for entry in entries(block).0 {
        let value = &block[entry.value];
        if entry.record == RECORD_ENVELOPE && entry.field == FIELD_CODED_CHARACTER_SET {
            utf8 = value == UTF8_ESCAPE;
            continue;
        }
        if entry.record != RECORD_APPLICATION || entry.extended {
            continue;
        }

        let text = decode(value, utf8);
        let text = text.trim();
        if !text.is_empty() {
            found.entry(entry.field).or_default().push(text.to_string());
        }
    }

    Iptc {
        fields: found,
        source: None,
    }
}

/// IIM block with the fields in `values` set (see [`Iptc::rewrite`]). `None` if the block does not
/// parse to the end or its records are out of order, leaving no place to insert.
fn rewrite_block(block: &[u8], values: &[(u8, Vec<String>)]) -> Option<Vec<u8>> {
    let (entries, complete) = entries(block);
    if !complete || !entries.is_sorted_by_key(|entry| entry.record) {
        return None;
    }
    let utf8 = entries
        .iter()
        .rfind(|entry| entry.record == RECORD_ENVELOPE && entry.field == FIELD_CODED_CHARACTER_SET)
        .is_some_and(|entry| &block[entry.value.clone()] == UTF8_ESCAPE);

    let mut changed: Vec<(u8, Vec<&str>)> = values
        .iter()
        .filter_map(|(field, wanted)| {
            let limit = field::limit(*field)?;
            let wanted: Vec<&str> = wanted
                .iter()
                .map(|value| value[..value.floor_char_boundary(limit)].trim())
                .filter(|value| !value.is_empty())
                .collect();
            let present: Vec<String> = entries
                .iter()
                .filter(|entry| {
                    entry.record == RECORD_APPLICATION && entry.field == *field && !entry.extended
                })
                .map(|entry| decode(&block[entry.value.clone()], utf8).trim().to_string())
                .filter(|value| !value.is_empty())
                .collect();
            (present != wanted).then_some((*field, wanted))
        })
        .collect();
    if changed.is_empty() {
        return Some(block.to_vec());
    }
    changed.sort_by_key(|(field, _)| *field);

    let mut out = Vec::with_capacity(block.len() + 256);
    for entry in entries
        .iter()
        .filter(|entry| entry.record < RECORD_ENVELOPE)
    {
        out.extend_from_slice(&block[entry.span.clone()]);
    }
    write_envelope(
        &mut out,
        block,
        entries
            .iter()
            .filter(|entry| entry.record == RECORD_ENVELOPE),
    );
    write_application(
        &mut out,
        block,
        entries
            .iter()
            .filter(|entry| entry.record == RECORD_APPLICATION),
        &changed,
        utf8,
    );
    for entry in entries
        .iter()
        .filter(|entry| entry.record > RECORD_APPLICATION)
    {
        out.extend_from_slice(&block[entry.span.clone()]);
    }
    Some(out)
}

/// Record 1 with a UTF-8 declaration in place of the old `1:90`, plus a record version if absent.
fn write_envelope<'a>(out: &mut Vec<u8>, block: &[u8], entries: impl Iterator<Item = &'a Entry>) {
    let entries: Vec<&Entry> = entries.collect();
    if !entries
        .iter()
        .any(|entry| entry.field == FIELD_RECORD_VERSION)
    {
        push_entry(out, RECORD_ENVELOPE, FIELD_RECORD_VERSION, &RECORD_VERSION);
    }
    let mut declared = false;
    for entry in entries {
        if !declared && entry.field >= FIELD_CODED_CHARACTER_SET {
            push_entry(out, RECORD_ENVELOPE, FIELD_CODED_CHARACTER_SET, UTF8_ESCAPE);
            declared = true;
        }
        if entry.field != FIELD_CODED_CHARACTER_SET {
            out.extend_from_slice(&block[entry.span.clone()]);
        }
    }
    if !declared {
        push_entry(out, RECORD_ENVELOPE, FIELD_CODED_CHARACTER_SET, UTF8_ESCAPE);
    }
}

/// Record 2 with the new values of changed fields. As in ExifTool, a value replaces the field's
/// first old entry and a new field is appended in field order.
fn write_application<'a>(
    out: &mut Vec<u8>,
    block: &[u8],
    entries: impl Iterator<Item = &'a Entry>,
    changed: &[(u8, Vec<&str>)],
    utf8: bool,
) {
    let mut written: Vec<(u8, Vec<u8>)> = Vec::new();
    let mut placed: Vec<u8> = Vec::new();
    for entry in entries {
        if let Some((field, values)) = changed.iter().find(|(field, _)| *field == entry.field) {
            if !placed.contains(field) {
                placed.push(*field);
                written.extend(application_entries(*field, values));
            }
            continue;
        }
        written.push((entry.field, in_utf8(block, entry, utf8)));
    }
    for (field, values) in changed {
        if !placed.contains(field) {
            written.extend(application_entries(*field, values));
        }
    }

    if written
        .iter()
        .all(|(field, _)| *field == FIELD_RECORD_VERSION)
    {
        return;
    }
    if !written
        .iter()
        .any(|(field, _)| *field == FIELD_RECORD_VERSION)
    {
        push_entry(
            out,
            RECORD_APPLICATION,
            FIELD_RECORD_VERSION,
            &RECORD_VERSION,
        );
    }
    for (_, bytes) in written {
        out.extend_from_slice(&bytes);
    }
}

fn application_entries(field: u8, values: &[&str]) -> Vec<(u8, Vec<u8>)> {
    values
        .iter()
        .map(|value| {
            let mut bytes = Vec::new();
            push_entry(&mut bytes, RECORD_APPLICATION, field, value.as_bytes());
            (field, bytes)
        })
        .collect()
}

/// Record 2 entry in UTF-8; other encodings are converted by the rule used for reading
/// ([`decode`]).
fn in_utf8(block: &[u8], entry: &Entry, utf8: bool) -> Vec<u8> {
    let raw = &block[entry.span.clone()];
    if utf8 || entry.extended || BINARY_APPLICATION_FIELDS.contains(&entry.field) {
        return raw.to_vec();
    }
    let value = &block[entry.value.clone()];
    let text = decode(value, false);
    if text.as_bytes() == value {
        return raw.to_vec();
    }
    let mut bytes = Vec::new();
    push_entry(&mut bytes, entry.record, entry.field, text.as_bytes());
    bytes
}

/// Record with header. A value longer than `0x7FFF` uses the extended form with a four-byte
/// length, as ExifTool writes it.
fn push_entry(out: &mut Vec<u8>, record: u8, field: u8, value: &[u8]) {
    out.extend_from_slice(&[TAG_MARKER, record, field]);
    match u16::try_from(value.len())
        .ok()
        .filter(|size| *size <= 0x7FFF)
    {
        Some(size) => out.extend_from_slice(&size.to_be_bytes()),
        None => {
            out.extend_from_slice(&0x8004u16.to_be_bytes());
            out.extend_from_slice(&(value.len() as u32).to_be_bytes());
        }
    }
    out.extend_from_slice(value);
}

/// Decodes a record value. Without a declaration MWG says to try UTF-8 first and fall back to
/// the local encoding (Latin-1 here). Invalid bytes in declared UTF-8 are replaced.
fn decode(value: &[u8], utf8: bool) -> String {
    if utf8 {
        return String::from_utf8_lossy(value).into_owned();
    }
    if let Ok(text) = std::str::from_utf8(value) {
        return text.to_string();
    }
    value.iter().map(|byte| char::from(*byte)).collect()
}

/// Builders for files with IIM records, shared with the tests in [`crate::metadata`].
#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    /// Builds an IIM block from `(record, field, value)` entries.
    pub(crate) fn iim(entries: &[(u8, u8, &[u8])]) -> Vec<u8> {
        let mut block = Vec::new();
        for (record, field, value) in entries {
            block.push(TAG_MARKER);
            block.push(*record);
            block.push(*field);
            block.extend_from_slice(&(value.len() as u16).to_be_bytes());
            block.extend_from_slice(value);
        }
        block
    }
    pub(crate) fn resource(id: u16, payload: &[u8]) -> Vec<u8> {
        named_resource(id, b"", payload)
    }
    /// `8BIM` resource with a Pascal-string name, padded together with its length byte.
    pub(crate) fn named_resource(id: u16, name: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"8BIM");
        out.extend_from_slice(&id.to_be_bytes());
        out.push(name.len() as u8);
        out.extend_from_slice(name);
        if (1 + name.len()) % 2 == 1 {
            out.push(0);
        }
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
        if payload.len() % 2 == 1 {
            out.push(0);
        }
        out
    }
    pub(crate) fn app13(resources: &[u8]) -> Vec<u8> {
        let mut payload = Vec::from(APP13_HEADER);
        payload.extend_from_slice(resources);

        let mut out = vec![0xFF, 0xED];
        out.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&payload);
        out
    }
    /// JPEG with the segment right after the SOI marker, as Photoshop writes it.
    pub(crate) fn jpeg_with_segment(dir: &std::path::Path, name: &str, segment: &[u8]) -> String {
        let path = dir.join(name);
        image::DynamicImage::ImageRgb8(image::ImageBuffer::from_pixel(
            8,
            8,
            image::Rgb([10u8, 20, 30]),
        ))
        .save(&path)
        .expect("write jpeg");

        let bytes = std::fs::read(&path).expect("read jpeg");
        let mut out = Vec::from(&bytes[..2]);
        out.extend_from_slice(segment);
        out.extend_from_slice(&bytes[2..]);
        std::fs::write(&path, out).expect("rewrite jpeg");

        path.to_string_lossy().into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::*;
    use super::*;

    fn applied(rewrite: &Rewrite, jpeg: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        rewrite.write(jpeg, &mut out).expect("apply rewrite");
        out
    }

    #[test]
    fn a_rewrite_over_a_changed_block_writes_nothing() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[(RECORD_APPLICATION, field::TITLE, b"Sunset")]);
        let path = jpeg_with_segment(
            dir.path(),
            "raced.jpg",
            &app13(&resource(RESOURCE_IPTC, &block)),
        );
        let rewrite = read(&path)
            .rewrite(&[(field::TITLE, vec!["Harbour".into()])])
            .expect("the block is rebuilt");
        let other = iim(&[(RECORD_APPLICATION, field::TITLE, b"Elsewhere")]);
        let raced = jpeg_with_segment(
            dir.path(),
            "raced.jpg",
            &app13(&resource(RESOURCE_IPTC, &other)),
        );

        let mut out = Vec::new();
        let error = rewrite
            .write(&std::fs::read(&raced).expect("read jpeg"), &mut out)
            .expect_err("the segments no longer match");

        assert_eq!(error.code(), ErrorCode::FileChanged);
        assert!(out.is_empty());
    }

    #[test]
    fn iptc_is_read_from_a_real_jpeg() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[
            (RECORD_APPLICATION, field::TITLE, b"Sunset"),
            (RECORD_APPLICATION, field::KEYWORDS, b"sea"),
            (RECORD_APPLICATION, field::KEYWORDS, b"evening"),
        ]);
        let path = jpeg_with_segment(
            dir.path(),
            "stock.jpg",
            &app13(&resource(RESOURCE_IPTC, &block)),
        );

        let iptc = read(&path);

        assert!(!iptc.is_empty());
        assert_eq!(iptc.text(field::TITLE), Some("Sunset"));
        assert_eq!(iptc.list(field::KEYWORDS), ["sea", "evening"]);
    }

    #[test]
    fn the_iptc_resource_is_found_after_a_named_one() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let mut resources = named_resource(0x040C, b"thumb", b"preview bytes");
        resources.extend_from_slice(&named_resource(
            RESOURCE_IPTC,
            b"iptc",
            &iim(&[(RECORD_APPLICATION, field::HEADLINE, b"Headline")]),
        ));
        let path = jpeg_with_segment(dir.path(), "named.jpg", &app13(&resources));

        assert_eq!(read(&path).text(field::HEADLINE), Some("Headline"));
    }

    /// The block has odd length, so the file holds a padding byte after it.
    #[test]
    fn the_digest_covers_the_resource_data_without_padding() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[(RECORD_APPLICATION, field::TITLE, b"Sunset")]);
        assert_eq!(block.len() % 2, 1);
        let path = jpeg_with_segment(
            dir.path(),
            "odd.jpg",
            &app13(&resource(RESOURCE_IPTC, &block)),
        );

        let digest = read(&path).digest().expect("the IIM block is present");

        assert_eq!(
            digest,
            [
                0x19, 0x21, 0xe2, 0x60, 0xbe, 0xae, 0xfd, 0xef, 0x14, 0x65, 0xb3, 0xfc, 0x6d, 0x44,
                0x40, 0xfe
            ]
        );
    }

    #[test]
    fn a_jpeg_without_the_segment_reports_nothing() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = jpeg_with_segment(dir.path(), "plain.jpg", &[]);

        assert!(read(&path).is_empty());
        assert_eq!(read(&path).digest(), None);
    }

    #[test]
    fn an_app13_without_the_photoshop_header_is_ignored() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let payload = b"Adobe_CM\0whatever";
        let mut segment = vec![0xFF, 0xED];
        segment.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        segment.extend_from_slice(payload);
        let path = jpeg_with_segment(dir.path(), "foreign.jpg", &segment);

        assert!(read(&path).is_empty());
    }

    #[test]
    fn other_formats_are_not_walked() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("shot.png");
        std::fs::write(&path, b"not a jpeg at all").expect("write");

        assert!(read(&path.to_string_lossy()).is_empty());
    }

    #[test]
    fn a_large_segment_is_still_read() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let mut entries: Vec<(u8, u8, &[u8])> = Vec::new();
        let filler = vec![b'a'; 200];
        for _ in 0..20 {
            entries.push((RECORD_APPLICATION, field::KEYWORDS, &filler));
        }
        entries.push((RECORD_APPLICATION, field::TITLE, b"Sunset"));
        let block = iim(&entries);
        assert!(block.len() > 4096, "the segment must be noticeably large");
        let path = jpeg_with_segment(
            dir.path(),
            "wordy.jpg",
            &app13(&resource(RESOURCE_IPTC, &block)),
        );

        let iptc = read(&path);

        assert_eq!(iptc.text(field::TITLE), Some("Sunset"));
        assert_eq!(iptc.list(field::KEYWORDS).len(), 20);
    }

    #[test]
    fn application_record_fields_are_read() {
        let block = iim(&[
            (RECORD_APPLICATION, field::TITLE, b"Sunset"),
            (RECORD_APPLICATION, field::DESCRIPTION, b"A quiet evening"),
        ]);

        let iptc = parse(&block);

        assert_eq!(iptc.text(field::TITLE), Some("Sunset"));
        assert_eq!(iptc.text(field::DESCRIPTION), Some("A quiet evening"));
    }

    #[test]
    fn a_repeated_field_becomes_a_list() {
        let block = iim(&[
            (RECORD_APPLICATION, field::KEYWORDS, b"sea"),
            (RECORD_APPLICATION, field::KEYWORDS, b"sunset"),
        ]);

        assert_eq!(parse(&block).list(field::KEYWORDS), ["sea", "sunset"]);
    }

    #[test]
    fn values_without_a_declared_charset_are_latin1() {
        let block = iim(&[(
            RECORD_APPLICATION,
            field::CREATOR,
            &[0xC9, 0x6D, 0x69, 0x6C],
        )]);

        assert_eq!(parse(&block).text(field::CREATOR), Some("Émil"));
    }

    #[test]
    fn a_declared_utf8_charset_switches_the_decoding() {
        let mut city = "Москва".as_bytes().to_vec();
        city.push(0xFF);
        let block = iim(&[
            (RECORD_ENVELOPE, FIELD_CODED_CHARACTER_SET, UTF8_ESCAPE),
            (RECORD_APPLICATION, field::CITY, &city),
        ]);

        assert_eq!(parse(&block).text(field::CITY), Some("Москва\u{FFFD}"));
    }

    #[test]
    fn undeclared_valid_utf8_is_read_as_utf8() {
        let block = iim(&[(RECORD_APPLICATION, field::CITY, "Москва".as_bytes())]);

        assert_eq!(parse(&block).text(field::CITY), Some("Москва"));
    }

    #[test]
    fn the_envelope_record_is_not_reported_as_a_field() {
        let block = iim(&[(RECORD_ENVELOPE, field::TITLE, b"envelope only")]);

        assert!(parse(&block).is_empty());
    }

    #[test]
    fn the_iptc_resource_is_found_among_others() {
        let iptc = iim(&[(RECORD_APPLICATION, field::HEADLINE, b"Headline")]);
        let mut data = resource(0x040C, b"thumbnail bytes");
        data.extend_from_slice(&resource(RESOURCE_IPTC, &iptc));

        let (resources, complete) = walk_resources(&data);
        let found = resources
            .iter()
            .find(|resource| resource.is_iptc())
            .expect("resource");

        assert!(complete);
        assert_eq!(
            parse(&data[found.data.clone()]).text(field::HEADLINE),
            Some("Headline")
        );
    }

    #[test]
    fn a_rewrite_keeps_other_resources_and_updates_the_digest() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[
            (RECORD_APPLICATION, field::TITLE, b"Sunset"),
            (RECORD_APPLICATION, field::KEYWORDS, b"sea"),
        ]);
        let thumbnail = named_resource(0x040C, b"thumb", b"preview bytes");
        let mut resources = thumbnail.clone();
        resources.extend_from_slice(&resource(RESOURCE_IPTC, &block));
        resources.extend_from_slice(&resource(RESOURCE_DIGEST, &digest_of(&block)));
        let path = jpeg_with_segment(dir.path(), "stock.jpg", &app13(&resources));

        let rewrite = read(&path)
            .rewrite(&[(field::TITLE, vec!["Harbour".into()])])
            .expect("the block is rebuilt");
        let rewritten = applied(&rewrite, &std::fs::read(&path).expect("read jpeg"));
        std::fs::write(&path, rewritten).expect("write jpeg");

        let iptc = read(&path);
        assert_eq!(iptc.text(field::TITLE), Some("Harbour"));
        assert_eq!(iptc.list(field::KEYWORDS), ["sea"]);
        assert_eq!(iptc.digest(), Some(rewrite.digest()));
        let (app13, _) = read_app13(&path).expect("APP13 is present");
        assert!(
            app13.starts_with(&thumbnail),
            "the thumbnail is byte for byte identical"
        );
        let (found, complete) = walk_resources(&app13);
        assert!(complete);
        let digests: Vec<&[u8]> = found
            .iter()
            .filter(|resource| resource.is(RESOURCE_DIGEST))
            .map(|resource| &app13[resource.data.clone()])
            .collect();
        assert_eq!(digests, [&rewrite.digest()[..]]);
    }

    /// The untouched Latin-1 `SUBLOCATION` field also moves to UTF-8.
    #[test]
    fn a_latin1_block_moves_to_utf8_as_a_whole() {
        const SUBLOCATION: u8 = 92;
        let block = iim(&[
            (
                RECORD_APPLICATION,
                field::CREATOR,
                &[0xC9, 0x6D, 0x69, 0x6C],
            ),
            (RECORD_APPLICATION, SUBLOCATION, &[0x43, 0x61, 0x66, 0xE9]),
        ]);

        let rewritten = rewrite_block(
            &block,
            &[
                (field::CREATOR, vec!["Émil".into()]),
                (field::CITY, vec!["Москва".into()]),
            ],
        )
        .expect("the block is rebuilt");

        let (entries, complete) = entries(&rewritten);
        assert!(complete);
        assert!(entries.iter().any(|entry| {
            entry.record == RECORD_ENVELOPE
                && entry.field == FIELD_CODED_CHARACTER_SET
                && rewritten[entry.value.clone()] == *UTF8_ESCAPE
        }));
        let iptc = parse(&rewritten);
        assert_eq!(iptc.text(field::CREATOR), Some("Émil"));
        assert_eq!(iptc.text(SUBLOCATION), Some("Café"));
        assert_eq!(iptc.text(field::CITY), Some("Москва"));
    }

    /// The trailing space in `TITLE` does not count as a difference.
    #[test]
    fn a_block_that_already_matches_is_left_as_is() {
        let block = iim(&[
            (RECORD_APPLICATION, field::TITLE, b"Sunset "),
            (RECORD_APPLICATION, field::KEYWORDS, b"sea"),
        ]);

        let rewritten = rewrite_block(
            &block,
            &[
                (field::TITLE, vec!["Sunset".into()]),
                (field::KEYWORDS, vec!["sea".into()]),
            ],
        );

        assert_eq!(rewritten, Some(block));
    }

    /// The 32-byte `CITY` limit falls in the middle of a Cyrillic letter.
    #[test]
    fn a_long_value_is_cut_on_a_character_boundary() {
        let rewritten = rewrite_block(
            &iim(&[]),
            &[(field::CITY, vec!["Петропавловск-Камчатский".into()])],
        )
        .expect("the block is rebuilt");

        assert_eq!(
            parse(&rewritten).text(field::CITY),
            Some("Петропавловск-Ка")
        );
    }

    #[test]
    fn a_block_cut_by_the_segment_boundary_is_read_whole() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[
            (RECORD_APPLICATION, field::TITLE, b"Sunset"),
            (RECORD_APPLICATION, field::CITY, b"Haifa"),
        ]);
        let mut resources = named_resource(0x040C, b"thumb", b"preview");
        let cut = resources.len() + 20;
        resources.extend_from_slice(&resource(RESOURCE_IPTC, &block));
        let mut segments = app13(&resources[..cut]);
        segments.extend_from_slice(&app13(&resources[cut..]));
        let path = jpeg_with_segment(dir.path(), "cut.jpg", &segments);

        let iptc = read(&path);

        assert_eq!(iptc.text(field::TITLE), Some("Sunset"));
        assert_eq!(iptc.text(field::CITY), Some("Haifa"));
        assert_eq!(iptc.digest(), Some(digest_of(&block)));
    }

    #[test]
    fn resources_split_across_segments_are_rewritten_as_a_whole() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[(RECORD_APPLICATION, field::TITLE, b"Sunset")]);
        let thumbnail = named_resource(0x040C, b"thumb", b"preview");
        let mut segments = app13(&resource(RESOURCE_IPTC, &block));
        segments.extend_from_slice(&app13(&thumbnail));
        let path = jpeg_with_segment(dir.path(), "split.jpg", &segments);

        let rewrite = read(&path)
            .rewrite(&[(field::TITLE, vec!["Harbour".into()])])
            .expect("the block is rebuilt");
        let rewritten = applied(&rewrite, &std::fs::read(&path).expect("read jpeg"));
        std::fs::write(&path, &rewritten).expect("write jpeg");

        let iptc = read(&path);
        assert_eq!(iptc.text(field::TITLE), Some("Harbour"));
        assert_eq!(iptc.digest(), Some(rewrite.digest()));
        assert_eq!(photoshop_segments(&rewritten).len(), 1);
        let (resources, _) = read_app13(&path).expect("APP13 is present");
        let (found, complete) = walk_resources(&resources);
        assert!(complete);
        assert_eq!(
            found
                .iter()
                .filter(|resource| resource.is(0x040C))
                .map(|resource| &resources[resource.span.clone()])
                .collect::<Vec<_>>(),
            [&thumbnail[..]]
        );
    }

    #[test]
    fn resources_larger_than_a_segment_are_written_in_several() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[(RECORD_APPLICATION, field::TITLE, b"Sunset")]);
        let mut resources = named_resource(0x040C, b"thumb", &vec![0x5A; 100_000]);
        resources.extend_from_slice(&resource(RESOURCE_IPTC, &block));
        let mut segments = Vec::new();
        for part in resources.chunks(60_000) {
            segments.extend_from_slice(&app13(part));
        }
        let path = jpeg_with_segment(dir.path(), "large.jpg", &segments);

        let rewrite = read(&path)
            .rewrite(&[(field::TITLE, vec!["Harbour".into()])])
            .expect("the block is rebuilt");
        let rewritten = applied(&rewrite, &std::fs::read(&path).expect("read jpeg"));
        std::fs::write(&path, &rewritten).expect("write jpeg");

        let lengths: Vec<usize> = photoshop_segments(&rewritten)
            .iter()
            .map(|segment| segment.len() - 4)
            .collect();
        assert_eq!(lengths.len(), 2);
        assert_eq!(lengths[0], 0xFFFD);
        let iptc = read(&path);
        assert_eq!(iptc.text(field::TITLE), Some("Harbour"));
        assert_eq!(iptc.digest(), Some(rewrite.digest()));
    }

    /// Only the first resource set is read.
    #[test]
    fn photoshop_segments_apart_are_not_rewritten() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let block = iim(&[(RECORD_APPLICATION, field::TITLE, b"Sunset")]);
        let mut segments = app13(&resource(RESOURCE_IPTC, &block));
        segments.extend_from_slice(&[0xFF, 0xFE, 0x00, 0x06, b'n', b'o', b't', b'e']);
        segments.extend_from_slice(&app13(&named_resource(0x040C, b"thumb", b"preview")));
        let path = jpeg_with_segment(dir.path(), "apart.jpg", &segments);

        let iptc = read(&path);

        assert_eq!(iptc.text(field::TITLE), Some("Sunset"));
        assert!(iptc.rewrite(&[(field::TITLE, Vec::new())]).is_none());
    }

    /// Whole Photoshop `APP13` segments of the file, including marker and length.
    fn photoshop_segments(jpeg: &[u8]) -> Vec<&[u8]> {
        crate::jpeg_segments::in_memory(jpeg)
            .filter(|(marker, segment)| {
                *marker == 0xED && jpeg[segment.start + 4..segment.end].starts_with(APP13_HEADER)
            })
            .map(|(_, segment)| &jpeg[segment])
            .collect()
    }

    #[test]
    fn a_truncated_entry_stops_the_parse_without_losing_the_rest() {
        let mut block = iim(&[(RECORD_APPLICATION, field::TITLE, b"Sunset")]);
        block.extend_from_slice(&[TAG_MARKER, RECORD_APPLICATION, field::CITY, 0x00, 0x40]);

        let iptc = parse(&block);

        assert_eq!(iptc.text(field::TITLE), Some("Sunset"));
        assert_eq!(iptc.text(field::CITY), None);
    }
}
