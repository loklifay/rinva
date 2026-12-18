//! Embedded preview of a RAW file.
//!
//! A camera stores a ready JPEG in the RAW, usually full size; showing it takes tens of
//! milliseconds against hundreds for developing. It sits in standard TIFF tags (CR2, NEF, ARW, DNG,
//! PEF, SRW, RW2), in the header of a custom container (RAF, ISO BMFF boxes in CR3) or in
//! MakerNote, the only place for ORF.
//!
//! Pixels are not decoded; dimensions come from headers. The data is untrusted: every offset is
//! checked against the file length, directory count and depth are capped, and a candidate must
//! start with SOI and contain a frame header, or it is a coincidence rather than a JPEG.

use image::metadata::Orientation;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

/// Embedded preview: JPEG bytes, the dimensions from its header (unrotated), and the rotation to
/// show it with (see [`orientation`]).
pub struct EmbeddedPreview {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub orientation: Orientation,
}

/// Entries per TIFF directory. Real IFDs stay within about a hundred; the cap rejects garbage that
/// would take megabytes to read.
const MAX_IFD_ENTRIES: u16 = 512;

/// Directories parsed per pass over a file. Cycles are caught by the set of visited offsets; this
/// limit bounds work on a file whose directories branch endlessly.
const MAX_IFDS: usize = 64;

/// Directory nesting depth: IFD0, SubIFD, ExifIFD, MakerNote, vendor subdirectory.
const MAX_DEPTH: u8 = 5;

/// Preview size cap. A full-size JPEG from a 50 MP camera weighs a few megabytes; much more is an
/// untrustworthy length.
const MAX_PREVIEW_BYTES: u64 = 64 * 1024 * 1024;

/// Window searched for the JPEG frame header. `APP` segments precede `SOF`; EXIF and an ICC
/// profile together fit in tens of kilobytes.
const JPEG_HEADER_WINDOW: u64 = 256 * 1024;

/// Smallest side at which a find counts as a preview rather than an icon; below it files hold
/// 160×120 thumbnails for the camera's display.
const MIN_PREVIEW_SIDE: u32 = 160;

/// Side from which a preview is usable in place of sensor decoding. It also decides whether to
/// look into MakerNote for what the standard tags did not provide.
pub const USABLE_PREVIEW_SIDE: u32 = 1024;

struct Candidate {
    offset: u64,
    length: u64,
    width: u32,
    height: u32,
}

struct Source {
    file: File,
    len: u64,
}

impl Source {
    fn open(path: &str) -> Option<Self> {
        let file = File::open(path).ok()?;
        let len = file.metadata().ok()?.len();
        Some(Self { file, len })
    }

    fn read_at(&mut self, offset: u64, len: usize) -> Option<Vec<u8>> {
        if len == 0 || offset >= self.len || offset + len as u64 > self.len {
            return None;
        }
        self.file.seek(SeekFrom::Start(offset)).ok()?;
        let mut buf = vec![0u8; len];
        self.file.read_exact(&mut buf).ok()?;
        Some(buf)
    }

    /// Reads at most `len` bytes, fewer if the file ends first; the last candidate's declared
    /// length often runs past the end of the file.
    fn read_upto(&mut self, offset: u64, len: u64) -> Option<Vec<u8>> {
        let available = self.len.checked_sub(offset)?;
        self.read_at(offset, available.min(len) as usize)
    }
}

fn u16_at(buf: &[u8], offset: usize, le: bool) -> u16 {
    let bytes = [buf[offset], buf[offset + 1]];
    if le {
        u16::from_le_bytes(bytes)
    } else {
        u16::from_be_bytes(bytes)
    }
}

fn u32_at(buf: &[u8], offset: usize, le: bool) -> u32 {
    let bytes = [
        buf[offset],
        buf[offset + 1],
        buf[offset + 2],
        buf[offset + 3],
    ];
    if le {
        u32::from_le_bytes(bytes)
    } else {
        u32::from_be_bytes(bytes)
    }
}

struct Entry {
    tag: u16,
    kind: u16,
    count: u32,
    /// The four value bytes: either the value itself or an offset to the data, decided by the
    /// size from type and count.
    value: [u8; 4],
    /// File offset of the entry itself, which addresses a short value stored inside it.
    at: u64,
}

impl Entry {
    fn value_bytes(&self) -> u64 {
        let size = match self.kind {
            3 | 8 => 2,
            4 | 9 | 11 | 13 => 4,
            5 | 10 | 12 => 8,
            // BYTE, ASCII, SBYTE, UNDEFINED, and unknown types, where a smaller estimate is safer.
            _ => 1,
        };
        u64::from(self.count) * size
    }

    /// Value of an entry with count 1: the number itself or an offset to the data.
    fn scalar(&self, le: bool) -> u64 {
        if self.kind == 3 && self.value_bytes() <= 4 {
            u64::from(u16_at(&self.value, 0, le))
        } else {
            u64::from(u32_at(&self.value, 0, le))
        }
    }

    /// Offset of the entry's data: inside the entry or at the offset it holds.
    fn data_offset(&self, le: bool) -> u64 {
        if self.value_bytes() <= 4 {
            self.at + 8
        } else {
            u64::from(u32_at(&self.value, 0, le))
        }
    }
}

struct Walk<'a> {
    source: &'a mut Source,
    le: bool,
    seen: Vec<u64>,
    candidates: Vec<Candidate>,
    /// Offset and length of MakerNote, parsed after the main walk and only if the standard tags
    /// found nothing.
    maker_note: Option<(u64, u64)>,
    /// `Orientation` tag of the RAW itself: from IFD0 for TIFF-based formats, from the `CMT1` box
    /// for CR3.
    orientation: Option<Orientation>,
}

impl<'a> Walk<'a> {
    fn new(source: &'a mut Source, le: bool) -> Self {
        Self {
            source,
            le,
            seen: Vec::new(),
            candidates: Vec::new(),
            maker_note: None,
            orientation: None,
        }
    }

    fn into_survey(self) -> Survey {
        Survey {
            candidates: self.candidates,
            orientation: self.orientation,
        }
    }

    fn read_ifd(&mut self, offset: u64) -> Option<(Vec<Entry>, u64)> {
        if self.seen.len() >= MAX_IFDS || self.seen.contains(&offset) {
            return None;
        }
        self.seen.push(offset);

        let count = u16_at(&self.source.read_at(offset, 2)?, 0, self.le);
        if count == 0 || count > MAX_IFD_ENTRIES {
            return None;
        }

        let bytes = self
            .source
            .read_upto(offset + 2, u64::from(count) * 12 + 4)?;
        let mut entries = Vec::with_capacity(usize::from(count));
        for index in 0..usize::from(count) {
            let at = index * 12;
            if at + 12 > bytes.len() {
                break;
            }
            entries.push(Entry {
                tag: u16_at(&bytes, at, self.le),
                kind: u16_at(&bytes, at + 2, self.le),
                count: u32_at(&bytes, at + 4, self.le),
                value: [bytes[at + 8], bytes[at + 9], bytes[at + 10], bytes[at + 11]],
                at: offset + 2 + at as u64,
            });
        }

        let tail = usize::from(count) * 12;
        let next = if tail + 4 <= bytes.len() {
            u64::from(u32_at(&bytes, tail, self.le))
        } else {
            0
        };
        Some((entries, next))
    }

    fn push_candidate(&mut self, offset: u64, length: u64) {
        if offset == 0 || length == 0 || length > MAX_PREVIEW_BYTES || offset >= self.source.len {
            return;
        }
        if let Some((width, height)) = jpeg_dimensions(self.source, offset) {
            self.candidates.push(Candidate {
                offset,
                length,
                width,
                height,
            });
        }
    }

    fn pair(&mut self, entries: &[Entry], offset_tag: u16, length_tag: u16) {
        let Some(offset) = entries.iter().find(|e| e.tag == offset_tag) else {
            return;
        };
        let Some(length) = entries.iter().find(|e| e.tag == length_tag) else {
            return;
        };
        let (Some(offset), Some(length)) = (self.first_value(offset), self.first_value(length))
        else {
            return;
        };
        self.push_candidate(offset, length);
    }

    /// First number of an entry. Older Canon and some DNG describe the preview as strips, where
    /// `StripOffsets` is an array and the entry field holds the array's offset.
    fn first_value(&mut self, entry: &Entry) -> Option<u64> {
        if entry.count == 1 {
            return Some(entry.scalar(self.le));
        }
        let bytes = self.source.read_upto(entry.data_offset(self.le), 4)?;
        // `StripOffsets` can be SHORT, and four bytes would join two offsets.
        if entry.kind == 3 {
            (bytes.len() >= 2).then(|| u64::from(u16_at(&bytes, 0, self.le)))
        } else {
            (bytes.len() >= 4).then(|| u64::from(u32_at(&bytes, 0, self.le)))
        }
    }

    fn walk_tiff(&mut self, offset: u64, depth: u8) {
        if depth > MAX_DEPTH || offset == 0 {
            return;
        }
        let Some((entries, next)) = self.read_ifd(offset) else {
            return;
        };
        self.walk_directory(&entries, next, depth);
    }

    fn walk_directory(&mut self, entries: &[Entry], next: u64, depth: u8) {
        // Full-size preview: JpegInterchangeFormat in NEF, ARW, PEF and SRW.
        self.pair(entries, 0x0201, 0x0202);

        // CR2 and DNG describe the JPEG as strips; the compression check excludes sensor strips.
        if entries
            .iter()
            .any(|e| e.tag == 0x0103 && matches!(e.scalar(self.le), 6 | 7 | 34892))
        {
            self.pair(entries, 0x0111, 0x0117);
        }

        // Panasonic keeps the preview in its own tag.
        if let Some(entry) = entries.iter().find(|e| e.tag == 0x002e) {
            let (at, bytes) = (entry.data_offset(self.le), entry.value_bytes());
            self.push_candidate(at, bytes);
        }

        if let Some(entry) = entries.iter().find(|e| e.tag == 0x927c)
            && entry.value_bytes() > 4
        {
            self.maker_note = Some((entry.data_offset(self.le), entry.value_bytes()));
        }

        if let Some(entry) = entries.iter().find(|e| e.tag == 0x014a) {
            if entry.count == 1 {
                self.walk_tiff(entry.scalar(self.le), depth + 1);
            } else if let Some(bytes) = self.source.read_upto(
                entry.data_offset(self.le),
                u64::from(entry.count.min(16)) * 4,
            ) {
                for index in 0..bytes.len() / 4 {
                    self.walk_tiff(u64::from(u32_at(&bytes, index * 4, self.le)), depth + 1);
                }
            }
        }

        if let Some(entry) = entries.iter().find(|e| e.tag == 0x8769) {
            self.walk_tiff(entry.scalar(self.le), depth + 1);
        }

        self.walk_tiff(next, depth);
    }

    /// Vendor directory inside MakerNote, the only place of the Olympus preview. Offsets count from
    /// the MakerNote start; preview tags vary, so each value is checked as an offset to a JPEG.
    fn walk_maker_note(&mut self, base: u64, size: u64) {
        // Enough for the longest signature, `OM SYSTEM\0\0\0II`.
        let Some(header) = self.source.read_upto(base, 20) else {
            return;
        };
        let Some((ifd_offset, le)) = maker_note_directory(&header) else {
            return;
        };
        if ifd_offset >= size {
            return;
        }

        // MakerNote byte order can differ from the file's.
        let outer = std::mem::replace(&mut self.le, le);
        self.walk_maker_note_directory(base, base + ifd_offset, 0);
        self.le = outer;
    }

    /// Directory inside MakerNote. The preview length is in the tag after the offset tag (Olympus
    /// 0x0101/0x0102); without a pair the entry's own size is the length.
    fn walk_maker_note_directory(&mut self, base: u64, offset: u64, depth: u8) {
        if depth > MAX_DEPTH {
            return;
        }
        let Some((entries, _)) = self.read_ifd(offset) else {
            return;
        };
        for entry in &entries {
            let value = entry.scalar(self.le);
            let length = entries
                .iter()
                .find(|other| other.tag == entry.tag.wrapping_add(1) && other.count == 1)
                .map(|other| other.scalar(self.le))
                .unwrap_or_else(|| entry.value_bytes());
            // Early cameras address the file rather than MakerNote in some tags, so both are tried.
            self.push_candidate(base + value, length);
            self.push_candidate(value, length);

            // Type 13 is a vendor subdirectory; cameras after 2005 keep the preview there.
            if entry.kind == 13 {
                self.walk_maker_note_directory(base, base + value, depth + 1);
            }
        }
    }
}

/// BMFF boxes parsed per pass. A real CR3 fits in about a hundred; the cap stops loops on a file
/// with corrupt lengths.
const MAX_BOXES: usize = 512;

impl Walk<'_> {
    /// Walks ISO BMFF boxes (CR3). The full-size preview is a separate track addressed by the
    /// track tables; smaller ones are in the `PRVW` and `THMB` boxes.
    fn walk_boxes(&mut self, start: u64, end: u64, depth: u8) {
        if depth > MAX_DEPTH {
            return;
        }
        let mut at = start;
        while let Some(child) = self.next_box(at, end) {
            match &child.kind {
                // `uuid` has a sixteen-byte identifier before its nested boxes.
                b"moov" | b"trak" | b"mdia" | b"minf" => {
                    self.walk_boxes(child.body, child.end, depth + 1)
                }
                b"uuid" => self.walk_boxes(child.body.saturating_add(16), child.end, depth + 1),
                b"stbl" => self.walk_sample_table(child.body, child.end),
                b"PRVW" | b"THMB" => self.push_boxed_jpeg(child.body, child.end),
                b"CMT1" => self.orientation = self.embedded_tiff_orientation(child.body, child.end),
                _ => {}
            }

            at = child.end;
        }
    }

    /// Next box of the parent, counted against the parse-wide [`MAX_BOXES`] budget. `None` if the
    /// budget is spent or the parent is exhausted (see [`Self::read_box_header`]).
    fn next_box(&mut self, at: u64, parent_end: u64) -> Option<BoxHeader> {
        if self.seen.len() >= MAX_BOXES {
            return None;
        }
        let child = self.read_box_header(at, parent_end)?;
        self.seen.push(at);
        Some(child)
    }

    /// Header of the box at `at` inside a parent ending at `parent_end`; `None` if it does not
    /// fit. Length `1` means an eight-byte length follows, `0` a box running to the parent's end.
    fn read_box_header(&mut self, at: u64, parent_end: u64) -> Option<BoxHeader> {
        if at.checked_add(8)? > parent_end {
            return None;
        }
        let header = self.source.read_at(at, 8)?;
        let kind = [header[4], header[5], header[6], header[7]];
        let (size, header_len) =
            match u32::from_be_bytes([header[0], header[1], header[2], header[3]]) {
                1 => (self.read_be64(at + 8)?, 16),
                0 => (parent_end - at, 8),
                size => (u64::from(size), 8),
            };
        if size < header_len {
            return None;
        }
        let end = at.checked_add(size).filter(|&end| end <= parent_end)?;
        Some(BoxHeader {
            kind,
            body: at + header_len,
            end,
        })
    }

    /// Track tables: `stco`/`co64` give the offset, `stsz` the size. The track type is not
    /// parsed; the offset is checked for a JPEG start. A corrupt box keeps tables already read.
    fn walk_sample_table(&mut self, start: u64, end: u64) {
        let mut offset = None;
        let mut length = None;
        let mut at = start;

        while let Some(child) = self.next_box(at, end) {
            match &child.kind {
                // Version with flags, entry count, then offsets.
                b"stco" => offset = self.read_be32_in(&child, 8).map(u64::from),
                b"co64" => offset = self.read_be64_in(&child, 8),
                // A nonzero common size in `stsz` means there is no per-sample table.
                b"stsz" => {
                    length = match self.read_be32_in(&child, 4) {
                        Some(0) => self.read_be32_in(&child, 12).map(u64::from),
                        common => common.map(u64::from),
                    }
                }
                _ => {}
            }
            at = child.end;
        }

        if let Some(offset) = offset {
            self.push_candidate(offset, length.unwrap_or(MAX_PREVIEW_BYTES));
        }
    }

    /// `PRVW` and `THMB` data follow a short header with dimensions whose length differs by camera
    /// generation, so the frame start is found by scanning the first bytes of the box.
    fn push_boxed_jpeg(&mut self, body: u64, end: u64) {
        for offset in body..(body + 32).min(end) {
            if jpeg_dimensions(self.source, offset).is_some() {
                self.push_candidate(offset, end - offset);
                return;
            }
        }
    }

    /// `Orientation` tag from the IFD0 of an embedded TIFF, which is how CR3 stores IFD0 tags in
    /// the `CMT1` box: a TIFF header with its own byte order, offsets counted from the box start.
    fn embedded_tiff_orientation(&mut self, start: u64, end: u64) -> Option<Orientation> {
        let header = self.source.read_at(start, 8)?;
        let le = match &header[..4] {
            [0x49, 0x49, 42, 0] => true,
            [0x4d, 0x4d, 0, 42] => false,
            _ => return None,
        };
        let ifd = start + u64::from(u32_at(&header, 4, le));
        if ifd >= end {
            return None;
        }
        let count = u16_at(&self.source.read_at(ifd, 2)?, 0, le).min(MAX_IFD_ENTRIES);
        let bytes = self.source.read_upto(ifd + 2, u64::from(count) * 12)?;
        let entries: Vec<Entry> = bytes
            .as_chunks::<12>()
            .0
            .iter()
            .map(|record| Entry {
                tag: u16_at(record, 0, le),
                kind: u16_at(record, 2, le),
                count: u32_at(record, 4, le),
                value: [record[8], record[9], record[10], record[11]],
                at: 0,
            })
            .collect();
        orientation_entry(&entries, le)
    }

    fn read_be32(&mut self, at: u64) -> Option<u32> {
        let bytes = self.source.read_at(at, 4)?;
        Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn read_be64(&mut self, at: u64) -> Option<u64> {
        let bytes = self.source.read_at(at, 8)?;
        Some(u64::from_be_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    /// Reads a box content field only if it lies wholly inside the box; a short `stco` would
    /// otherwise read into the neighboring box.
    fn read_be32_in(&mut self, owner: &BoxHeader, offset: u64) -> Option<u32> {
        let at = owner.field(offset, 4)?;
        self.read_be32(at)
    }

    fn read_be64_in(&mut self, owner: &BoxHeader, offset: u64) -> Option<u64> {
        let at = owner.field(offset, 8)?;
        self.read_be64(at)
    }
}

struct BoxHeader {
    kind: [u8; 4],
    body: u64,
    end: u64,
}

impl BoxHeader {
    /// Absolute offset of a `width`-byte field at `offset` from the content start, if the field
    /// stays inside the box.
    fn field(&self, offset: u64, width: u64) -> Option<u64> {
        let at = self.body.checked_add(offset)?;
        (at.checked_add(width)? <= self.end).then_some(at)
    }
}

/// Where the directory starts inside MakerNote and its byte order. The `II`/`MM` mark follows the
/// vendor signature and two version bytes; the earliest Olympus has no mark.
fn maker_note_directory(header: &[u8]) -> Option<(u64, bool)> {
    for at in 0..header.len().saturating_sub(4) {
        match &header[at..at + 2] {
            b"II" => return Some((at as u64 + 4, true)),
            b"MM" => return Some((at as u64 + 4, false)),
            _ => {}
        }
    }
    header.starts_with(b"OLYMP\0").then_some((8, true))
}

/// Frame dimensions from a JPEG header, which also confirms a JPEG lies at the offset; an `SOI`
/// marker alone is not enough since it also occurs in compressed sensor data.
fn jpeg_dimensions(source: &mut Source, offset: u64) -> Option<(u32, u32)> {
    let window = source.read_upto(offset, JPEG_HEADER_WINDOW)?;
    if window.len() < 4 || window[0] != 0xff || window[1] != 0xd8 || window[2] != 0xff {
        return None;
    }

    let mut at = 2usize;
    // Marker, length, precision and two sides: nine bytes are enough.
    while at + 9 <= window.len() {
        if window[at] != 0xff {
            return None;
        }
        let marker = window[at + 1];
        if marker == 0x01 || (0xd0..=0xd9).contains(&marker) {
            at += 2;
            continue;
        }
        let length = usize::from(u16::from_be_bytes([window[at + 2], window[at + 3]]));
        if length < 2 {
            return None;
        }
        // Only SOF0-SOF2: the CR2 and DNG sensor is lossless JPEG (SOF3) under the same
        // compression tag, larger than the preview and unreadable by the decoder.
        if matches!(marker, 0xc0..=0xc2) {
            let height = u16::from_be_bytes([window[at + 5], window[at + 6]]);
            let width = u16::from_be_bytes([window[at + 7], window[at + 8]]);
            if width == 0 || height == 0 {
                return None;
            }
            return Some((u32::from(width), u32::from(height)));
        }
        at += 2 + length;
    }
    None
}

fn orientation_entry(entries: &[Entry], le: bool) -> Option<Orientation> {
    let entry = entries.iter().find(|entry| entry.tag == 0x0112)?;
    Orientation::from_exif(u8::try_from(entry.scalar(le)).ok()?)
}

/// `Orientation` tag from the preview's own EXIF segment; RAF has no other place for it, since
/// Fujifilm stores shot metadata only in this JPEG.
fn jpeg_orientation(window: &[u8]) -> Option<Orientation> {
    if window.get(..2)? != [0xff, 0xd8] {
        return None;
    }
    let mut at = 2usize;
    while let Some(&[0xff, marker, high, low]) = window.get(at..at + 4) {
        if marker == 0x01 || (0xd0..=0xd9).contains(&marker) {
            at += 2;
            continue;
        }
        if marker == 0xda {
            return None;
        }
        let length = usize::from(u16::from_be_bytes([high, low]));
        if length < 2 {
            return None;
        }
        let payload = window.get(at + 4..(at + 2 + length).min(window.len()))?;
        if marker == 0xe1
            && let Some(chunk) = payload.strip_prefix(b"Exif\0\0")
        {
            return Orientation::from_exif_chunk(chunk);
        }
        at += 2 + length;
    }
    None
}

/// What parsing found in a file: embedded JPEGs and the container's `Orientation` tag.
#[derive(Default)]
struct Survey {
    candidates: Vec<Candidate>,
    orientation: Option<Orientation>,
}

/// All embedded JPEGs found in the file and the container's rotation.
fn collect(path: &str) -> Survey {
    let Some(mut source) = Source::open(path) else {
        return Survey::default();
    };

    // RAF: the preview offset and length are two numbers in the file header.
    if let Some(header) = source.read_upto(0, 92)
        && header.len() == 92
        && header.starts_with(b"FUJIFILMCCD-RAW")
    {
        let offset = u64::from(u32::from_be_bytes([
            header[84], header[85], header[86], header[87],
        ]));
        let length = u64::from(u32::from_be_bytes([
            header[88], header[89], header[90], header[91],
        ]));
        let mut walk = Walk::new(&mut source, false);
        walk.push_candidate(offset, length);
        return walk.into_survey();
    }

    let Some(magic) = source.read_upto(0, 8) else {
        return Survey::default();
    };
    if magic.len() < 8 {
        return Survey::default();
    }

    // CR3 is an ISO BMFF container.
    if &magic[4..8] == b"ftyp" {
        let end = source.len;
        let mut walk = Walk::new(&mut source, false);
        walk.walk_boxes(0, end, 0);
        return walk.into_survey();
    }

    let le = match &magic[..2] {
        b"II" => true,
        b"MM" => false,
        _ => return Survey::default(),
    };

    let first_ifd = u64::from(u32_at(&magic, 4, le));
    let mut walk = Walk::new(&mut source, le);
    if first_ifd != 0
        && let Some((entries, next)) = walk.read_ifd(first_ifd)
    {
        walk.orientation = orientation_entry(&entries, le);
        walk.walk_directory(&entries, next, 0);
    }

    // MakerNote is parsed only if the standard tags gave no usable preview.
    if let Some((base, size)) = walk.maker_note
        && walk
            .candidates
            .iter()
            .all(|c| c.width.max(c.height) < USABLE_PREVIEW_SIDE)
    {
        walk.walk_maker_note(base, size);
    }

    walk.into_survey()
}

fn largest(candidates: Vec<Candidate>) -> Option<Candidate> {
    candidates
        .into_iter()
        .filter(|c| c.width.max(c.height) >= MIN_PREVIEW_SIDE)
        .max_by_key(|c| u64::from(c.width) * u64::from(c.height))
}

/// The container tag, else the tag from the EXIF of the `candidate` preview, never both: the
/// preview is unrotated and both tags describe the same rotation.
fn shown_orientation(
    survey_orientation: Option<Orientation>,
    path: &str,
    candidate: Option<&Candidate>,
) -> Orientation {
    survey_orientation
        .or_else(|| {
            let candidate = candidate?;
            let window = Source::open(path)?.read_upto(candidate.offset, JPEG_HEADER_WINDOW)?;
            jpeg_orientation(&window)
        })
        .unwrap_or(Orientation::NoTransforms)
}

/// Rotation a RAW frame is shown with, for the preview and the developed sensor alike: the RAW's
/// own `Orientation` tag (IFD0, the CR3 `CMT1` box, or the RAF preview's EXIF).
pub fn orientation(path: &str) -> Orientation {
    let survey = collect(path);
    let orientation = survey.orientation;
    shown_orientation(orientation, path, largest(survey.candidates).as_ref())
}

/// Dimensions of the largest embedded preview, already rotated as shown. Pixels are not read.
pub fn preview_dimensions(path: &str) -> Option<(u32, u32)> {
    preview_geometry(path).map(|(dimensions, _)| dimensions)
}

/// [`preview_dimensions`] and the rotation they already include.
pub fn preview_geometry(path: &str) -> Option<((u32, u32), Orientation)> {
    let survey = collect(path);
    let candidate = largest(survey.candidates)?;
    let orientation = shown_orientation(survey.orientation, path, Some(&candidate));
    let dimensions =
        crate::frame_geometry::oriented_dimensions(orientation, candidate.width, candidate.height);
    Some((dimensions, orientation))
}

/// Largest embedded preview with its bytes. The length is clamped to the end of the file, since
/// some cameras declare the last candidate's length with slack and bytes after `EOI` are harmless.
pub fn largest_preview(path: &str) -> Option<EmbeddedPreview> {
    let survey = collect(path);
    let candidate = largest(survey.candidates)?;
    let mut source = Source::open(path)?;
    let bytes = source.read_upto(candidate.offset, candidate.length.min(MAX_PREVIEW_BYTES))?;
    let orientation = survey
        .orientation
        .or_else(|| jpeg_orientation(&bytes))
        .unwrap_or(Orientation::NoTransforms);
    Some(EmbeddedPreview {
        bytes,
        width: candidate.width,
        height: candidate.height,
        orientation,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// File byte order: `II` for Canon and Panasonic, `MM` for Nikon and Sony.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Order {
        Little,
        Big,
    }

    impl Order {
        fn magic(self) -> &'static [u8; 2] {
            match self {
                Order::Little => b"II",
                Order::Big => b"MM",
            }
        }

        fn le(self) -> bool {
            self == Order::Little
        }

        fn u16(self, value: u16) -> [u8; 2] {
            match self {
                Order::Little => value.to_le_bytes(),
                Order::Big => value.to_be_bytes(),
            }
        }

        fn u32(self, value: u32) -> [u8; 4] {
            match self {
                Order::Little => value.to_le_bytes(),
                Order::Big => value.to_be_bytes(),
            }
        }
    }

    /// TIFF entry types found in preview tags.
    const SHORT: u16 = 3;
    const LONG: u16 = 4;
    const UNDEFINED: u16 = 7;
    const NESTED_IFD: u16 = 13;

    /// Tags cameras use to describe previews and nested directories.
    const JPEG_OFFSET: u16 = 0x0201;
    const JPEG_LENGTH: u16 = 0x0202;
    const COMPRESSION: u16 = 0x0103;
    const STRIP_OFFSETS: u16 = 0x0111;
    const STRIP_LENGTHS: u16 = 0x0117;
    const PANASONIC_PREVIEW: u16 = 0x002e;
    const MAKER_NOTE: u16 = 0x927c;
    const SUB_IFDS: u16 = 0x014a;
    const EXIF_IFD: u16 = 0x8769;
    /// A tag the parser ignores, used to pad directories where only their count matters.
    const FILLER: u16 = 0x00fe;

    /// Content of an entry's four-byte value field.
    enum Payload {
        /// Short number in the first two bytes, the rest zero.
        Short(u16),
        /// Two shorts in a row; a two-element array fits in the entry itself.
        Shorts(u16, u16),
        Long(u32),
    }

    /// TIFF directory entry: tag, type, count and value field.
    struct Field {
        tag: u16,
        kind: u16,
        count: u32,
        payload: Payload,
    }

    impl Field {
        fn short(tag: u16, value: u16) -> Self {
            Self {
                tag,
                kind: SHORT,
                count: 1,
                payload: Payload::Short(value),
            }
        }

        fn shorts(tag: u16, first: u16, second: u16) -> Self {
            Self {
                tag,
                kind: SHORT,
                count: 2,
                payload: Payload::Shorts(first, second),
            }
        }

        fn long(tag: u16, value: u32) -> Self {
            Self {
                tag,
                kind: LONG,
                count: 1,
                payload: Payload::Long(value),
            }
        }

        /// Entry whose field holds an offset to data, for counts that no longer fit in the entry.
        fn pointing(tag: u16, kind: u16, count: u32, at: u32) -> Self {
            Self {
                tag,
                kind,
                count,
                payload: Payload::Long(at),
            }
        }
    }

    fn field_bytes(order: Order, field: &Field) -> Vec<u8> {
        let mut out = Vec::with_capacity(12);
        out.extend_from_slice(&order.u16(field.tag));
        out.extend_from_slice(&order.u16(field.kind));
        out.extend_from_slice(&order.u32(field.count));
        match field.payload {
            Payload::Short(value) => {
                out.extend_from_slice(&order.u16(value));
                out.extend_from_slice(&[0, 0]);
            }
            Payload::Shorts(first, second) => {
                out.extend_from_slice(&order.u16(first));
                out.extend_from_slice(&order.u16(second));
            }
            Payload::Long(value) => out.extend_from_slice(&order.u32(value)),
        }
        out
    }

    /// Directory: entry count, the entries and the address of the next directory.
    fn directory(order: Order, fields: &[Field], next: u32) -> Vec<u8> {
        let mut out = order.u16(fields.len() as u16).to_vec();
        for field in fields {
            out.extend_from_slice(&field_bytes(order, field));
        }
        out.extend_from_slice(&order.u32(next));
        out
    }

    fn directory_len(fields: usize) -> u32 {
        2 + fields as u32 * 12 + 4
    }

    /// TIFF header: byte order mark, the number 42 and the first directory address.
    fn tiff_header(order: Order, first: u32) -> Vec<u8> {
        let mut out = order.magic().to_vec();
        out.extend_from_slice(&order.u16(42));
        out.extend_from_slice(&order.u32(first));
        out
    }

    /// Addresses of directories laid out back to back after the header, and the address of the
    /// first byte after them; links inside entries must be known before the file is assembled.
    fn layout(directories: &[usize]) -> (Vec<u32>, u32) {
        let mut offsets = Vec::with_capacity(directories.len());
        let mut at = 8;
        for fields in directories {
            offsets.push(at);
            at += directory_len(*fields);
        }
        (offsets, at)
    }

    /// Minimal JPEG: start marker, frame with dimensions and end marker, no pixel data.
    fn jpeg(width: u16, height: u16) -> Vec<u8> {
        let mut out = vec![0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08];
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&[0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
        out.extend_from_slice(&[0xff, 0xd9]);
        out
    }

    /// The same frame after `APP1` segments, as EXIF and ICC precede the frame header in a real
    /// file.
    fn jpeg_after_segments(width: u16, height: u16, segments: &[usize]) -> Vec<u8> {
        let mut out = vec![0xff, 0xd8];
        for payload in segments {
            out.extend_from_slice(&[0xff, 0xe1]);
            out.extend_from_slice(&((payload + 2) as u16).to_be_bytes());
            out.extend(std::iter::repeat_n(0u8, *payload));
        }
        out.extend_from_slice(&jpeg(width, height)[2..]);
        out
    }

    /// Offset of the value field of the `JpegInterchangeFormat` tag in the first directory.
    const FIRST_OFFSET_FIELD: usize = 8 + 2 + 8;

    /// Offset of the next-directory link in the first directory.
    const FIRST_NEXT_FIELD: usize = 8 + 2 + 2 * 12;

    /// TIFF with each frame described by a `JpegInterchangeFormat` tag pair in its own chained
    /// directory, as NEF, ARW, PEF and SRW do.
    fn tiff_with_frames(frames: &[Vec<u8>]) -> Vec<u8> {
        let (ifds, data) = layout(&vec![2; frames.len()]);
        let mut out = tiff_header(Order::Little, ifds[0]);
        let mut payload = Vec::new();
        for (index, frame) in frames.iter().enumerate() {
            let next = ifds.get(index + 1).copied().unwrap_or(0);
            out.extend_from_slice(&directory(
                Order::Little,
                &[
                    Field::long(JPEG_OFFSET, data + payload.len() as u32),
                    Field::long(JPEG_LENGTH, frame.len() as u32),
                ],
                next,
            ));
            payload.extend_from_slice(frame);
        }
        out.extend_from_slice(&payload);
        out
    }

    fn tiff_with_preview(previews: &[(u16, u16)]) -> Vec<u8> {
        let frames: Vec<Vec<u8>> = previews
            .iter()
            .map(|(width, height)| jpeg(*width, *height))
            .collect();
        tiff_with_frames(&frames)
    }

    fn write_temp(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join("rinva_raw_preview_test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(name);
        let mut file = std::fs::File::create(&path).expect("create the temporary file");
        file.write_all(bytes).expect("write the temporary file");
        path
    }

    /// Dimensions of the largest preview in an in-place built file.
    fn preview_of(name: &str, bytes: &[u8]) -> Option<(u32, u32)> {
        let path = write_temp(name, bytes);
        let found = preview_dimensions(path.to_str().expect("path"));
        let _ = std::fs::remove_file(&path);
        found
    }

    /// Bytes of the largest preview with its dimensions.
    fn extracted(name: &str, bytes: &[u8]) -> Option<EmbeddedPreview> {
        let path = write_temp(name, bytes);
        let found = largest_preview(path.to_str().expect("path"));
        let _ = std::fs::remove_file(&path);
        found
    }

    /// Dimensions of a frame at the very start of a file; `jpeg_dimensions` reads from disk.
    fn dimensions_of(name: &str, bytes: &[u8]) -> Option<(u32, u32)> {
        let path = write_temp(name, bytes);
        let mut source = Source::open(path.to_str().expect("path")).expect("file is open");
        let found = jpeg_dimensions(&mut source, 0);
        drop(source);
        let _ = std::fs::remove_file(&path);
        found
    }

    /// In-memory directory entry for checks that need no file.
    fn entry(kind: u16, count: u32, value: [u8; 4], at: u64) -> Entry {
        Entry {
            tag: 0,
            kind,
            count,
            value,
            at,
        }
    }

    /// Walk over a ready file for checks that need a single step of it.
    fn walk_over(source: &mut Source) -> Walk<'_> {
        Walk::new(source, true)
    }

    #[test]
    fn the_size_of_a_record_follows_the_tiff_type_table() {
        for (kind, size) in [
            (1, 1),  // BYTE
            (2, 1),  // ASCII
            (3, 2),  // SHORT
            (4, 4),  // LONG
            (5, 8),  // RATIONAL
            (6, 1),  // SBYTE
            (7, 1),  // UNDEFINED
            (8, 2),  // SSHORT
            (9, 4),  // SLONG
            (10, 8), // SRATIONAL
            (11, 4), // FLOAT
            (12, 8), // DOUBLE
            (13, 4), // IFD
            (99, 1), // a type absent from the specification
        ] {
            assert_eq!(
                entry(kind, 3, [0; 4], 0).value_bytes(),
                size * 3,
                "type {kind}"
            );
        }
    }

    #[test]
    fn a_scalar_is_read_by_the_width_of_its_type() {
        for order in [Order::Little, Order::Big] {
            let mut short = [0u8; 4];
            short[..2].copy_from_slice(&order.u16(6));

            assert_eq!(entry(SHORT, 1, short, 0).scalar(order.le()), 6);
            assert_eq!(
                entry(LONG, 1, order.u32(70000), 0).scalar(order.le()),
                70000
            );
        }
    }

    #[test]
    fn data_lives_inside_the_record_only_while_it_fits() {
        for order in [Order::Little, Order::Big] {
            let inside = entry(SHORT, 2, [1, 2, 3, 4], 1000);
            assert_eq!(inside.data_offset(order.le()), 1008);

            let outside = entry(LONG, 2, order.u32(4096), 1000);
            assert_eq!(outside.data_offset(order.le()), 4096);
        }
    }

    /// A 4000×100 panorama is smaller than a 1000×1000 square.
    #[test]
    fn the_largest_candidate_is_the_one_with_the_biggest_area() {
        let candidates = vec![
            Candidate {
                offset: 1,
                length: 1,
                width: 4000,
                height: 100,
            },
            Candidate {
                offset: 2,
                length: 1,
                width: 1000,
                height: 1000,
            },
            Candidate {
                offset: 3,
                length: 1,
                width: 120,
                height: 90,
            },
        ];

        let best = largest(candidates).expect("the largest is found");

        assert_eq!((best.width, best.height), (1000, 1000));
    }

    #[test]
    fn a_candidate_is_measured_before_it_is_read() {
        let frame = jpeg(2000, 1500);
        let mut bytes = frame.clone();
        bytes.extend_from_slice(&frame);
        let path = write_temp("candidate.bin", &bytes);
        let second = frame.len() as u64;
        let end = bytes.len() as u64;
        let mut source = Source::open(path.to_str().expect("path")).expect("file is open");

        // A literal rather than the constant, so a drifted limit is detected.
        let limit = 64 * 1024 * 1024;

        for (offset, length, accepted) in [
            (second, second, true),
            (second, limit, true),
            (second, limit + 1, false),
            (second, 0, false),
            // A zero offset means no entry, even when the file starts with a frame.
            (0, second, false),
            (end, second, false),
        ] {
            let mut walk = walk_over(&mut source);
            walk.push_candidate(offset, length);

            assert_eq!(
                walk.candidates.len(),
                usize::from(accepted),
                "offset {offset}, length {length}"
            );
        }

        drop(source);
        let _ = std::fs::remove_file(&path);
    }

    /// The segments match the real EXIF and ICC size, tens of kilobytes.
    #[test]
    fn the_frame_header_is_found_past_application_segments() {
        let frame = jpeg_after_segments(3000, 2000, &[4096, 32768]);

        assert_eq!(dimensions_of("segments.jpg", &frame), Some((3000, 2000)));
    }

    #[test]
    fn an_empty_segment_does_not_stop_the_search() {
        assert_eq!(
            dimensions_of("empty_segment.jpg", &jpeg_after_segments(1600, 1200, &[0])),
            Some((1600, 1200))
        );
    }

    #[test]
    fn markers_without_a_payload_are_stepped_over() {
        let mut bytes = vec![0xff, 0xd8, 0xff, 0x01, 0xff, 0xd0];
        bytes.extend_from_slice(&jpeg(2048, 1536)[2..]);

        assert_eq!(dimensions_of("padding.jpg", &bytes), Some((2048, 1536)));
    }

    #[test]
    fn a_frame_header_ending_at_the_last_byte_is_still_read() {
        let truncated = &jpeg(1800, 1200)[..11];

        assert_eq!(
            dimensions_of("truncated_frame.jpg", truncated),
            Some((1800, 1200))
        );
    }

    #[test]
    fn a_broken_start_marker_is_refused() {
        let frame = jpeg(2000, 1500);
        for broken in [0usize, 1, 2] {
            let mut bytes = frame.clone();
            bytes[broken] = 0x00;

            assert_eq!(
                dimensions_of(&format!("broken_{broken}.jpg"), &bytes),
                None,
                "corrupted byte {broken}"
            );
        }
    }

    #[test]
    fn a_frame_cut_to_its_first_bytes_is_refused() {
        assert_eq!(dimensions_of("two_bytes.jpg", &[0xff, 0xd8]), None);
    }

    #[test]
    fn a_segment_with_an_impossible_length_is_refused() {
        let mut bytes = vec![0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01];
        bytes.extend_from_slice(&jpeg(2000, 1500)[2..]);

        assert_eq!(dimensions_of("short_segment.jpg", &bytes), None);
    }

    #[test]
    fn a_frame_without_a_side_is_refused() {
        for (name, width, height) in [("width", 0, 1200), ("height", 1600, 0)] {
            assert_eq!(
                dimensions_of(&format!("zero_{name}.jpg"), &jpeg(width, height)),
                None,
                "side {name} is zero"
            );
        }
    }

    #[test]
    fn picks_the_largest_of_several_previews() {
        let preview = extracted(
            "several.nef",
            &tiff_with_preview(&[(160, 120), (6000, 4000), (1024, 768)]),
        )
        .expect("preview is found");

        assert_eq!((preview.width, preview.height), (6000, 4000));
        assert_eq!(&preview.bytes[..2], &[0xff, 0xd8]);
    }

    #[test]
    fn dimensions_match_the_extracted_preview() {
        let bytes = tiff_with_preview(&[(3000, 2000)]);

        let dimensions = preview_of("dimensions.arw", &bytes).expect("dimensions are found");
        let preview = extracted("dimensions_bytes.arw", &bytes).expect("preview is found");

        assert_eq!(dimensions, (preview.width, preview.height));
    }

    #[test]
    fn the_extracted_bytes_cover_the_whole_frame() {
        let frame = jpeg_after_segments(2400, 1600, &[300]);

        let preview = extracted("whole.nef", &tiff_with_frames(std::slice::from_ref(&frame)))
            .expect("preview is found");

        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn thumbnail_sized_entries_are_not_previews() {
        assert!(preview_of("thumb_only.pef", &tiff_with_preview(&[(120, 90)])).is_none());
    }

    #[test]
    fn offsets_outside_the_file_are_refused() {
        let mut bytes = tiff_with_preview(&[(4000, 3000)]);
        bytes[FIRST_OFFSET_FIELD..FIRST_OFFSET_FIELD + 4].copy_from_slice(&u32::MAX.to_le_bytes());

        assert!(preview_of("bad_offset.srw", &bytes).is_none());
    }

    #[test]
    fn self_referencing_directory_terminates() {
        let mut bytes = tiff_with_preview(&[(2000, 1500)]);
        bytes[FIRST_NEXT_FIELD..FIRST_NEXT_FIELD + 4].copy_from_slice(&8u32.to_le_bytes());

        assert_eq!(preview_of("cycle.nef", &bytes), Some((2000, 1500)));
    }

    #[test]
    fn fujifilm_container_header_is_understood() {
        let frame = jpeg(4416, 2944);
        let mut bytes = vec![0u8; 92];
        bytes[..15].copy_from_slice(b"FUJIFILMCCD-RAW");
        bytes[84..88].copy_from_slice(&92u32.to_be_bytes());
        bytes[88..92].copy_from_slice(&(frame.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&frame);

        assert_eq!(preview_of("container.raf", &bytes), Some((4416, 2944)));
    }

    /// The CR2 and DNG sensor is lossless JPEG described by the same tags as the preview.
    #[test]
    fn lossless_frames_are_not_mistaken_for_previews() {
        fn lossless_jpeg(width: u16, height: u16) -> Vec<u8> {
            let mut out = vec![0xff, 0xd8, 0xff, 0xc3, 0x00, 0x0e, 0x08];
            out.extend_from_slice(&height.to_be_bytes());
            out.extend_from_slice(&width.to_be_bytes());
            out.extend_from_slice(&[0x02, 0x00, 0x11, 0x00, 0x01, 0x11, 0x00]);
            out.extend_from_slice(&[0xff, 0xd9]);
            out
        }

        // A directory with the preview, then one holding the sensor under the same tags, more
        // than twice as large.
        let bytes = tiff_with_frames(&[jpeg(2048, 1536), lossless_jpeg(5000, 4000)]);

        assert_eq!(preview_of("sensor.cr2", &bytes), Some((2048, 1536)));
    }

    #[test]
    fn files_without_tiff_magic_yield_nothing() {
        assert!(preview_of("not_raw.cr2", b"not a tiff at all, just some bytes").is_none());
    }

    #[test]
    fn files_shorter_than_the_tiff_header_yield_nothing() {
        assert!(preview_of("stub.nef", b"II*\0").is_none());
    }

    #[test]
    fn a_preview_described_by_strips_is_found() {
        let frame = jpeg(3000, 2000);
        let (ifds, data) = layout(&[3]);
        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::short(COMPRESSION, 6),
                Field::long(STRIP_OFFSETS, data),
                Field::long(STRIP_LENGTHS, frame.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&frame);

        assert_eq!(preview_of("strips.cr2", &bytes), Some((3000, 2000)));
    }

    /// The strips are contiguous, so the frame starts at the first one.
    #[test]
    fn strip_offsets_stored_in_an_array_are_followed() {
        let frame = jpeg(2048, 1536);
        let (ifds, arrays) = layout(&[3]);
        // The directory is followed by two arrays of two four-byte numbers, then the frame.
        let data = arrays + 16;
        let half = frame.len() as u32 / 2;
        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::short(COMPRESSION, 6),
                Field::pointing(STRIP_OFFSETS, LONG, 2, arrays),
                Field::pointing(STRIP_LENGTHS, LONG, 2, arrays + 8),
            ],
            0,
        ));
        for value in [data, data + half, half, frame.len() as u32 - half] {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&frame);

        assert_eq!(preview_of("strip_array.cr2", &bytes), Some((2048, 1536)));
    }

    /// Two short offsets fit in the entry itself, three do not.
    #[test]
    fn short_strip_offsets_are_read_by_their_own_width() {
        let frame = jpeg(1600, 1200);
        let third = frame.len() as u16 / 3;

        let (ifds, inside_data) = layout(&[3]);
        let mut inside = tiff_header(Order::Little, ifds[0]);
        inside.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::short(COMPRESSION, 6),
                Field::shorts(
                    STRIP_OFFSETS,
                    inside_data as u16,
                    inside_data as u16 + third,
                ),
                Field::shorts(STRIP_LENGTHS, third, frame.len() as u16 - third),
            ],
            0,
        ));
        inside.extend_from_slice(&frame);

        let (ifds, arrays) = layout(&[3]);
        let outside_data = arrays + 12;
        let mut outside = tiff_header(Order::Little, ifds[0]);
        outside.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::short(COMPRESSION, 6),
                Field::pointing(STRIP_OFFSETS, SHORT, 3, arrays),
                Field::pointing(STRIP_LENGTHS, SHORT, 3, arrays + 6),
            ],
            0,
        ));
        for value in [
            outside_data as u16,
            outside_data as u16 + third,
            outside_data as u16 + 2 * third,
            third,
            third,
            frame.len() as u16 - 2 * third,
        ] {
            outside.extend_from_slice(&value.to_le_bytes());
        }
        outside.extend_from_slice(&frame);

        assert_eq!(
            preview_of("short_strips_inside.cr2", &inside),
            Some((1600, 1200)),
            "two strips fit inside the entry itself"
        );
        assert_eq!(
            preview_of("short_strips_outside.cr2", &outside),
            Some((1600, 1200)),
            "three strips are stored as an array after the directory"
        );
    }

    #[test]
    fn strips_are_taken_only_when_compression_says_jpeg() {
        let frame = jpeg(3000, 2000);
        let (ifds, data) = layout(&[3]);
        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::short(COMPRESSION, 1),
                Field::long(STRIP_OFFSETS, data),
                Field::long(STRIP_LENGTHS, frame.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&frame);

        assert!(preview_of("uncompressed_strips.dng", &bytes).is_none());
    }

    #[test]
    fn big_endian_files_are_read_in_their_own_order() {
        let frame = jpeg(4000, 3000);
        let (ifds, data) = layout(&[1, 3]);
        let mut bytes = tiff_header(Order::Big, ifds[0]);
        bytes.extend_from_slice(&directory(Order::Big, &[Field::long(EXIF_IFD, ifds[1])], 0));
        bytes.extend_from_slice(&directory(
            Order::Big,
            &[
                Field::short(COMPRESSION, 6),
                Field::short(STRIP_OFFSETS, data as u16),
                Field::long(STRIP_LENGTHS, frame.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&frame);

        assert_eq!(preview_of("big_endian.nef", &bytes), Some((4000, 3000)));
    }

    #[test]
    fn the_panasonic_preview_tag_is_understood() {
        let frame = jpeg(1920, 1440);
        let (ifds, data) = layout(&[1]);
        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[Field::pointing(
                PANASONIC_PREVIEW,
                UNDEFINED,
                frame.len() as u32,
                data,
            )],
            0,
        ));
        bytes.extend_from_slice(&frame);

        let preview = extracted("panasonic.rw2", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (1920, 1440));
        assert_eq!(preview.bytes, frame);
    }

    /// Chain of directories where only the last describes the preview.
    fn chained_directories(count: usize, frame: &[u8]) -> Vec<u8> {
        let mut fields = vec![1; count - 1];
        fields.push(2);
        let (ifds, data) = layout(&fields);

        let mut bytes = tiff_header(Order::Little, ifds[0]);
        for index in 0..count - 1 {
            bytes.extend_from_slice(&directory(
                Order::Little,
                &[Field::short(FILLER, 0)],
                ifds[index + 1],
            ));
        }
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::long(JPEG_OFFSET, data),
                Field::long(JPEG_LENGTH, frame.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(frame);
        bytes
    }

    #[test]
    fn the_directory_chain_is_bounded() {
        let frame = jpeg(2000, 1500);

        assert!(
            preview_of("chain_within.nef", &chained_directories(MAX_IFDS, &frame)).is_some(),
            "a chain exactly at the limit is parsed in full"
        );
        assert!(
            preview_of(
                "chain_beyond.nef",
                &chained_directories(MAX_IFDS + 1, &frame)
            )
            .is_none(),
            "the walk must stop past the limit"
        );
    }

    #[test]
    fn an_empty_directory_ends_the_walk() {
        let frame = jpeg(2400, 1600);
        let (ifds, data) = layout(&[0, 2]);
        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(Order::Little, &[], ifds[1]));
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::long(JPEG_OFFSET, data),
                Field::long(JPEG_LENGTH, frame.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&frame);

        assert!(preview_of("empty_directory.nef", &bytes).is_none());
    }

    /// The first entries look like a preview tag pair but must not be parsed.
    #[test]
    fn an_absurd_entry_count_is_refused() {
        let frame = jpeg(2400, 1600);
        let data = 8 + directory_len(2);
        let mut bytes = tiff_header(Order::Little, 8);
        bytes.extend_from_slice(&60000u16.to_le_bytes());
        bytes.extend_from_slice(&field_bytes(Order::Little, &Field::long(JPEG_OFFSET, data)));
        bytes.extend_from_slice(&field_bytes(
            Order::Little,
            &Field::long(JPEG_LENGTH, frame.len() as u32),
        ));
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&frame);

        assert!(preview_of("absurd_count.nef", &bytes).is_none());
    }

    #[test]
    fn a_directory_filled_to_the_limit_is_read() {
        let frame = jpeg(2400, 1600);
        let entries = usize::from(MAX_IFD_ENTRIES);
        let data = 8 + directory_len(entries);
        let mut fields = vec![
            Field::long(JPEG_OFFSET, data),
            Field::long(JPEG_LENGTH, frame.len() as u32),
        ];
        // The parser ignores the remaining entries; only their count matters.
        for index in 2..entries {
            fields.push(Field::short(0xf000 + index as u16, 0));
        }

        let mut bytes = tiff_header(Order::Little, 8);
        bytes.extend_from_slice(&directory(Order::Little, &fields, 0));
        bytes.extend_from_slice(&frame);

        assert_eq!(preview_of("full_directory.nef", &bytes), Some((2400, 1600)));
    }

    #[test]
    fn a_truncated_directory_is_read_only_as_far_as_it_goes() {
        let whole = tiff_with_preview(&[(2400, 1600)]);

        // Cut in the middle of the second entry, and in the next-directory address.
        for (name, keep) in [
            ("mid_entry", 8 + 2 + 12 + 6),
            ("mid_next", 8 + 2 + 2 * 12 + 2),
        ] {
            assert!(
                preview_of(&format!("truncated_{name}.nef"), &whole[..keep]).is_none(),
                "truncation {name}"
            );
        }
    }

    #[test]
    fn an_array_that_runs_past_the_end_of_the_file_is_refused() {
        let frame = jpeg(2048, 1536);
        let (ifds, data) = layout(&[3]);
        let total = data + frame.len() as u32;
        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::short(COMPRESSION, 6),
                // The offset array starts two bytes before the end of the file.
                Field::pointing(STRIP_OFFSETS, LONG, 2, total - 2),
                Field::long(STRIP_LENGTHS, frame.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&frame);

        assert!(preview_of("array_at_the_end.cr2", &bytes).is_none());
    }

    /// How a directory addresses a nested one. A single link, a link array and the `ExifIFD` tag
    /// take different branches that share one depth limit.
    #[derive(Clone, Copy)]
    enum Nesting {
        SubIfd,
        SubIfdArray,
        ExifIfd,
    }

    /// Chain of nested directories of a given depth where only the deepest describes the preview.
    fn nested_directories(nesting: Nesting, depth: usize, frame: &[u8]) -> Vec<u8> {
        let mut fields = vec![1; depth];
        fields.push(2);
        let (ifds, arrays) = layout(&fields);
        let array_len = match nesting {
            Nesting::SubIfdArray => depth as u32 * 8,
            _ => 0,
        };
        let data = arrays + array_len;

        let mut bytes = tiff_header(Order::Little, ifds[0]);
        for index in 0..depth {
            let field = match nesting {
                Nesting::SubIfd => Field::long(SUB_IFDS, ifds[index + 1]),
                Nesting::ExifIfd => Field::long(EXIF_IFD, ifds[index + 1]),
                Nesting::SubIfdArray => {
                    Field::pointing(SUB_IFDS, LONG, 2, arrays + index as u32 * 8)
                }
            };
            bytes.extend_from_slice(&directory(Order::Little, &[field], 0));
        }
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::long(JPEG_OFFSET, data),
                Field::long(JPEG_LENGTH, frame.len() as u32),
            ],
            0,
        ));
        if matches!(nesting, Nesting::SubIfdArray) {
            for index in 0..depth {
                // The first link is empty: `SubIFDs` arrays can have unused slots.
                bytes.extend_from_slice(&0u32.to_le_bytes());
                bytes.extend_from_slice(&ifds[index + 1].to_le_bytes());
            }
        }
        bytes.extend_from_slice(frame);
        bytes
    }

    #[test]
    fn nesting_is_bounded_by_depth() {
        let frame = jpeg(3000, 2000);
        let limit = usize::from(MAX_DEPTH);

        for (name, nesting) in [
            ("single", Nesting::SubIfd),
            ("array", Nesting::SubIfdArray),
            ("exif", Nesting::ExifIfd),
        ] {
            assert!(
                preview_of(
                    &format!("depth_within_{name}.nef"),
                    &nested_directories(nesting, limit, &frame)
                )
                .is_some(),
                "{name}: nesting up to the limit is parsed"
            );
            assert!(
                preview_of(
                    &format!("depth_beyond_{name}.nef"),
                    &nested_directories(nesting, limit + 1, &frame)
                )
                .is_none(),
                "{name}: the walk must stop past the limit"
            );
        }
    }

    /// Cameras put the thumbnail first and the large frame second.
    #[test]
    fn every_directory_of_a_sub_ifd_array_is_walked() {
        let thumbnail = jpeg(160, 120);
        let preview = jpeg(4000, 3000);
        let (ifds, arrays) = layout(&[1, 2, 2]);
        let data = arrays + 8;

        let mut bytes = tiff_header(Order::Little, ifds[0]);
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[Field::pointing(SUB_IFDS, LONG, 2, arrays)],
            0,
        ));
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::long(JPEG_OFFSET, data),
                Field::long(JPEG_LENGTH, thumbnail.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&directory(
            Order::Little,
            &[
                Field::long(JPEG_OFFSET, data + thumbnail.len() as u32),
                Field::long(JPEG_LENGTH, preview.len() as u32),
            ],
            0,
        ));
        bytes.extend_from_slice(&ifds[1].to_le_bytes());
        bytes.extend_from_slice(&ifds[2].to_le_bytes());
        bytes.extend_from_slice(&thumbnail);
        bytes.extend_from_slice(&preview);

        assert_eq!(preview_of("sub_ifds.nef", &bytes), Some((4000, 3000)));
    }

    /// Tags Olympus uses for the preview and the vendor subdirectory.
    const OLYMPUS_PREVIEW_OFFSET: u16 = 0x0101;
    const OLYMPUS_PREVIEW_LENGTH: u16 = 0x0102;
    const OLYMPUS_THUMBNAIL: u16 = 0x0100;
    const OLYMPUS_SETTINGS: u16 = 0x2020;

    /// First twenty bytes of MakerNote, which the parser reads to find the byte order mark.
    fn maker_note_header(signature: &[u8]) -> Vec<u8> {
        let mut out = signature.to_vec();
        out.resize(20, 0);
        out
    }

    /// Olympus MakerNote signature with the byte order mark and two version bytes; the directory
    /// starts right after.
    fn olympus_signature(order: Order) -> Vec<u8> {
        let mut out = b"OLYMPUS\0".to_vec();
        out.extend_from_slice(order.magic());
        out.extend_from_slice(&[0x03, 0x00]);
        out
    }

    /// MakerNote with the preview described by a tag pair in a vendor subdirectory at a given
    /// depth. Offsets inside count from the MakerNote start, not the file start.
    fn olympus_maker_note(signature: &[u8], order: Order, depth: usize, frame: &[u8]) -> Vec<u8> {
        let mut offsets = Vec::new();
        let mut at = signature.len() as u32;
        for _ in 0..depth {
            offsets.push(at);
            at += directory_len(1);
        }
        offsets.push(at);
        at += directory_len(2);
        let data = at;

        let mut out = signature.to_vec();
        for index in 0..depth {
            out.extend_from_slice(&directory(
                order,
                &[Field::pointing(
                    OLYMPUS_SETTINGS,
                    NESTED_IFD,
                    1,
                    offsets[index + 1],
                )],
                0,
            ));
        }
        out.extend_from_slice(&directory(
            order,
            &[
                Field::long(OLYMPUS_PREVIEW_OFFSET, data),
                Field::long(OLYMPUS_PREVIEW_LENGTH, frame.len() as u32),
            ],
            0,
        ));
        out.extend_from_slice(frame);
        out
    }

    /// ORF has no standard JPEG tags; the large preview is only in MakerNote, next to the camera
    /// display thumbnail.
    fn olympus_raw(order: Order, thumbnail: &[u8], note: &[u8]) -> Vec<u8> {
        let (ifds, data) = layout(&[3]);
        let note_at = data + thumbnail.len() as u32;

        let mut bytes = tiff_header(order, ifds[0]);
        bytes.extend_from_slice(&directory(
            order,
            &[
                Field::long(JPEG_OFFSET, data),
                Field::long(JPEG_LENGTH, thumbnail.len() as u32),
                Field::pointing(MAKER_NOTE, UNDEFINED, note.len() as u32, note_at),
            ],
            0,
        ));
        bytes.extend_from_slice(thumbnail);
        bytes.extend_from_slice(note);
        // Sensor data follows MakerNote in a real file; here it makes bytes read beyond the
        // declared length visible, which a preview at the end of the file would clamp away.
        bytes.extend_from_slice(&[0u8; 64]);
        bytes
    }

    #[test]
    fn a_maker_note_directory_starts_after_the_byte_order_marker() {
        for (name, signature, expected) in [
            ("olympus", &b"OLYMPUS\0II\x03\0"[..], Some((12, true))),
            (
                "olympus big-endian",
                &b"OLYMPUS\0MM\0\x03"[..],
                Some((12, false)),
            ),
            (
                "om system",
                &b"OM SYSTEM\0\0\0II\x03\0"[..],
                Some((16, true)),
            ),
            ("early olympus", &b"OLYMP\0\x01\0"[..], Some((8, true))),
            ("foreign", &b"Nikon\0\x02\x10\0\0"[..], None),
        ] {
            assert_eq!(
                maker_note_directory(&maker_note_header(signature)),
                expected,
                "{name}"
            );
        }
    }

    #[test]
    fn an_olympus_maker_note_preview_is_found() {
        let frame = jpeg(3200, 2400);
        let note = olympus_maker_note(&olympus_signature(Order::Little), Order::Little, 0, &frame);
        let bytes = olympus_raw(Order::Little, &jpeg(160, 120), &note);

        let preview = extracted("olympus.orf", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (3200, 2400));
        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn a_maker_note_declares_its_own_byte_order() {
        let frame = jpeg(2816, 2112);
        let note = olympus_maker_note(&olympus_signature(Order::Big), Order::Big, 0, &frame);
        let bytes = olympus_raw(Order::Little, &jpeg(160, 120), &note);

        assert_eq!(preview_of("olympus_be.orf", &bytes), Some((2816, 2112)));
    }

    #[test]
    fn an_early_olympus_maker_note_has_no_marker() {
        let frame = jpeg(1600, 1200);
        let note = olympus_maker_note(b"OLYMP\0\x01\0", Order::Little, 0, &frame);
        let bytes = olympus_raw(Order::Little, &jpeg(160, 120), &note);

        assert_eq!(preview_of("olympus_early.orf", &bytes), Some((1600, 1200)));
    }

    #[test]
    fn a_maker_note_entry_without_a_pair_is_measured_by_its_own_size() {
        let frame = jpeg(1024, 768);
        let signature = olympus_signature(Order::Little);
        let data = signature.len() as u32 + directory_len(1);

        let mut note = signature;
        note.extend_from_slice(&directory(
            Order::Little,
            &[Field::pointing(
                OLYMPUS_THUMBNAIL,
                UNDEFINED,
                frame.len() as u32,
                data,
            )],
            0,
        ));
        note.extend_from_slice(&frame);
        let bytes = olympus_raw(Order::Little, &jpeg(160, 120), &note);

        let preview = extracted("olympus_single.orf", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (1024, 768));
        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn maker_note_nesting_is_bounded_by_depth() {
        let frame = jpeg(3000, 2000);
        let limit = usize::from(MAX_DEPTH);
        let thumbnail = jpeg(160, 120);

        for (name, depth, expected) in [
            ("within", limit, (3000, 2000)),
            // Beyond the limit the preview subdirectory is not parsed and only the thumbnail
            // from the standard tags remains.
            ("beyond", limit + 1, (160, 120)),
        ] {
            let note = olympus_maker_note(
                &olympus_signature(Order::Little),
                Order::Little,
                depth,
                &frame,
            );
            let bytes = olympus_raw(Order::Little, &thumbnail, &note);

            assert_eq!(
                preview_of(&format!("olympus_depth_{name}.orf"), &bytes),
                Some(expected),
                "depth {depth}"
            );
        }
    }

    #[test]
    fn the_maker_note_is_read_only_when_the_standard_tags_gave_nothing() {
        let frame = jpeg(4000, 3000);
        let note = olympus_maker_note(&olympus_signature(Order::Little), Order::Little, 0, &frame);
        // A frame exactly at the usability threshold.
        let usable = jpeg(USABLE_PREVIEW_SIDE as u16, 768);
        let bytes = olympus_raw(Order::Little, &usable, &note);

        assert_eq!(
            preview_of("usable_standard.orf", &bytes),
            Some((USABLE_PREVIEW_SIDE, 768))
        );
    }

    /// ISO BMFF box: length including the header, type and content.
    fn boxed(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }

    /// Box with an eight-byte length: the first field holds one and the real length follows. The
    /// format allows this for any box.
    fn boxed_wide(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = 1u32.to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(&((payload.len() + 16) as u64).to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    /// Box that declares a length larger than its real one.
    fn boxed_claiming(kind: &[u8; 4], claimed: u32, payload: &[u8]) -> Vec<u8> {
        let mut out = claimed.to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }

    /// Preview box: the frame bytes follow the version, flags and dimensions.
    fn preview_box(kind: &[u8; 4], header: usize, frame: &[u8]) -> Vec<u8> {
        let mut payload = vec![0u8; header];
        payload.extend_from_slice(frame);
        boxed(kind, &payload)
    }

    /// Track offset table: `stco` for four-byte offsets, `co64` for eight-byte ones.
    fn chunk_offsets(kind: &[u8; 4], offset: u32) -> Vec<u8> {
        let mut payload = vec![0u8; 4];
        payload.extend_from_slice(&1u32.to_be_bytes());
        if kind == b"co64" {
            payload.extend_from_slice(&u64::from(offset).to_be_bytes());
        } else {
            payload.extend_from_slice(&offset.to_be_bytes());
        }
        boxed(kind, &payload)
    }

    /// Size table: a common chunk size, or a table after it when that is zero.
    fn sample_sizes(common: u32, table: &[u32]) -> Vec<u8> {
        let mut payload = vec![0u8; 4];
        payload.extend_from_slice(&common.to_be_bytes());
        payload.extend_from_slice(&(table.len().max(1) as u32).to_be_bytes());
        for size in table {
            payload.extend_from_slice(&size.to_be_bytes());
        }
        boxed(b"stsz", &payload)
    }

    /// Track: tables inside `stbl`, wrapped in the container chain ISO BMFF uses for media data.
    fn track(tables: &[u8], wide: bool) -> Vec<u8> {
        let stbl = boxed(b"stbl", tables);
        let minf = boxed(b"minf", &stbl);
        let mdia = boxed(b"mdia", &minf);
        let trak = boxed(b"trak", &mdia);
        if wide {
            boxed_wide(b"moov", &trak)
        } else {
            boxed(b"moov", &trak)
        }
    }

    /// CR3 with a track. The table offset is absolute, so the file is built in two passes: first
    /// with zero to learn the length, then with the real offset.
    fn canon_track_file(
        tables: &dyn Fn(u32) -> Vec<u8>,
        wide: bool,
        between: &[u8],
        frame: &[u8],
        tail: &[u8],
    ) -> Vec<u8> {
        let ftyp = boxed(b"ftyp", b"crx isom");
        let probe = track(&tables(0), wide);
        let data = (ftyp.len() + probe.len() + between.len() + 8) as u32;

        let mut bytes = ftyp;
        bytes.extend_from_slice(&track(&tables(data), wide));
        bytes.extend_from_slice(between);
        bytes.extend_from_slice(&boxed(b"mdat", frame));
        bytes.extend_from_slice(tail);
        bytes
    }

    /// Track tables with the usual pair of offset and common chunk size.
    fn plain_tables(offsets: &'static [u8; 4], length: u32) -> impl Fn(u32) -> Vec<u8> {
        move |data| {
            let mut tables = chunk_offsets(offsets, data);
            tables.extend_from_slice(&sample_sizes(length, &[]));
            tables
        }
    }

    #[test]
    fn canon_bmff_container_prefers_the_track_over_the_preview_box() {
        let frame = jpeg(6000, 4000);
        let bytes = canon_track_file(
            &plain_tables(b"stco", frame.len() as u32),
            false,
            &preview_box(b"PRVW", 12, &jpeg(1620, 1080)),
            &frame,
            &boxed(b"free", &[0u8; 16]),
        );

        let preview = extracted("canon.cr3", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (6000, 4000));
        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn sixty_four_bit_chunk_offsets_are_understood() {
        let frame = jpeg(5472, 3648);
        let bytes = canon_track_file(
            &plain_tables(b"co64", frame.len() as u32),
            false,
            &[],
            &frame,
            &boxed(b"free", &[0u8; 16]),
        );

        let preview = extracted("canon_co64.cr3", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (5472, 3648));
        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn the_sample_size_table_gives_the_length_of_the_preview() {
        let frame = jpeg(3840, 2160);
        let length = frame.len() as u32;
        let bytes = canon_track_file(
            &move |data| {
                let mut tables = chunk_offsets(b"stco", data);
                tables.extend_from_slice(&sample_sizes(0, &[length]));
                tables
            },
            false,
            &[],
            &frame,
            &boxed(b"free", &[0u8; 16]),
        );

        let preview = extracted("canon_stsz.cr3", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (3840, 2160));
        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn a_box_with_an_eight_byte_length_is_understood() {
        let frame = jpeg(4096, 2731);
        let bytes = canon_track_file(
            &plain_tables(b"stco", frame.len() as u32),
            true,
            &[],
            &frame,
            &[],
        );

        assert_eq!(preview_of("canon_wide.cr3", &bytes), Some((4096, 2731)));
    }

    #[test]
    fn a_box_without_a_length_runs_to_the_end_of_the_file() {
        let frame = jpeg(2400, 1600);
        let ftyp = boxed(b"ftyp", b"crx isom");
        let data = (ftyp.len() + 8) as u32;
        let mut tables = chunk_offsets(b"stco", data);
        tables.extend_from_slice(&sample_sizes(frame.len() as u32, &[]));
        let moov = track(&tables, false);

        let mut bytes = ftyp;
        bytes.extend_from_slice(&boxed(b"mdat", &frame));
        bytes.extend_from_slice(&0u32.to_be_bytes());
        bytes.extend_from_slice(&moov[4..]);

        assert_eq!(preview_of("canon_open_box.cr3", &bytes), Some((2400, 1600)));
    }

    #[test]
    fn the_preview_box_is_used_when_there_is_no_track() {
        let frame = jpeg(1620, 1080);
        let mut bytes = boxed(b"ftyp", b"crx isom");
        bytes.extend_from_slice(&preview_box(b"PRVW", 12, &frame));
        bytes.extend_from_slice(&boxed(b"free", &[0u8; 16]));

        let preview = extracted("canon_prvw.cr3", &bytes).expect("preview is found");

        assert_eq!((preview.width, preview.height), (1620, 1080));
        assert_eq!(preview.bytes, frame);
    }

    #[test]
    fn the_preview_box_header_is_not_searched_past_thirty_two_bytes() {
        let frame = jpeg(1620, 1080);
        let mut bytes = boxed(b"ftyp", b"crx isom");
        bytes.extend_from_slice(&preview_box(b"PRVW", 40, &frame));

        assert!(preview_of("canon_far_prvw.cr3", &bytes).is_none());
    }

    #[test]
    fn a_uuid_container_is_entered_past_its_identifier() {
        let frame = jpeg(2560, 1920);
        let mut payload = vec![0u8; 16];
        payload.extend_from_slice(&preview_box(b"THMB", 12, &frame));

        let mut bytes = boxed(b"ftyp", b"crx isom");
        bytes.extend_from_slice(&boxed(b"uuid", &payload));

        assert_eq!(preview_of("canon_uuid.cr3", &bytes), Some((2560, 1920)));
    }

    #[test]
    fn a_child_box_that_overruns_its_container_is_refused() {
        let frame = jpeg(2048, 1536);
        let inner = preview_box(b"PRVW", 12, &frame);
        let oversized = boxed_claiming(b"PRVW", 1 << 20, &inner[8..]);

        for (name, container) in [("moov", &b"moov"[..]), ("uuid", &b"uuid"[..])] {
            let payload = if container == b"uuid" {
                let mut with_id = vec![0u8; 16];
                with_id.extend_from_slice(&oversized);
                with_id
            } else {
                oversized.clone()
            };
            let kind: &[u8; 4] = container.try_into().expect("box type");

            let mut bytes = boxed(b"ftyp", b"crx isom");
            bytes.extend_from_slice(&boxed(kind, &payload));

            assert!(
                preview_of(&format!("canon_overrun_{name}.cr3"), &bytes).is_none(),
                "container {name}"
            );
        }
    }

    /// Preview box wrapped in a given number of nested containers.
    fn nested_preview_boxes(container: &[u8; 4], depth: usize, frame: &[u8]) -> Vec<u8> {
        let mut inner = preview_box(b"PRVW", 12, frame);
        for _ in 0..depth {
            let payload = if container == b"uuid" {
                let mut with_id = vec![0u8; 16];
                with_id.extend_from_slice(&inner);
                with_id
            } else {
                inner.clone()
            };
            inner = boxed(container, &payload);
        }

        let mut bytes = boxed(b"ftyp", b"crx isom");
        bytes.extend_from_slice(&inner);
        bytes
    }

    #[test]
    fn box_nesting_is_bounded_by_depth() {
        let frame = jpeg(2048, 1536);
        let limit = usize::from(MAX_DEPTH);

        for (name, container) in [("moov", b"moov"), ("uuid", b"uuid")] {
            assert!(
                preview_of(
                    &format!("box_depth_within_{name}.cr3"),
                    &nested_preview_boxes(container, limit, &frame)
                )
                .is_some(),
                "{name}: nesting up to the limit is parsed"
            );
            assert!(
                preview_of(
                    &format!("box_depth_beyond_{name}.cr3"),
                    &nested_preview_boxes(container, limit + 1, &frame)
                )
                .is_none(),
                "{name}: the walk must stop past the limit"
            );
        }
    }

    #[test]
    fn the_number_of_boxes_is_bounded() {
        let frame = jpeg(1620, 1080);

        // `ftyp` is counted by the same counter, leaving one fewer before the limit.
        for (name, padding, found) in [
            ("within", MAX_BOXES - 2, true),
            ("beyond", MAX_BOXES - 1, false),
        ] {
            let mut bytes = boxed(b"ftyp", b"crx isom");
            for _ in 0..padding {
                bytes.extend_from_slice(&boxed(b"free", &[]));
            }
            bytes.extend_from_slice(&preview_box(b"PRVW", 12, &frame));

            assert_eq!(
                preview_of(&format!("box_budget_{name}.cr3"), &bytes).is_some(),
                found,
                "{padding} padding boxes"
            );
        }
    }

    #[test]
    fn the_box_walk_stops_at_a_broken_length() {
        let frame = jpeg(1620, 1080);

        for (name, prefix, found) in [
            ("padding", boxed(b"free", &[]), true),
            ("stub", 4u32.to_be_bytes().to_vec(), false),
        ] {
            let mut bytes = boxed(b"ftyp", b"crx isom");
            bytes.extend_from_slice(&prefix);
            bytes.extend_from_slice(&preview_box(b"PRVW", 12, &frame));

            assert_eq!(
                preview_of(&format!("box_{name}.cr3"), &bytes).is_some(),
                found,
                "box {name}"
            );
        }
    }

    #[test]
    fn the_sample_table_stops_at_a_broken_length() {
        let frame = jpeg(2048, 1536);
        let length = frame.len() as u32;

        for (name, prefix, found) in [
            ("padding", boxed(b"free", &[]), true),
            ("stub", 4u32.to_be_bytes().to_vec(), false),
            ("overrun", boxed_claiming(b"free", 1 << 20, &[]), false),
        ] {
            let bytes = canon_track_file(
                &move |data| {
                    let mut tables = prefix.clone();
                    tables.extend_from_slice(&chunk_offsets(b"stco", data));
                    tables.extend_from_slice(&sample_sizes(length, &[]));
                    tables
                },
                false,
                &[],
                &frame,
                &[],
            );

            assert_eq!(
                preview_of(&format!("table_{name}.cr3"), &bytes).is_some(),
                found,
                "table with box {name}"
            );
        }
    }

    #[test]
    fn sample_tables_accept_every_form_of_box_length() {
        let frame = jpeg(2048, 1536);
        let length = frame.len() as u32;

        for name in ["wide", "open"] {
            let bytes = canon_track_file(
                &move |data| {
                    let mut tables = sample_sizes(length, &[]);
                    let offsets = chunk_offsets(b"stco", data);
                    if name == "wide" {
                        tables.extend_from_slice(&boxed_wide(b"stco", &offsets[8..]));
                    } else {
                        tables.extend_from_slice(&0u32.to_be_bytes());
                        tables.extend_from_slice(&offsets[4..]);
                    }
                    tables
                },
                false,
                &[],
                &frame,
                &[],
            );

            assert_eq!(
                preview_of(&format!("table_length_{name}.cr3"), &bytes),
                Some((2048, 1536)),
                "length {name}"
            );
        }
    }

    #[test]
    fn a_broken_box_after_the_tables_keeps_the_found_offset() {
        let frame = jpeg(2048, 1536);
        let length = frame.len() as u32;
        let mut short_wide = 1u32.to_be_bytes().to_vec();
        short_wide.extend_from_slice(b"free");
        short_wide.extend_from_slice(&15u64.to_be_bytes());
        let mut huge_wide = 1u32.to_be_bytes().to_vec();
        huge_wide.extend_from_slice(b"free");
        huge_wide.extend_from_slice(&u64::MAX.to_be_bytes());

        for (name, suffix) in [
            ("stub", 4u32.to_be_bytes().to_vec()),
            ("short_wide", short_wide),
            ("huge_wide", huge_wide),
        ] {
            let bytes = canon_track_file(
                &move |data| {
                    let mut tables = chunk_offsets(b"stco", data);
                    tables.extend_from_slice(&sample_sizes(length, &[]));
                    tables.extend_from_slice(&suffix);
                    tables
                },
                false,
                &[],
                &frame,
                &[],
            );

            assert_eq!(
                preview_of(&format!("table_tail_{name}.cr3"), &bytes),
                Some((2048, 1536)),
                "tail {name}"
            );
        }
    }

    /// A `stco` without entries has the next box where the offset would be.
    #[test]
    fn a_table_field_outside_its_box_is_not_read() {
        let frame = jpeg(2048, 1536);
        let length = frame.len() as u32;
        let bytes = canon_track_file(
            &move |data| {
                let mut tables = boxed(b"stco", &[0u8; 8]);
                tables.extend_from_slice(&data.to_be_bytes());
                tables.extend_from_slice(b"free");
                tables.extend_from_slice(&sample_sizes(length, &[]));
                tables
            },
            false,
            &[],
            &frame,
            &[],
        );

        assert!(preview_of("table_field_outside.cr3", &bytes).is_none());
    }

    #[test]
    fn a_broken_eight_byte_box_length_stops_the_walk() {
        let frame = jpeg(1620, 1080);

        for (name, size) in [("short", 15u64), ("huge", u64::MAX)] {
            let mut bytes = boxed(b"ftyp", b"crx isom");
            bytes.extend_from_slice(&1u32.to_be_bytes());
            bytes.extend_from_slice(b"moov");
            bytes.extend_from_slice(&size.to_be_bytes());
            bytes.extend_from_slice(&preview_box(b"PRVW", 12, &frame));

            assert!(
                preview_of(&format!("box_wide_{name}.cr3"), &bytes).is_none(),
                "length {name}"
            );
        }
    }

    /// Six boxes are already counted by then: `ftyp` and the five containers around `stbl`.
    #[test]
    fn the_sample_table_walk_is_bounded() {
        let frame = jpeg(2048, 1536);
        let length = frame.len() as u32;

        for (name, padding, found) in [
            ("within", MAX_BOXES - 7, true),
            ("beyond", MAX_BOXES - 6, false),
        ] {
            let bytes = canon_track_file(
                &move |data| {
                    let mut tables = Vec::new();
                    for _ in 0..padding {
                        tables.extend_from_slice(&boxed(b"free", &[]));
                    }
                    tables.extend_from_slice(&chunk_offsets(b"stco", data));
                    tables.extend_from_slice(&sample_sizes(length, &[]));
                    tables
                },
                false,
                &[],
                &frame,
                &[],
            );

            assert_eq!(
                preview_of(&format!("table_budget_{name}.cr3"), &bytes).is_some(),
                found,
                "{padding} padding boxes"
            );
        }
    }

    const ORIENTATION: u16 = 0x0112;

    /// EXIF block: a TIFF header and an IFD0 with a single `Orientation` tag.
    fn orientation_chunk(order: Order, value: u16) -> Vec<u8> {
        let mut out = tiff_header(order, 8);
        out.extend_from_slice(&directory(order, &[Field::short(ORIENTATION, value)], 0));
        out
    }

    /// Frame with its own EXIF segment, as the preview sits in RAF.
    fn jpeg_with_orientation(width: u16, height: u16, value: u16) -> Vec<u8> {
        let mut exif = b"Exif\0\0".to_vec();
        exif.extend_from_slice(&orientation_chunk(Order::Big, value));
        let mut out = vec![0xff, 0xd8, 0xff, 0xe1];
        out.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&exif);
        out.extend_from_slice(&jpeg(width, height)[2..]);
        out
    }

    /// TIFF with `Orientation` next to the preview in IFD0.
    fn tiff_turned(order: Order, value: u16, frame: &[u8]) -> Vec<u8> {
        let (ifds, data) = layout(&[3]);
        let mut out = tiff_header(order, ifds[0]);
        out.extend_from_slice(&directory(
            order,
            &[
                Field::short(ORIENTATION, value),
                Field::long(JPEG_OFFSET, data),
                Field::long(JPEG_LENGTH, frame.len() as u32),
            ],
            0,
        ));
        out.extend_from_slice(frame);
        out
    }

    fn orientation_of(name: &str, bytes: &[u8]) -> Orientation {
        let path = write_temp(name, bytes);
        let found = orientation(path.to_str().expect("path"));
        let _ = std::fs::remove_file(&path);
        found
    }

    /// A portrait shot: the preview is stored as the sensor saw it and the rotation is in IFD0.
    #[test]
    fn the_orientation_of_a_tiff_raw_comes_from_its_first_directory() {
        for order in [Order::Little, Order::Big] {
            let bytes = tiff_turned(order, 6, &jpeg(3000, 2000));

            let preview = extracted("turned.nef", &bytes).expect("preview is found");

            assert_eq!((preview.width, preview.height), (3000, 2000));
            assert_eq!(preview.orientation, Orientation::Rotate90);
            assert_eq!(
                preview_of("turned_dimensions.nef", &bytes),
                Some((2000, 3000))
            );
            assert_eq!(
                orientation_of("turned_frame.nef", &bytes),
                Orientation::Rotate90
            );
        }
    }

    #[test]
    fn the_preview_exif_does_not_add_to_the_container_tag() {
        let bytes = tiff_turned(Order::Little, 6, &jpeg_with_orientation(3000, 2000, 6));

        let preview = extracted("both_tags.dng", &bytes).expect("preview is found");

        assert_eq!(preview.orientation, Orientation::Rotate90);
    }

    #[test]
    fn the_orientation_of_a_fujifilm_raw_comes_from_its_preview() {
        let frame = jpeg_with_orientation(4416, 2944, 8);
        let mut bytes = vec![0u8; 92];
        bytes[..15].copy_from_slice(b"FUJIFILMCCD-RAW");
        bytes[84..88].copy_from_slice(&92u32.to_be_bytes());
        bytes[88..92].copy_from_slice(&(frame.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&frame);

        let preview = extracted("turned.raf", &bytes).expect("preview is found");

        assert_eq!(preview.orientation, Orientation::Rotate270);
        assert_eq!(
            preview_of("turned_dimensions.raf", &bytes),
            Some((2944, 4416))
        );
    }

    #[test]
    fn the_orientation_of_a_canon_bmff_raw_comes_from_its_cmt1_box() {
        let mut canon = vec![
            0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b,
            0x6a, 0x48,
        ];
        canon.extend_from_slice(&boxed(b"CMT1", &orientation_chunk(Order::Little, 8)));
        let mut bytes = boxed(b"ftyp", b"crx isom");
        bytes.extend_from_slice(&boxed(b"moov", &boxed(b"uuid", &canon)));
        bytes.extend_from_slice(&preview_box(b"PRVW", 12, &jpeg(1620, 1080)));

        assert_eq!(orientation_of("turned.cr3", &bytes), Orientation::Rotate270);
        assert_eq!(
            preview_of("turned_dimensions.cr3", &bytes),
            Some((1080, 1620))
        );
    }

    #[test]
    fn a_raw_without_an_orientation_tag_is_shown_as_stored() {
        assert_eq!(
            orientation_of("untagged.nef", &tiff_with_preview(&[(3000, 2000)])),
            Orientation::NoTransforms
        );
    }
}
