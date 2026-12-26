//! Edits an EXIF block, a TIFF header with its directories, and moves nothing it already holds.
//! `MakerNote` of Canon, Panasonic and other cameras addresses its values from the start of the
//! block, so new values and grown directories go to the end.

use crate::error::{CommandError, CommandResult, ErrorCode};
use crate::resolution::Resolution;
use std::collections::HashSet;
use std::ops::Range;

const TAG_EXIF_IFD: u16 = 0x8769;
const TAG_GPS_IFD: u16 = 0x8825;
const TAG_INTEROP_IFD: u16 = 0xA005;
const TAG_SUB_IFDS: u16 = 0x014A;
const TAG_STRIP_OFFSETS: u16 = 0x0111;
const TAG_STRIP_BYTE_COUNTS: u16 = 0x0117;
const TAG_JPEG_INTERCHANGE_FORMAT: u16 = 0x0201;
const TAG_JPEG_INTERCHANGE_FORMAT_LENGTH: u16 = 0x0202;
const TIFF_HEADER_SIZE: usize = 8;
const ENTRY_SIZE: usize = 12;
const TYPE_BYTE: u16 = 1;
const TYPE_ASCII: u16 = 2;
const TYPE_SHORT: u16 = 3;
const TYPE_LONG: u16 = 4;
const TYPE_RATIONAL: u16 = 5;
const TYPE_IFD: u16 = 13;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Directory {
    Main,
    Exif,
    Gps,
}

impl Directory {
    /// Tag of the main directory that points to this one.
    const fn pointer(self) -> Option<u16> {
        match self {
            Self::Main => None,
            Self::Exif => Some(TAG_EXIF_IFD),
            Self::Gps => Some(TAG_GPS_IFD),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Tag {
    directory: Directory,
    id: u16,
}

impl Tag {
    pub(crate) const IMAGE_DESCRIPTION: Self = Self::main(0x010E);
    pub(crate) const ORIENTATION: Self = Self::main(0x0112);
    pub(crate) const X_RESOLUTION: Self = Self::main(0x011A);
    pub(crate) const Y_RESOLUTION: Self = Self::main(0x011B);
    pub(crate) const RESOLUTION_UNIT: Self = Self::main(0x0128);
    pub(crate) const DATE_TIME: Self = Self::main(0x0132);
    pub(crate) const ARTIST: Self = Self::main(0x013B);
    pub(crate) const COPYRIGHT: Self = Self::main(0x8298);
    pub(crate) const DATE_TIME_ORIGINAL: Self = Self::exif(0x9003);
    pub(crate) const DATE_TIME_DIGITIZED: Self = Self::exif(0x9004);
    pub(crate) const OFFSET_TIME: Self = Self::exif(0x9010);
    pub(crate) const OFFSET_TIME_ORIGINAL: Self = Self::exif(0x9011);
    pub(crate) const OFFSET_TIME_DIGITIZED: Self = Self::exif(0x9012);
    pub(crate) const SUB_SEC_TIME: Self = Self::exif(0x9290);
    pub(crate) const SUB_SEC_TIME_ORIGINAL: Self = Self::exif(0x9291);
    pub(crate) const SUB_SEC_TIME_DIGITIZED: Self = Self::exif(0x9292);
    const PIXEL_X_DIMENSION: Self = Self::exif(0xA002);
    const PIXEL_Y_DIMENSION: Self = Self::exif(0xA003);
    pub(crate) const GPS_LATITUDE_REF: Self = Self::gps(1);
    pub(crate) const GPS_LATITUDE: Self = Self::gps(2);
    pub(crate) const GPS_LONGITUDE_REF: Self = Self::gps(3);
    pub(crate) const GPS_LONGITUDE: Self = Self::gps(4);
    pub(crate) const GPS_ALTITUDE_REF: Self = Self::gps(5);
    pub(crate) const GPS_ALTITUDE: Self = Self::gps(6);

    pub(crate) const fn main(id: u16) -> Self {
        Self {
            directory: Directory::Main,
            id,
        }
    }

    const fn exif(id: u16) -> Self {
        Self {
            directory: Directory::Exif,
            id,
        }
    }

    const fn gps(id: u16) -> Self {
        Self {
            directory: Directory::Gps,
            id,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Value {
    Byte(u8),
    /// Stored as UTF-8 with a terminating zero.
    Ascii(String),
    Short(u16),
    Long(u32),
    Rationals(Vec<(u32, u32)>),
}

#[derive(Clone, Debug)]
pub(crate) struct ExifBlock {
    data: Vec<u8>,
    little_endian: bool,
}

impl ExifBlock {
    /// Gives `data` back if it does not start with a TIFF header.
    pub(crate) fn parse(data: Vec<u8>) -> Result<Self, Vec<u8>> {
        let little_endian = match data.get(..TIFF_HEADER_SIZE) {
            Some([0x49, 0x49, 42, 0, ..]) => true,
            Some([0x4D, 0x4D, 0, 42, ..]) => false,
            _ => return Err(data),
        };
        Ok(Self {
            data,
            little_endian,
        })
    }

    /// A block without directories, which appear with the first field.
    pub(crate) fn empty() -> Self {
        Self {
            data: vec![0x49, 0x49, 42, 0, 0, 0, 0, 0],
            little_endian: true,
        }
    }

    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.data
    }

    pub(crate) fn into_bytes(self) -> Vec<u8> {
        self.data
    }

    /// Whether the main directory exists and lies within the block.
    pub(crate) fn has_directory(&self) -> bool {
        self.main_directory()
            .is_some_and(|at| at != 0 && self.entries_end(at).is_some())
    }

    /// Stores the fields, adding those the block lacks. After an error the block is half edited
    /// and must be dropped.
    pub(crate) fn set(&mut self, fields: &[(Tag, Value)]) -> CommandResult<()> {
        [Directory::Exif, Directory::Gps, Directory::Main]
            .into_iter()
            .try_for_each(|directory| {
                let fields: Vec<_> = fields
                    .iter()
                    .filter(|(tag, _)| tag.directory == directory)
                    .map(|(tag, value)| (tag.id, value))
                    .collect();
                self.set_in(directory, &fields)
            })
            .ok_or_else(not_editable)
    }

    /// Removes the fields and erases their values. After an error the block is half edited and
    /// must be dropped.
    pub(crate) fn remove(&mut self, tags: &[Tag]) -> CommandResult<()> {
        tags.iter()
            .try_for_each(|tag| self.remove_from(tag.directory, tag.id))
            .ok_or_else(not_editable)
    }

    /// First number of a SHORT or LONG field, if it fits.
    pub(crate) fn short(&self, tag: Tag) -> Option<u16> {
        let value = *self.values(self.field(tag)?)?.first()?;
        u16::try_from(value).ok()
    }

    /// `XResolution`, `YResolution` and `ResolutionUnit` of the image, not of the thumbnail.
    pub(crate) fn resolution(&self) -> Option<Resolution> {
        let unit = self
            .short(Tag::RESOLUTION_UNIT)
            .unwrap_or(crate::resolution::UNIT_INCH);
        Resolution::new(
            self.fraction(Tag::X_RESOLUTION)?,
            self.fraction(Tag::Y_RESOLUTION)?,
            unit,
        )
    }

    pub(crate) fn set_resolution(&mut self, resolution: Resolution) -> CommandResult<()> {
        self.set(&[
            (Tag::X_RESOLUTION, Value::Rationals(vec![resolution.x()])),
            (Tag::Y_RESOLUTION, Value::Rationals(vec![resolution.y()])),
            (Tag::RESOLUTION_UNIT, Value::Short(resolution.unit())),
        ])
    }

    /// Updates `PixelXDimension` and `PixelYDimension` if present, so they do not keep the
    /// source size after a resize.
    pub(crate) fn set_pixel_dimensions(&mut self, width: u32, height: u32) -> Option<()> {
        for (tag, value) in [
            (Tag::PIXEL_X_DIMENSION, width),
            (Tag::PIXEL_Y_DIMENSION, height),
        ] {
            let Some(entry) = self.field(tag) else {
                continue;
            };
            if self.u32_at(entry + 4) != Some(1) {
                continue;
            }
            match self.u16_at(entry + 2) {
                Some(TYPE_SHORT) => {
                    if let Ok(value) = u16::try_from(value) {
                        self.put(entry + 8, &self.u16_bytes(value))?;
                    }
                }
                Some(TYPE_LONG) => self.put(entry + 8, &self.u32_bytes(value))?,
                _ => {}
            }
        }
        Some(())
    }

    /// Unlinks the thumbnail directory and zeroes it and the thumbnail, which is cut off at the
    /// very end of the block. Bytes the rest of the block uses too stay, unless it does not parse.
    pub(crate) fn drop_thumbnail(&mut self) -> Option<()> {
        let link = self.entries_end(self.main_directory()?)?;
        let thumbnail = self.offset_at(link)?;
        self.put(link, &[0; 4])?;
        if thumbnail == 0 {
            return Some(());
        }
        let mut kept = self.occupied().unwrap_or_default();
        kept.sort_by_key(|range| range.start);
        let mut length = self.data.len();
        for (offsets, lengths) in [
            (
                TAG_JPEG_INTERCHANGE_FORMAT,
                TAG_JPEG_INTERCHANGE_FORMAT_LENGTH,
            ),
            (TAG_STRIP_OFFSETS, TAG_STRIP_BYTE_COUNTS),
        ] {
            let (Some(offsets), Some(lengths)) = (
                self.first_entry(thumbnail, offsets)
                    .and_then(|entry| self.values(entry)),
                self.first_entry(thumbnail, lengths)
                    .and_then(|entry| self.values(entry)),
            ) else {
                continue;
            };
            for (start, size) in offsets.into_iter().zip(lengths) {
                let end = start.saturating_add(size).min(self.data.len());
                if start >= TIFF_HEADER_SIZE
                    && self.erase(start..end, &kept).is_some()
                    && end == length
                {
                    length = start;
                }
            }
        }
        self.erase_directory(thumbnail, &kept)?;
        let last_kept = kept.iter().map(|range| range.end).max().unwrap_or(0);
        self.data.truncate(length.max(last_kept));
        Some(())
    }

    /// Unlinks the GPS directory and zeroes it and its values. `None` if the block does not parse
    /// or points to several GPS directories, so it may still hold coordinates.
    pub(crate) fn drop_gps(&mut self) -> Option<()> {
        let main = self.main_directory()?;
        self.offset_at(self.entries_end(main)?)?;
        let Some(pointer) = self.pointer_to(Directory::Gps)? else {
            return Some(());
        };
        self.erase_directory(self.offset_at(pointer + 8)?, &[])?;
        self.delete_entry(Directory::Main, main, pointer)
    }

    fn set_in(&mut self, directory: Directory, fields: &[(u16, &Value)]) -> Option<()> {
        let mut added = Vec::new();
        for &(id, value) in fields {
            let entries: Vec<usize> = self.entries(self.offset_of(directory)?, id).collect();
            match entries.as_slice() {
                [] => added.push((id, value)),
                &[entry] => self.replace_value(entry, value)?,
                // Readers disagree on which of several entries counts.
                [_, _, ..] => {
                    self.remove_from(directory, id)?;
                    added.push((id, value));
                }
            }
        }
        if added.is_empty() {
            return Some(());
        }
        self.grow(directory, &added)
    }

    /// Adds `fields` to `directory`, which moves to the end of the block or appears there.
    fn grow(&mut self, directory: Directory, fields: &[(u16, &Value)]) -> Option<()> {
        let at = self.offset_of(directory)?;
        let mut entries = Vec::new();
        let mut link = 0;
        if at != 0 {
            let end = self.entries_end(at)?;
            entries.extend_from_slice(self.data.get(at + 2..end)?.as_chunks().0);
            if directory == Directory::Main {
                link = self.u32_at(end).unwrap_or(0);
            }
            self.release(self.directory_range(at, directory == Directory::Main)?);
        }
        for &(id, value) in fields {
            entries.push(self.new_entry(id, value)?);
        }
        entries.sort_by_key(|&[first, second, ..]: &[u8; ENTRY_SIZE]| self.u16_of([first, second]));

        let mut bytes = self.u16_bytes(u16::try_from(entries.len()).ok()?).to_vec();
        bytes.extend_from_slice(entries.as_flattened());
        bytes.extend_from_slice(&self.u32_bytes(link));
        let moved = self.append(&bytes)?;
        match directory.pointer() {
            None => self.put(4, &self.u32_bytes(moved)),
            Some(pointer) => self.set_in(Directory::Main, &[(pointer, &Value::Long(moved))]),
        }
    }

    /// An entry of the field, whose value goes to the end of the block unless the entry holds it.
    fn new_entry(&mut self, id: u16, value: &Value) -> Option<[u8; ENTRY_SIZE]> {
        let (kind, count, bytes) = self.encoded(value)?;
        let field = self.value_field(&bytes)?;
        let mut entry = [0; ENTRY_SIZE];
        entry[..2].copy_from_slice(&self.u16_bytes(id));
        entry[2..4].copy_from_slice(&self.u16_bytes(kind));
        entry[4..8].copy_from_slice(&self.u32_bytes(count));
        entry[8..].copy_from_slice(&field);
        Some(entry)
    }

    /// Stores `value` in the entry at offset `entry`, over its old value if that has the room.
    fn replace_value(&mut self, entry: usize, value: &Value) -> Option<()> {
        let (kind, count, bytes) = self.encoded(value)?;
        let old = self.outside_value(entry);
        let field = match old {
            // The last value of the block is cut off and added anew, so its room can grow back.
            Some(old)
                if (5..=old.len()).contains(&bytes.len())
                    && old.end < self.data.len()
                    && self.is_exclusive(&old) =>
            {
                let start = u32::try_from(old.start).ok()?;
                let room = self.data.get_mut(old)?;
                room.fill(0);
                room.get_mut(..bytes.len())?.copy_from_slice(&bytes);
                self.u32_bytes(start)
            }
            old => {
                if let Some(old) = old {
                    self.release(old);
                }
                self.value_field(&bytes)?
            }
        };
        self.put(entry + 2, &self.u16_bytes(kind))?;
        self.put(entry + 4, &self.u32_bytes(count))?;
        self.put(entry + 8, &field)
    }

    fn remove_from(&mut self, directory: Directory, id: u16) -> Option<()> {
        let at = self.offset_of(directory)?;
        while let Some(entry) = self.first_entry(at, id) {
            if let Some(value) = self.outside_value(entry) {
                self.release(value);
            }
            self.delete_entry(directory, at, entry)?;
        }
        // TIFF allows no directory without entries.
        if at != 0
            && self.u16_at(at) == Some(0)
            && let Some(pointer) = directory.pointer()
        {
            self.release(self.directory_range(at, false)?);
            self.remove_from(Directory::Main, pointer)?;
        }
        Some(())
    }

    /// Deletes the entry at offset `entry` of the directory at `at`, moving up what follows it.
    fn delete_entry(&mut self, directory: Directory, at: usize, entry: usize) -> Option<()> {
        let count = self.u16_at(at)?.checked_sub(1)?;
        let end = self.directory_range(at, directory == Directory::Main)?.end;
        let rest = self.data.get_mut(entry..end)?;
        rest.get_mut(..ENTRY_SIZE)?.fill(0);
        rest.rotate_left(ENTRY_SIZE);
        self.put(at, &self.u16_bytes(count))
    }

    /// Zeroes `range` except for the bytes in `kept`, which is sorted by start. `None` if `range`
    /// is not within the block.
    fn erase(&mut self, range: Range<usize>, kept: &[Range<usize>]) -> Option<()> {
        self.data.get(range.clone())?;
        let mut at = range.start;
        for kept in kept {
            if at < kept.start.min(range.end) {
                self.data.get_mut(at..kept.start.min(range.end))?.fill(0);
            }
            at = at.max(kept.end);
        }
        if at < range.end {
            self.data.get_mut(at..range.end)?.fill(0);
        }
        Some(())
    }

    /// Zeroes the directory at offset `at` and the values its entries store outside, except for
    /// the bytes in `kept`.
    fn erase_directory(&mut self, at: usize, kept: &[Range<usize>]) -> Option<()> {
        let end = self.entries_end(at)?;
        for entry in (at + 2..end).step_by(ENTRY_SIZE) {
            let size = type_size(self.u16_at(entry + 2)?)?
                .checked_mul(usize::try_from(self.u32_at(entry + 4)?).ok()?)?;
            if size > 4 {
                let start = self.offset_at(entry + 8)?;
                self.erase(start..start.checked_add(size)?, kept)?;
            }
        }
        let end = end.saturating_add(4).min(self.data.len());
        self.erase(at..end, kept)
    }

    /// Zeroes a directory or value, or cuts it off at the end of the block. One that shares bytes
    /// with another stays.
    fn release(&mut self, range: Range<usize>) {
        if !self.is_exclusive(&range) {
            return;
        }
        if range.end == self.data.len() {
            self.data.truncate(range.start);
        } else if let Some(bytes) = self.data.get_mut(range) {
            bytes.fill(0);
        }
    }

    fn is_exclusive(&self, range: &Range<usize>) -> bool {
        self.occupied().is_some_and(|occupied| {
            occupied
                .iter()
                .filter(|other| other.start < range.end && range.start < other.end)
                .count()
                == 1
        })
    }

    /// The header, all directories and the values stored outside them. `None` if a directory does
    /// not parse.
    fn occupied(&self) -> Option<Vec<Range<usize>>> {
        let header = 0..TIFF_HEADER_SIZE;
        let mut occupied = vec![header];
        let mut seen = HashSet::new();
        let mut pending = vec![(self.main_directory()?, true)];
        while let Some((at, chained)) = pending.pop() {
            if at == 0 || !seen.insert(at) {
                continue;
            }
            let end = self.entries_end(at)?;
            for entry in (at + 2..end).step_by(ENTRY_SIZE) {
                occupied.extend(self.outside_value(entry));
                if matches!(
                    self.u16_at(entry)?,
                    TAG_EXIF_IFD | TAG_GPS_IFD | TAG_INTEROP_IFD | TAG_SUB_IFDS
                ) {
                    let nested = self.values(entry).into_iter().flatten();
                    pending.extend(nested.map(|at| (at, false)));
                }
            }
            if chained && let Some(next) = self.offset_at(end) {
                pending.push((next, true));
            }
            occupied.push(self.directory_range(at, chained)?);
        }
        Some(occupied)
    }

    /// The directory at offset `at` with the link after its entries. A subdirectory has no use for
    /// the link, and some writers put a value there, so without `chained` only a zero one counts.
    fn directory_range(&self, at: usize, chained: bool) -> Option<Range<usize>> {
        let end = self.entries_end(at)?;
        let has_link = match self.u32_at(end) {
            Some(link) => chained || link == 0,
            None => false,
        };
        let end = if has_link { end + 4 } else { end };
        Some(at..end)
    }

    /// Where the entries of the directory at offset `at` end. `None` if that is past the block.
    fn entries_end(&self, at: usize) -> Option<usize> {
        let end = at.checked_add(2 + usize::from(self.u16_at(at)?) * ENTRY_SIZE)?;
        (end <= self.data.len()).then_some(end)
    }

    fn main_directory(&self) -> Option<usize> {
        self.offset_at(4)
    }

    /// Offset of the directory, zero if the block has none. `None` if the block does not parse or
    /// points to several, as readers may follow any of them.
    fn offset_of(&self, directory: Directory) -> Option<usize> {
        if directory == Directory::Main {
            return self.main_directory();
        }
        match self.pointer_to(directory)? {
            Some(pointer) => self.offset_at(pointer + 8),
            None => Some(0),
        }
    }

    /// Entry of the main directory that points to `directory`. `None` as in [`Self::offset_of`].
    fn pointer_to(&self, directory: Directory) -> Option<Option<usize>> {
        let main = self.main_directory()?;
        if main != 0 {
            self.entries_end(main)?;
        }
        let mut pointers = self.entries(main, directory.pointer()?);
        let pointer = pointers.next();
        pointers.next().is_none().then_some(pointer)
    }

    fn field(&self, tag: Tag) -> Option<usize> {
        self.first_entry(self.offset_of(tag.directory)?, tag.id)
    }

    fn first_entry(&self, at: usize, id: u16) -> Option<usize> {
        self.entries(at, id).next()
    }

    /// Offsets of the `id` entries in the directory at offset `at`, none for a missing directory.
    fn entries(&self, at: usize, id: u16) -> impl Iterator<Item = usize> + '_ {
        let count = if at == 0 { None } else { self.u16_at(at) };
        (0..usize::from(count.unwrap_or(0)))
            .map(move |index| at + 2 + index * ENTRY_SIZE)
            .filter(move |&entry| self.u16_at(entry) == Some(id))
    }

    /// Bytes of a value stored outside its entry. `None` for an inline one, an unknown type or a
    /// value that reaches past the block.
    fn outside_value(&self, entry: usize) -> Option<Range<usize>> {
        let count = usize::try_from(self.u32_at(entry + 4)?).ok()?;
        let size = type_size(self.u16_at(entry + 2)?)?.checked_mul(count)?;
        let start = self.offset_at(entry + 8)?;
        let end = start.checked_add(size)?;
        (size > 4 && end <= self.data.len()).then_some(start..end)
    }

    /// Numbers of a SHORT, LONG or IFD entry, stored inline or as an array at its offset.
    fn values(&self, entry: usize) -> Option<Vec<usize>> {
        let size = match self.u16_at(entry + 2)? {
            TYPE_SHORT => 2,
            TYPE_LONG | TYPE_IFD => 4,
            _ => return None,
        };
        let count = usize::try_from(self.u32_at(entry + 4)?).ok()?;
        let start = if count.checked_mul(size)? <= 4 {
            entry + 8
        } else {
            self.offset_at(entry + 8)?
        };
        (0..count)
            .map(|index| {
                let at = start.checked_add(index * size)?;
                if size == 2 {
                    self.u16_at(at).map(usize::from)
                } else {
                    self.offset_at(at)
                }
            })
            .collect()
    }

    fn fraction(&self, tag: Tag) -> Option<(u32, u32)> {
        let entry = self.field(tag)?;
        if self.u16_at(entry + 2) != Some(TYPE_RATIONAL) || self.u32_at(entry + 4) != Some(1) {
            return None;
        }
        let at = self.offset_at(entry + 8)?;
        Some((self.u32_at(at)?, self.u32_at(at + 4)?))
    }

    /// Type, count and bytes of the value in the byte order of the block.
    fn encoded(&self, value: &Value) -> Option<(u16, u32, Vec<u8>)> {
        let (kind, bytes) = match value {
            Value::Byte(number) => (TYPE_BYTE, vec![*number]),
            Value::Ascii(text) => (TYPE_ASCII, [text.as_bytes(), &[0]].concat()),
            Value::Short(number) => (TYPE_SHORT, self.u16_bytes(*number).to_vec()),
            Value::Long(number) => (TYPE_LONG, self.u32_bytes(*number).to_vec()),
            Value::Rationals(fractions) => (
                TYPE_RATIONAL,
                fractions
                    .iter()
                    .flat_map(|&(numerator, denominator)| [numerator, denominator])
                    .flat_map(|number| self.u32_bytes(number))
                    .collect(),
            ),
        };
        let count = u32::try_from(bytes.len() / type_size(kind)?).ok()?;
        Some((kind, count, bytes))
    }

    /// The value field of an entry: up to four bytes themselves, else the offset they get at the
    /// end of the block.
    fn value_field(&mut self, bytes: &[u8]) -> Option<[u8; 4]> {
        let mut field = [0; 4];
        match field.get_mut(..bytes.len()) {
            Some(inline) => inline.copy_from_slice(bytes),
            None => field = self.append(bytes).map(|at| self.u32_bytes(at))?,
        }
        Some(field)
    }

    /// Adds `bytes` at the end of the block on a word boundary, as TIFF requires, and returns
    /// their offset. `None` past the 4 GB an offset can address.
    fn append(&mut self, bytes: &[u8]) -> Option<u32> {
        self.data.resize(self.data.len().next_multiple_of(2), 0);
        let at = u32::try_from(self.data.len()).ok()?;
        self.data.extend_from_slice(bytes);
        Some(at)
    }

    fn put(&mut self, at: usize, bytes: &[u8]) -> Option<()> {
        self.data
            .get_mut(at..at.checked_add(bytes.len())?)?
            .copy_from_slice(bytes);
        Some(())
    }

    fn u16_at(&self, at: usize) -> Option<u16> {
        let &[a, b] = self.data.get(at..at.checked_add(2)?)? else {
            return None;
        };
        Some(self.u16_of([a, b]))
    }

    fn u32_at(&self, at: usize) -> Option<u32> {
        let &[a, b, c, d] = self.data.get(at..at.checked_add(4)?)? else {
            return None;
        };
        Some(if self.little_endian {
            u32::from_le_bytes([a, b, c, d])
        } else {
            u32::from_be_bytes([a, b, c, d])
        })
    }

    fn offset_at(&self, at: usize) -> Option<usize> {
        usize::try_from(self.u32_at(at)?).ok()
    }

    fn u16_of(&self, bytes: [u8; 2]) -> u16 {
        if self.little_endian {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        }
    }

    fn u16_bytes(&self, value: u16) -> [u8; 2] {
        if self.little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        }
    }

    fn u32_bytes(&self, value: u32) -> [u8; 4] {
        if self.little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        }
    }
}

fn not_editable() -> CommandError {
    CommandError::new(
        ErrorCode::ExifWriteFailed,
        "The EXIF block is damaged, ambiguous or too large to edit",
    )
}

/// Bytes per value of a TIFF entry type, `None` for an unknown one.
fn type_size(kind: u16) -> Option<usize> {
    match kind {
        TYPE_BYTE | TYPE_ASCII | 6 | 7 => Some(1),
        TYPE_SHORT | 8 => Some(2),
        TYPE_LONG | 9 | 11 | TYPE_IFD => Some(4),
        TYPE_RATIONAL | 10 | 12 => Some(8),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    fn entry(id: u16, kind: u16, count: u32, field: u32) -> [u8; ENTRY_SIZE] {
        entry_in(&ExifBlock::empty(), id, kind, count, field.to_le_bytes())
    }

    fn entry_in(
        order: &ExifBlock,
        id: u16,
        kind: u16,
        count: u32,
        field: [u8; 4],
    ) -> [u8; ENTRY_SIZE] {
        let mut entry = [0; ENTRY_SIZE];
        entry[..2].copy_from_slice(&order.u16_bytes(id));
        entry[2..4].copy_from_slice(&order.u16_bytes(kind));
        entry[4..8].copy_from_slice(&order.u32_bytes(count));
        entry[8..].copy_from_slice(&field);
        entry
    }

    fn directory(entries: &[[u8; ENTRY_SIZE]], link: u32) -> Vec<u8> {
        directory_in(&ExifBlock::empty(), entries, link)
    }

    fn directory_in(order: &ExifBlock, entries: &[[u8; ENTRY_SIZE]], link: u32) -> Vec<u8> {
        let count = u16::try_from(entries.len()).expect("entry count");
        [
            order.u16_bytes(count).as_slice(),
            entries.as_flattened(),
            &order.u32_bytes(link),
        ]
        .concat()
    }

    const HEADER: [u8; 8] = [0x49, 0x49, 42, 0, 8, 0, 0, 0];

    /// Little-endian EXIF block: orientation 6 and an EXIF subdirectory at 38 with 40×20
    /// dimensions, and an empty second directory at 68 standing in for a thumbnail.
    pub(crate) fn sample() -> Vec<u8> {
        [
            HEADER.to_vec(),
            directory(
                &[
                    entry(Tag::ORIENTATION.id, TYPE_SHORT, 1, 6),
                    entry(TAG_EXIF_IFD, TYPE_LONG, 1, 38),
                ],
                68,
            ),
            directory(
                &[
                    entry(Tag::PIXEL_X_DIMENSION.id, TYPE_SHORT, 1, 40),
                    entry(Tag::PIXEL_Y_DIMENSION.id, TYPE_LONG, 1, 20),
                ],
                0,
            ),
            directory(&[], 0),
        ]
        .concat()
    }

    /// EXIF block with a GPS directory at bytes 50..92 whose latitude is three out-of-line
    /// fractions at offset 68. The EXIF subdirectory is at 92, the second directory at 110.
    pub(crate) fn with_gps() -> Vec<u8> {
        [
            HEADER.to_vec(),
            directory(
                &[
                    entry(Tag::ORIENTATION.id, TYPE_SHORT, 1, 6),
                    entry(TAG_GPS_IFD, TYPE_LONG, 1, 50),
                    entry(TAG_EXIF_IFD, TYPE_LONG, 1, 92),
                ],
                110,
            ),
            directory(&[entry(Tag::GPS_LATITUDE.id, TYPE_RATIONAL, 3, 68)], 0),
            [31u32, 1, 0, 1, 0, 1].map(u32::to_le_bytes).concat(),
            directory(&[entry(Tag::PIXEL_X_DIMENSION.id, TYPE_SHORT, 1, 40)], 0),
            directory(&[], 0),
        ]
        .concat()
    }

    /// EXIF block with a JPEG thumbnail: its directory is bytes 26..56, the thumbnail six bytes
    /// from 56, and `trailer` follows.
    pub(crate) fn with_thumbnail(trailer: &[u8]) -> Vec<u8> {
        [
            HEADER.to_vec(),
            directory(&[entry(Tag::ORIENTATION.id, TYPE_SHORT, 1, 6)], 26),
            directory(
                &[
                    entry(TAG_JPEG_INTERCHANGE_FORMAT, TYPE_LONG, 1, 56),
                    entry(TAG_JPEG_INTERCHANGE_FORMAT_LENGTH, TYPE_LONG, 1, 6),
                ],
                0,
            ),
            vec![0xFF, 0xD8, 0x12, 0x34, 0xFF, 0xD9],
            trailer.to_vec(),
        ]
        .concat()
    }

    /// Bytes of `MakerNote` in [`camera`], a directory whose text is addressed from the start of
    /// the block.
    pub(crate) const MAKER_NOTE: Range<usize> = 158..184;
    pub(crate) const THUMBNAIL: Range<usize> = 214..220;

    /// Camera block: both resolution fields share one fraction, the artist is in Windows-1251.
    pub(crate) fn camera(little_endian: bool) -> Vec<u8> {
        let order = ExifBlock {
            data: Vec::new(),
            little_endian,
        };
        let entry = |id, kind, count, at| entry_in(&order, id, kind, count, order.u32_bytes(at));
        let mark: &[u8] = if little_endian { b"II" } else { b"MM" };
        let mut orientation = [0; 4];
        orientation[..2].copy_from_slice(&order.u16_bytes(6));
        [
            [mark, &order.u16_bytes(42), &order.u32_bytes(8)].concat(),
            directory_in(
                &order,
                &[
                    entry(0x010F, TYPE_ASCII, 6, 86),
                    entry_in(&order, Tag::ORIENTATION.id, TYPE_SHORT, 1, orientation),
                    entry(Tag::X_RESOLUTION.id, TYPE_RATIONAL, 1, 92),
                    entry(Tag::Y_RESOLUTION.id, TYPE_RATIONAL, 1, 92),
                    entry(Tag::ARTIST.id, TYPE_ASCII, 7, 100),
                    entry(TAG_EXIF_IFD, TYPE_LONG, 1, 108),
                ],
                184,
            ),
            b"Canon\0".to_vec(),
            [72, 1].map(|number| order.u32_bytes(number)).concat(),
            b"\xC8\xE2\xE0\xED\xEE\xE2\0\0".to_vec(),
            directory_in(
                &order,
                &[
                    entry(Tag::DATE_TIME_ORIGINAL.id, TYPE_ASCII, 20, 138),
                    entry(0x927C, 7, 26, 158),
                ],
                0,
            ),
            b"2003:12:14 12:01:44\0".to_vec(),
            directory_in(&order, &[entry(6, TYPE_ASCII, 8, 176)], 0),
            b"IMG:S40\0".to_vec(),
            directory_in(
                &order,
                &[
                    entry(TAG_JPEG_INTERCHANGE_FORMAT, TYPE_LONG, 1, 214),
                    entry(TAG_JPEG_INTERCHANGE_FORMAT_LENGTH, TYPE_LONG, 1, 6),
                ],
                0,
            ),
            vec![0xFF, 0xD8, 0x12, 0x34, 0xFF, 0xD9],
        ]
        .concat()
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::{MAKER_NOTE, THUMBNAIL, camera, sample, with_gps, with_thumbnail};
    use super::*;
    use exif::{Context, In};
    use proptest::prelude::*;

    fn parsed(data: Vec<u8>) -> ExifBlock {
        ExifBlock::parse(data).expect("block")
    }

    /// The field as an independent reader sees it.
    fn stored(block: &ExifBlock, tag: Tag) -> Option<Value> {
        let context = match tag.directory {
            Directory::Main => Context::Tiff,
            Directory::Exif => Context::Exif,
            Directory::Gps => Context::Gps,
        };
        let exif = exif::Reader::new()
            .read_raw(block.as_bytes().to_vec())
            .expect("readable block");
        let field = exif.get_field(exif::Tag(context, tag.id), In::PRIMARY)?;
        Some(match &field.value {
            exif::Value::Ascii(parts) => {
                Value::Ascii(String::from_utf8_lossy(&parts.join(&0)).into_owned())
            }
            exif::Value::Byte(numbers) => Value::Byte(numbers[0]),
            exif::Value::Short(numbers) => Value::Short(numbers[0]),
            exif::Value::Rational(fractions) => Value::Rationals(
                fractions
                    .iter()
                    .map(|fraction| (fraction.num, fraction.denom))
                    .collect(),
            ),
            other => panic!("unexpected value {other:?}"),
        })
    }

    /// At the end of the block the thumbnail is cut off, in the middle it is zeroed so that later
    /// offsets stay valid.
    #[test]
    fn dropping_the_thumbnail_erases_its_directory_and_bytes() {
        let mut tail = parsed(with_thumbnail(&[]));
        tail.drop_thumbnail().expect("drop thumbnail");
        let tail = tail.into_bytes();
        assert_eq!(tail.len(), 56);
        assert!(tail[26..].iter().all(|&byte| byte == 0));

        let mut middle = parsed(with_thumbnail(&[7, 7]));
        middle.drop_thumbnail().expect("drop thumbnail");
        assert_eq!(middle.u32_at(8 + 2 + ENTRY_SIZE), Some(0));
        let middle = middle.into_bytes();
        assert_eq!(middle.len(), 64);
        assert!(middle[26..62].iter().all(|&byte| byte == 0));
        assert_eq!(middle[62..], [7, 7]);
    }

    #[test]
    fn dropping_the_thumbnail_keeps_a_value_it_shares_with_the_photo() {
        for little_endian in [true, false] {
            let original = camera(little_endian);
            let mut shared = original.clone();
            // The thumbnail's own `Make` takes the place of its JPEG offset.
            let make: [u8; ENTRY_SIZE] = original[10..10 + ENTRY_SIZE].try_into().expect("entry");
            shared[186..186 + ENTRY_SIZE].copy_from_slice(&make);
            let mut block = parsed(shared);

            block.drop_thumbnail().expect("drop thumbnail");

            assert_eq!(block.as_bytes()[..80], original[..80]);
            assert_eq!(block.as_bytes()[86..184], original[86..184]);
            assert!(block.as_bytes()[184..214].iter().all(|&byte| byte == 0));
        }
    }

    #[test]
    fn dropping_the_thumbnail_cuts_off_no_value_of_the_photo() {
        let mut data = camera(true);
        // The artist moves into the last bytes of the block, which the thumbnail also claims.
        let artist = 8 + 2 + 4 * ENTRY_SIZE;
        data[artist + 4..artist + 8].copy_from_slice(&5u32.to_le_bytes());
        data[artist + 8..artist + 12].copy_from_slice(&215u32.to_le_bytes());
        let mut block = parsed(data.clone());

        block.drop_thumbnail().expect("drop thumbnail");

        assert_eq!(block.as_bytes()[214..], [&[0], &data[215..220]].concat());
    }

    #[test]
    fn dropping_gps_erases_the_directory_and_keeps_the_other_entries() {
        let mut block = parsed(with_gps());
        block.drop_gps().expect("drop gps");

        assert!(block.as_bytes()[50..92].iter().all(|&byte| byte == 0));
        assert_eq!(block.short(Tag::ORIENTATION), Some(6));
        assert_eq!(block.u16_at(8), Some(2));
        assert_eq!(block.offset_of(Directory::Gps), Some(0));
        assert_eq!(block.offset_of(Directory::Exif), Some(92));
        assert_eq!(block.u32_at(8 + 2 + 2 * ENTRY_SIZE), Some(110));
    }

    #[test]
    fn pixel_dimensions_follow_the_new_frame_in_both_entry_types() {
        let mut block = parsed(sample());
        block.set_pixel_dimensions(320, 70000).expect("dimensions");

        let x = block.field(Tag::PIXEL_X_DIMENSION).expect("x entry");
        let y = block.field(Tag::PIXEL_Y_DIMENSION).expect("y entry");
        assert_eq!(block.u16_at(x + 8), Some(320));
        assert_eq!(block.u32_at(y + 8), Some(70000));
    }

    #[test]
    fn the_resolution_of_a_block_is_read_and_rewritten_in_place() {
        let resolution =
            Resolution::new((204, 1), (98, 1), crate::resolution::UNIT_INCH).expect("resolution");
        let turned = resolution.turned(crate::utils::Orientation::from_exif(6));
        let mut block = ExifBlock::empty();
        block.set_resolution(resolution).expect("new fields");
        let length = block.as_bytes().len();

        assert_eq!(block.resolution(), Some(resolution));
        block.set_resolution(turned).expect("set resolution");
        assert_eq!(block.resolution(), Some(turned));
        assert_eq!(turned.x(), (98, 1));
        assert_eq!(block.as_bytes().len(), length);
    }

    #[test]
    fn a_value_shared_by_two_fields_changes_for_one() {
        for little_endian in [true, false] {
            let mut block = parsed(camera(little_endian));

            block
                .set(&[(Tag::X_RESOLUTION, Value::Rationals(vec![(300, 1)]))])
                .expect("set resolution");

            let fraction = |tag| stored(&block, tag).expect("resolution");
            assert_eq!(
                fraction(Tag::X_RESOLUTION),
                Value::Rationals(vec![(300, 1)])
            );
            assert_eq!(fraction(Tag::Y_RESOLUTION), Value::Rationals(vec![(72, 1)]));
        }
    }

    #[test]
    fn a_directory_left_without_entries_goes_with_its_pointer() {
        let mut block = parsed(with_gps());

        block.remove(&[Tag::GPS_LATITUDE]).expect("remove latitude");

        assert_eq!(block.pointer_to(Directory::Gps), Some(None));
        assert!(block.as_bytes()[50..92].iter().all(|&byte| byte == 0));
        assert_eq!(block.offset_of(Directory::Exif), Some(92));
    }

    #[test]
    fn several_entries_of_one_field_become_one() {
        let mut doubled = camera(true);
        let y_resolution = 8 + 2 + 3 * ENTRY_SIZE;
        doubled[y_resolution..y_resolution + 2]
            .copy_from_slice(&Tag::X_RESOLUTION.id.to_le_bytes());
        let mut block = parsed(doubled);

        block
            .set(&[(Tag::X_RESOLUTION, Value::Rationals(vec![(300, 1)]))])
            .expect("set resolution");

        let main = block.main_directory().expect("main directory");
        assert_eq!(block.entries(main, Tag::X_RESOLUTION.id).count(), 1);
        assert_eq!(
            stored(&block, Tag::X_RESOLUTION),
            Some(Value::Rationals(vec![(300, 1)]))
        );
    }

    #[test]
    fn repeated_edits_of_a_caption_do_not_pile_up() {
        let mut block = parsed(camera(true));
        let mut caption = |length: usize| {
            block
                .set(&[(Tag::IMAGE_DESCRIPTION, Value::Ascii("a".repeat(length)))])
                .expect("set caption");
            block.as_bytes().len()
        };
        caption(30);
        let settled = caption(60);

        for _ in 0..50 {
            caption(30);
            assert_eq!(caption(60), settled);
        }
    }

    const EDITED: [Tag; 8] = [
        Tag::IMAGE_DESCRIPTION,
        Tag::ARTIST,
        Tag::DATE_TIME_ORIGINAL,
        Tag::GPS_LATITUDE_REF,
        Tag::ORIENTATION,
        Tag::GPS_ALTITUDE_REF,
        Tag::X_RESOLUTION,
        Tag::GPS_LATITUDE,
    ];

    /// Index into [`EDITED`] with the value its field takes, `None` to remove it.
    fn edit() -> impl Strategy<Value = (usize, Option<Value>)> {
        let value = (0..EDITED.len()).prop_flat_map(|index| {
            let value = match index {
                0..4 => "[a-z ]{0,40}".prop_map(Value::Ascii).boxed(),
                4 => any::<u16>().prop_map(Value::Short).boxed(),
                5 => any::<u8>().prop_map(Value::Byte).boxed(),
                _ => prop::collection::vec(any::<(u32, u32)>(), 1..4)
                    .prop_map(Value::Rationals)
                    .boxed(),
            };
            (Just(index), prop::option::weighted(0.8, value))
        });
        value.boxed()
    }

    fn apply(block: &mut ExifBlock, index: usize, value: Option<Value>) -> CommandResult<()> {
        match value {
            Some(value) => block.set(&[(EDITED[index], value)]),
            None => block.remove(&[EDITED[index]]),
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            failure_persistence: None,
            ..ProptestConfig::default()
        })]

        #[test]
        fn edits_read_back_and_leave_the_rest_where_it_was(
            little_endian in any::<bool>(),
            edits in prop::collection::vec(edit(), 1..20),
        ) {
            let original = camera(little_endian);
            let mut block = parsed(original.clone());
            let mut expected: [Option<Option<Value>>; EDITED.len()] = Default::default();

            for (index, value) in edits {
                apply(&mut block, index, value.clone()).expect("edit");
                expected[index] = Some(value);
            }

            for (tag, expected) in EDITED.into_iter().zip(expected) {
                let before = || stored(&parsed(original.clone()), tag);
                prop_assert_eq!(stored(&block, tag), expected.unwrap_or_else(before), "{:?}", tag);
            }
            prop_assert_eq!(&block.as_bytes()[MAKER_NOTE], &original[MAKER_NOTE]);
            prop_assert_eq!(&block.as_bytes()[THUMBNAIL], &original[THUMBNAIL]);
            let link = block.entries_end(block.main_directory().expect("main")).expect("link");
            prop_assert_eq!(block.offset_at(link), Some(184), "the next directory stays linked");
            prop_assert_eq!(
                stored(&block, Tag::Y_RESOLUTION),
                Some(Value::Rationals(vec![(72, 1)]))
            );
        }

        #[test]
        fn a_damaged_block_does_not_panic(
            little_endian in any::<bool>(),
            damage in prop::collection::vec((8usize..220, any::<u8>()), 0..12),
            length in 0usize..=220,
            edits in prop::collection::vec(edit(), 1..6),
        ) {
            let mut data = camera(little_endian);
            for (at, byte) in damage {
                data[at] = byte;
            }
            data.truncate(length);
            if let Ok(mut block) = ExifBlock::parse(data) {
                let _ = block.resolution();
                for (index, value) in edits {
                    let _ = apply(&mut block, index, value);
                }
                let _ = block.set_pixel_dimensions(320, 240);
                let _ = block.drop_thumbnail();
                let _ = block.drop_gps();
            }
        }
    }
}
