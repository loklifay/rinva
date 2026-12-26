//! EXIF block and XMP packet of HEIF and AVIF (items of the `meta` box) and JPEG XL (`Exif` and
//! `xml ` boxes), the containers the viewer decodes with its own codecs.

use crate::bmff::{Boxes, read_header};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};

/// Largest `meta` box or metadata item read. Both lengths come from the file, while a photo's item
/// tables and EXIF take kilobytes.
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;

/// Top-level boxes inspected before `meta`, which follows `ftyp` in practice. The cap stops a walk
/// over a corrupt file.
const MAX_TOP_LEVEL_BOXES: usize = 64;

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Embedded {
    /// TIFF header and directories, as image decoders return EXIF.
    pub(crate) exif: Option<Vec<u8>>,
    pub(crate) xmp: Option<String>,
}

/// The first EXIF and XMP items of a HEIF or AVIF file. Compressed, protected and external items
/// are skipped.
pub(crate) fn heif(path: &str) -> Embedded {
    File::open(path)
        .ok()
        .and_then(|file| heif_from(&mut BufReader::new(file)))
        .unwrap_or_default()
}

fn heif_from(reader: &mut (impl Read + Seek)) -> Option<Embedded> {
    let meta = top_level_meta(reader)?;
    let (mut items, mut locations, mut item_data) = (Vec::new(), Vec::new(), None);
    for (kind, content) in Boxes(meta.get(4..)?) {
        match &kind {
            b"iinf" => items = metadata_items(content).unwrap_or_default(),
            b"iloc" => locations = item_locations(content).unwrap_or_default(),
            b"idat" => item_data = Some(content),
            _ => {}
        }
    }

    let mut embedded = Embedded::default();
    for (id, kind) in items {
        let Some(location) = locations.iter().find(|location| location.id == id) else {
            continue;
        };
        match kind {
            ItemKind::Exif if embedded.exif.is_none() => {
                embedded.exif = location.read(reader, item_data).and_then(|item| {
                    let (offset, payload) = item.split_first_chunk::<4>()?;
                    tiff_block(payload, u32::from_be_bytes(*offset))
                });
            }
            ItemKind::Xmp if embedded.xmp.is_none() => {
                embedded.xmp = location.read(reader, item_data).and_then(packet_text);
            }
            ItemKind::Exif | ItemKind::Xmp => {}
        }
    }
    Some(embedded)
}

/// [`jxl`] of the file at `path`, nothing if `jxl-oxide` cannot open it.
pub(crate) fn jxl_file(path: &str) -> Embedded {
    jxl_with_boxes(path)
        .map(|decoder| jxl(decoder.image()))
        .unwrap_or_default()
}

/// Decoder of the JPEG XL at `path` read as far as its EXIF and XMP boxes, which may follow the
/// last frame.
pub(crate) fn jxl_with_boxes(path: &str) -> Option<jxl_oxide::integration::JxlDecoder<File>> {
    let mut decoder = jxl_oxide::integration::JxlDecoder::new(File::open(path).ok()?).ok()?;
    decoder.load_aux_boxes().ok()?;
    Some(decoder)
}

/// Whether the JPEG XL at `path` has an EXIF box, a damaged one included. A file that does not
/// open may have one.
pub(crate) fn jxl_holds_exif(path: &str) -> bool {
    use jxl_oxide::AuxBoxData;

    jxl_with_boxes(path).is_none_or(|decoder| {
        !matches!(
            decoder.image().aux_boxes().first_exif(),
            Ok(AuxBoxData::NotFound)
        )
    })
}

/// EXIF and XMP boxes of a JPEG XL container already read by `jxl-oxide`. A bare codestream has
/// neither.
pub(crate) fn jxl(image: &jxl_oxide::JxlImage) -> Embedded {
    use jxl_oxide::AuxBoxData;

    let boxes = image.aux_boxes();
    let exif = match boxes.first_exif() {
        Ok(AuxBoxData::Data(exif)) => tiff_block(exif.payload(), exif.tiff_header_offset()),
        _ => None,
    };
    let xmp = match boxes.first_xml() {
        AuxBoxData::Data(packet) => packet_text(packet.to_vec()),
        _ => None,
    };
    Embedded { exif, xmp }
}

/// The TIFF block of an EXIF item, box or chunk, which starts `offset` bytes into `payload`. Some
/// writers keep the `Exif\0\0` marker of a JPEG segment before it and count the offset from there.
pub(crate) fn tiff_block(payload: &[u8], offset: u32) -> Option<Vec<u8>> {
    let block = payload.get(usize::try_from(offset).ok()?..)?;
    let block = block.strip_prefix(b"Exif\0\0").unwrap_or(block);
    matches!(block.get(..4)?, [0x49, 0x49, 42, 0] | [0x4D, 0x4D, 0, 42]).then(|| block.to_vec())
}

fn packet_text(bytes: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(bytes).ok()?;
    let packet = text.trim_end_matches('\0');
    (!packet.trim().is_empty()).then(|| packet.to_string())
}

/// Content of the top-level `meta` box.
fn top_level_meta(reader: &mut (impl Read + Seek)) -> Option<Vec<u8>> {
    for _ in 0..MAX_TOP_LEVEL_BOXES {
        // A box running to the end of the file is the last one.
        let (kind, length) = read_header(reader)?;
        let length = length?;
        if &kind == b"meta" {
            if length > MAX_READ_BYTES {
                return None;
            }
            let mut content = vec![0u8; usize::try_from(length).ok()?];
            reader.read_exact(&mut content).ok()?;
            return Some(content);
        }
        reader
            .seek(SeekFrom::Current(i64::try_from(length).ok()?))
            .ok()?;
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ItemKind {
    Exif,
    Xmp,
}

/// EXIF and XMP entries of `iinf`. Entries before version 2 have no item type and are skipped.
fn metadata_items(content: &[u8]) -> Option<Vec<(u32, ItemKind)>> {
    let mut bytes = Bytes(content);
    let version = bytes.u8()?;
    bytes.take(3)?;
    bytes.take(if version == 0 { 2 } else { 4 })?;
    Some(
        Boxes(bytes.0)
            .filter(|(kind, _)| kind == b"infe")
            .filter_map(|(_, entry)| metadata_item(entry))
            .collect(),
    )
}

fn metadata_item(entry: &[u8]) -> Option<(u32, ItemKind)> {
    let mut bytes = Bytes(entry);
    let version = bytes.u8()?;
    bytes.take(3)?;
    let id = match version {
        2 => u32::from(bytes.u16()?),
        3 => bytes.u32()?,
        _ => return None,
    };
    if bytes.u16()? != 0 {
        return None;
    }
    let kind = bytes.take(4)?;
    let _name = bytes.c_string()?;
    match kind {
        b"Exif" => Some((id, ItemKind::Exif)),
        b"mime" => {
            let content_type = bytes.c_string()?;
            let encoding = bytes.c_string().unwrap_or_default();
            (content_type == b"application/rdf+xml" && encoding.is_empty())
                .then_some((id, ItemKind::Xmp))
        }
        _ => None,
    }
}

/// Where an item's bytes are: extents in the file (construction method 0) or in `idat` (1).
struct Location {
    id: u32,
    in_item_data: bool,
    base_offset: u64,
    extents: Vec<(u64, u64)>,
}

impl Location {
    fn read(&self, reader: &mut (impl Read + Seek), item_data: Option<&[u8]>) -> Option<Vec<u8>> {
        let total = self
            .extents
            .iter()
            .try_fold(0u64, |total, &(_, length)| total.checked_add(length))?;
        if total > MAX_READ_BYTES {
            return None;
        }
        let mut item = Vec::with_capacity(usize::try_from(total).ok()?);
        for &(offset, length) in &self.extents {
            let start = self.base_offset.checked_add(offset)?;
            if self.in_item_data {
                let start = usize::try_from(start).ok()?;
                let end = start.checked_add(usize::try_from(length).ok()?)?;
                item.extend_from_slice(item_data?.get(start..end)?);
            } else {
                reader.seek(SeekFrom::Start(start)).ok()?;
                let before = item.len();
                reader.by_ref().take(length).read_to_end(&mut item).ok()?;
                if item.len() - before != usize::try_from(length).ok()? {
                    return None;
                }
            }
        }
        Some(item)
    }
}

/// Entries of `iloc` that can be read: in this file, with every extent length known (a zero length
/// means "to the end of the file").
fn item_locations(content: &[u8]) -> Option<Vec<Location>> {
    let mut bytes = Bytes(content);
    let version = bytes.u8()?;
    bytes.take(3)?;
    let sizes = bytes.u8()?;
    let (offset_size, length_size) = (sizes >> 4, sizes & 0x0F);
    let sizes = bytes.u8()?;
    let base_offset_size = sizes >> 4;
    let index_size = if version == 0 { 0 } else { sizes & 0x0F };
    let count = if version < 2 {
        u32::from(bytes.u16()?)
    } else {
        bytes.u32()?
    };

    let mut locations = Vec::new();
    for _ in 0..count {
        let id = if version < 2 {
            u32::from(bytes.u16()?)
        } else {
            bytes.u32()?
        };
        let construction_method = if version == 0 {
            0
        } else {
            bytes.u16()? & 0x000F
        };
        let data_reference = bytes.u16()?;
        let base_offset = bytes.sized(base_offset_size)?;
        let extent_count = bytes.u16()?;
        let mut extents = Vec::new();
        for _ in 0..extent_count {
            bytes.sized(index_size)?;
            extents.push((bytes.sized(offset_size)?, bytes.sized(length_size)?));
        }
        if data_reference == 0
            && construction_method <= 1
            && !extents.is_empty()
            && extents.iter().all(|&(_, length)| length > 0)
        {
            locations.push(Location {
                id,
                in_item_data: construction_method == 1,
                base_offset,
                extents,
            });
        }
    }
    Some(locations)
}

/// Big-endian reader over a box's content.
struct Bytes<'a>(&'a [u8]);

impl<'a> Bytes<'a> {
    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.0.split_at_checked(count)?;
        self.0 = rest;
        Some(head)
    }

    fn u8(&mut self) -> Option<u8> {
        Some(*self.take(1)?.first()?)
    }

    fn u16(&mut self) -> Option<u16> {
        Some(u16::from_be_bytes(*self.take(2)?.first_chunk()?))
    }

    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_be_bytes(*self.take(4)?.first_chunk()?))
    }

    fn u64(&mut self) -> Option<u64> {
        Some(u64::from_be_bytes(*self.take(8)?.first_chunk()?))
    }

    /// A field of `size` bytes as `iloc` declares it: 0, 4 or 8.
    fn sized(&mut self, size: u8) -> Option<u64> {
        match size {
            0 => Some(0),
            4 => self.u32().map(u64::from),
            8 => self.u64(),
            _ => None,
        }
    }

    /// A NUL-terminated string without the NUL.
    fn c_string(&mut self) -> Option<&'a [u8]> {
        let end = self.0.iter().position(|&byte| byte == 0)?;
        let text = self.take(end)?;
        self.take(1)?;
        Some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const TIFF: &[u8] = &[0x4D, 0x4D, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0];
    const PACKET: &str = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"/>";

    fn boxed(kind: &[u8; 4], content: &[u8]) -> Vec<u8> {
        let mut bytes = u32::try_from(content.len() + 8)
            .expect("box length")
            .to_be_bytes()
            .to_vec();
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(content);
        bytes
    }

    fn full_box(kind: &[u8; 4], version: u8, content: &[u8]) -> Vec<u8> {
        let mut body = vec![version, 0, 0, 0];
        body.extend_from_slice(content);
        boxed(kind, &body)
    }

    fn item_info(id: u16, kind: &[u8; 4], name: &[u8], content_type: &[u8]) -> Vec<u8> {
        let mut entry = id.to_be_bytes().to_vec();
        entry.extend_from_slice(&[0, 0]);
        entry.extend_from_slice(kind);
        entry.extend_from_slice(name);
        entry.extend_from_slice(content_type);
        full_box(b"infe", 2, &entry)
    }

    /// A HEIF laid out as `libheif` writes it: `ftyp`, `meta`, then `mdat` with the EXIF
    /// item and the XMP packet, which `xmp_in_item_data` moves to `idat`.
    fn heif_file(brand: &[u8; 4], xmp_in_item_data: bool) -> Vec<u8> {
        let mut exif_item = 6u32.to_be_bytes().to_vec();
        exif_item.extend_from_slice(b"Exif\0\0");
        exif_item.extend_from_slice(TIFF);

        let mut ftyp = brand.to_vec();
        ftyp.extend_from_slice(&[0, 0, 0, 0]);
        ftyp.extend_from_slice(brand);
        ftyp.extend_from_slice(b"mif1");
        let ftyp = boxed(b"ftyp", &ftyp);

        let mut infos = 3u16.to_be_bytes().to_vec();
        infos.extend(item_info(1, b"hvc1", b"Item\0", b""));
        infos.extend(item_info(2, b"Exif", b"\0", b""));
        infos.extend(item_info(3, b"mime", b"Item\0", b"application/rdf+xml\0"));
        let iinf = full_box(b"iinf", 0, &infos);

        // Four-byte offsets and lengths, no base offset, one extent per entry.
        let iloc = |mdat_start: usize| {
            let mut table = vec![0x44, 0x00];
            table.extend_from_slice(&2u16.to_be_bytes());
            let xmp = if xmp_in_item_data {
                (1, 0)
            } else {
                (0, mdat_start + exif_item.len())
            };
            for (id, method, offset, length) in [
                (2u16, 0u16, mdat_start, exif_item.len()),
                (3, xmp.0, xmp.1, PACKET.len()),
            ] {
                table.extend_from_slice(&id.to_be_bytes());
                table.extend_from_slice(&method.to_be_bytes());
                table.extend_from_slice(&[0, 0, 0, 1]);
                for value in [offset, length] {
                    let value = u32::try_from(value).expect("iloc field");
                    table.extend_from_slice(&value.to_be_bytes());
                }
            }
            full_box(b"iloc", 1, &table)
        };
        let idat = if xmp_in_item_data {
            boxed(b"idat", PACKET.as_bytes())
        } else {
            Vec::new()
        };
        let handler = [&[0; 4], b"pict".as_slice(), &[0; 13]].concat();
        let meta = |mdat_start: usize| {
            let mut content = full_box(b"hdlr", 0, &handler);
            content.extend(&iinf);
            content.extend(iloc(mdat_start));
            content.extend(&idat);
            full_box(b"meta", 0, &content)
        };
        let mdat_start = ftyp.len() + meta(0).len() + 8;

        let mut mdat = exif_item.clone();
        if !xmp_in_item_data {
            mdat.extend_from_slice(PACKET.as_bytes());
        }
        let mut file = ftyp.clone();
        file.extend(meta(mdat_start));
        file.extend(boxed(b"mdat", &mdat));
        file
    }

    #[test]
    fn heif_and_avif_items_are_found_in_the_file_and_in_item_data() {
        for brand in [b"heic", b"avif"] {
            for xmp_in_item_data in [false, true] {
                let file = heif_file(brand, xmp_in_item_data);

                let embedded = heif_from(&mut Cursor::new(file)).expect("meta box");

                assert_eq!(
                    embedded,
                    Embedded {
                        exif: Some(TIFF.to_vec()),
                        xmp: Some(PACKET.to_string()),
                    }
                );
            }
        }
    }

    /// The XMP item follows the EXIF item, so its offset moves when the EXIF grows.
    #[test]
    fn a_date_written_into_a_heif_keeps_its_other_items() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("photo.heic").to_string_lossy().to_string();
        std::fs::write(&path, heif_file(b"heic", false)).expect("write heif");
        let date = crate::date_taken::parse_exif("2024:01:15 10:30:00").expect("date");

        crate::date_taken::write(&path, date).expect("write date");

        assert_eq!(crate::date_taken::read(&path), Some(date));
        let embedded = heif(&path);
        assert!(embedded.exif.is_some_and(|exif| exif.len() > TIFF.len()));
        assert_eq!(embedded.xmp.as_deref(), Some(PACKET));
    }

    #[test]
    fn a_truncated_heif_file_does_not_panic() {
        let file = heif_file(b"heic", false);
        for length in 0..file.len() {
            let _ = heif_from(&mut Cursor::new(&file[..length]));
        }
    }

    #[test]
    fn an_exif_payload_without_a_tiff_header_is_not_exif() {
        assert_eq!(tiff_block(TIFF, 0), Some(TIFF.to_vec()));
        assert_eq!(tiff_block(b"Exif\0\0MM\0*", 0), Some(b"MM\0*".to_vec()));
        assert_eq!(tiff_block(TIFF, 2), None);
        assert_eq!(tiff_block(TIFF, u32::MAX), None);
    }
}
