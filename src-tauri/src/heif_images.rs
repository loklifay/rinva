//! Images of HEIF and AVIF files from box headers: items in `meta` and tracks in `moov`.
//! Thumbnails, auxiliary planes and grid tiles are not counted.

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Read};

/// `meta` and `moov` are read whole: they hold item and sample tables, not pixels.
const MAX_TABLE_BYTES: u64 = 16 * 1024 * 1024;

/// Item types that code a picture, directly or derived from other items.
const IMAGE_ITEMS: [&[u8; 4]; 11] = [
    b"hvc1", b"av01", b"avc1", b"vvc1", b"jpeg", b"j2k1", b"unci", b"grid", b"iovl", b"iden",
    b"tmap",
];

/// Track handlers of picture sequences. `auxv` (alpha or depth of a sequence) is not one.
const PICTURE_TRACKS: [&[u8; 4]; 2] = [b"pict", b"vide"];

/// What a HEIF or AVIF file stores.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StoredImages {
    /// Master images or frames of the longest picture track, whichever is more, at least one.
    pub(crate) count: u32,
    /// The count comes from a picture track, whose frames the system codec does not hand out.
    pub(crate) sequence: bool,
}

/// A file that is not ISOBMFF, or is cut before its tables, stores one image.
pub(crate) fn stored_images(path: &str) -> CommandResult<StoredImages> {
    let mut reader = BufReader::new(File::open(path).context("Failed to open file")?);
    let mut items = 0u32;
    let mut frames = 0u32;
    let mut first = true;

    while let Some((kind, length)) = next_top_box(&mut reader)? {
        if first && kind != *b"ftyp" {
            break;
        }
        first = false;

        match &kind {
            b"meta" | b"moov" => {
                let Some(length) = length.filter(|&length| length <= MAX_TABLE_BYTES) else {
                    return Err(CommandError::new(
                        ErrorCode::DecodeFailed,
                        format!(
                            "The {} box of {path} is too large to inspect",
                            kind.escape_ascii()
                        ),
                    ));
                };
                let mut body = Vec::new();
                let read = (&mut reader)
                    .take(length)
                    .read_to_end(&mut body)
                    .context("Failed to read file")?;
                if read as u64 != length {
                    break;
                }
                if &kind == b"meta" {
                    items = items.max(master_items(&body));
                } else {
                    frames = frames.max(track_frames(&body));
                }
            }
            _ => match length.and_then(|length| i64::try_from(length).ok()) {
                Some(length) => reader
                    .seek_relative(length)
                    .context("Failed to read file")?,
                None => break,
            },
        }
    }
    Ok(StoredImages {
        count: items.max(frames).max(1),
        sequence: frames > items.max(1),
    })
}

/// Type and body length of the next top-level box, `None` length for a box that runs to the end
/// of the file. `None` at the end of the file or at a header that does not fit.
fn next_top_box(reader: &mut BufReader<File>) -> CommandResult<Option<([u8; 4], Option<u64>)>> {
    let mut header = [0u8; 8];
    if reader.read_exact(&mut header).is_err() {
        return Ok(None);
    }
    let [s0, s1, s2, s3, k0, k1, k2, k3] = header;
    let kind = [k0, k1, k2, k3];
    let length = match u32::from_be_bytes([s0, s1, s2, s3]) {
        0 => None,
        1 => {
            let mut large = [0u8; 8];
            if reader.read_exact(&mut large).is_err() {
                return Ok(None);
            }
            match u64::from_be_bytes(large).checked_sub(16) {
                Some(length) => Some(length),
                None => return Ok(None),
            }
        }
        size => match u64::from(size).checked_sub(8) {
            Some(length) => Some(length),
            None => return Ok(None),
        },
    };
    Ok(Some((kind, length)))
}

/// Child boxes of a payload as type and body. Stops at the first one that does not fit.
struct Boxes<'a>(&'a [u8]);

impl<'a> Iterator for Boxes<'a> {
    type Item = ([u8; 4], &'a [u8]);

    fn next(&mut self) -> Option<Self::Item> {
        let (&[s0, s1, s2, s3, k0, k1, k2, k3], rest) = self.0.split_first_chunk::<8>()?;
        let (length, rest) = match u32::from_be_bytes([s0, s1, s2, s3]) {
            0 => (rest.len(), rest),
            1 => {
                let (large, rest) = be_u64(rest)?;
                (usize::try_from(large.checked_sub(16)?).ok()?, rest)
            }
            size => (usize::try_from(size.checked_sub(8)?).ok()?, rest),
        };
        let (body, rest) = rest.split_at_checked(length)?;
        self.0 = rest;
        Some(([k0, k1, k2, k3], body))
    }
}

fn child<'a>(body: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    Boxes(body)
        .find(|(found, _)| found == kind)
        .map(|(_, body)| body)
}

/// Version and flags of a full box, and the rest of its body.
fn full_box(body: &[u8]) -> Option<(u8, u32, &[u8])> {
    let (&[version, f0, f1, f2], rest) = body.split_first_chunk::<4>()?;
    Some((version, u32::from_be_bytes([0, f0, f1, f2]), rest))
}

fn be_u16(bytes: &[u8]) -> Option<(u16, &[u8])> {
    let (value, rest) = bytes.split_first_chunk::<2>()?;
    Some((u16::from_be_bytes(*value), rest))
}

fn be_u32(bytes: &[u8]) -> Option<(u32, &[u8])> {
    let (value, rest) = bytes.split_first_chunk::<4>()?;
    Some((u32::from_be_bytes(*value), rest))
}

fn be_u64(bytes: &[u8]) -> Option<(u64, &[u8])> {
    let (value, rest) = bytes.split_first_chunk::<8>()?;
    Some((u64::from_be_bytes(*value), rest))
}

/// An item id, 16 bits wide in version 0 boxes and 32 bits otherwise.
fn item_id(bytes: &[u8], wide: bool) -> Option<(u32, &[u8])> {
    if wide {
        be_u32(bytes)
    } else {
        be_u16(bytes).map(|(id, rest)| (u32::from(id), rest))
    }
}

struct Item {
    id: u32,
    kind: [u8; 4],
    hidden: bool,
}

/// Visible picture items that no other image takes as its thumbnail, auxiliary plane or input.
fn master_items(meta: &[u8]) -> u32 {
    let Some((_, _, children)) = full_box(meta) else {
        return 0;
    };
    let items = child(children, b"iinf").map(item_infos).unwrap_or_default();
    let serving = child(children, b"iref")
        .map(serving_items)
        .unwrap_or_default();
    let masters = items
        .iter()
        .filter(|item| {
            IMAGE_ITEMS.contains(&&item.kind) && !item.hidden && !serving.contains(&item.id)
        })
        .count();
    u32::try_from(masters).unwrap_or(u32::MAX)
}

fn item_infos(iinf: &[u8]) -> Vec<Item> {
    let Some((version, _, rest)) = full_box(iinf) else {
        return Vec::new();
    };
    let entries = if version == 0 {
        be_u16(rest).map(|(_, entries)| entries)
    } else {
        be_u32(rest).map(|(_, entries)| entries)
    };
    let Some(entries) = entries else {
        return Vec::new();
    };
    Boxes(entries)
        .filter(|(kind, _)| kind == b"infe")
        .filter_map(|(_, infe)| item_info(infe))
        .collect()
}

/// Versions 0 and 1 of `infe` carry no item type and predate image items.
fn item_info(infe: &[u8]) -> Option<Item> {
    let (version, flags, rest) = full_box(infe)?;
    if version < 2 {
        return None;
    }
    let (id, rest) = item_id(rest, version > 2)?;
    let (_protection, rest) = be_u16(rest)?;
    let (kind, _) = rest.split_first_chunk::<4>()?;
    Some(Item {
        id,
        kind: *kind,
        hidden: flags & 1 != 0,
    })
}

/// Thumbnails and auxiliary images point from themselves (`thmb`, `auxl`), a derived image points
/// to its inputs (`dimg`).
fn serving_items(iref: &[u8]) -> HashSet<u32> {
    let mut serving = HashSet::new();
    let Some((version, _, references)) = full_box(iref) else {
        return serving;
    };
    let wide = version != 0;
    for (kind, body) in Boxes(references) {
        let Some((from, rest)) = item_id(body, wide) else {
            continue;
        };
        let Some((count, mut rest)) = be_u16(rest) else {
            continue;
        };
        match &kind {
            b"thmb" | b"auxl" => {
                serving.insert(from);
            }
            b"dimg" => {
                for _ in 0..count {
                    let Some((to, next)) = item_id(rest, wide) else {
                        break;
                    };
                    serving.insert(to);
                    rest = next;
                }
            }
            _ => {}
        }
    }
    serving
}

fn track_frames(moov: &[u8]) -> u32 {
    Boxes(moov)
        .filter(|(kind, _)| kind == b"trak")
        .filter_map(|(_, trak)| picture_track_samples(trak))
        .max()
        .unwrap_or(0)
}

fn picture_track_samples(trak: &[u8]) -> Option<u32> {
    let mdia = child(trak, b"mdia")?;
    let (_, _, hdlr) = full_box(child(mdia, b"hdlr")?)?;
    let (_pre_defined, rest) = be_u32(hdlr)?;
    let (handler, _) = rest.split_first_chunk::<4>()?;
    if !PICTURE_TRACKS.contains(&handler) {
        return None;
    }
    let stbl = child(child(mdia, b"minf")?, b"stbl")?;
    // `stsz` holds a common sample size before the count, `stz2` a reserved field and a width.
    let sizes = child(stbl, b"stsz").or_else(|| child(stbl, b"stz2"))?;
    let (_, _, rest) = full_box(sizes)?;
    let (_, rest) = be_u32(rest)?;
    be_u32(rest).map(|(count, _)| count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn full(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
        let mut payload = vec![version];
        payload.extend_from_slice(&flags.to_be_bytes()[1..]);
        payload.extend_from_slice(body);
        boxed(kind, &payload)
    }

    fn ftyp(major: &[u8; 4]) -> Vec<u8> {
        let mut body = major.to_vec();
        body.extend_from_slice(&0u32.to_be_bytes());
        body.extend_from_slice(b"mif1");
        body.extend_from_slice(major);
        boxed(b"ftyp", &body)
    }

    /// `infe` version 2: 16-bit id, protection index, item type.
    fn infe(id: u16, kind: &[u8; 4], hidden: bool) -> Vec<u8> {
        let mut body = id.to_be_bytes().to_vec();
        body.extend_from_slice(&0u16.to_be_bytes());
        body.extend_from_slice(kind);
        full(b"infe", 2, u32::from(hidden), &body)
    }

    fn reference(kind: &[u8; 4], from: u16, to: &[u16]) -> Vec<u8> {
        let mut body = from.to_be_bytes().to_vec();
        body.extend_from_slice(&(to.len() as u16).to_be_bytes());
        for id in to {
            body.extend_from_slice(&id.to_be_bytes());
        }
        boxed(kind, &body)
    }

    fn meta(items: &[(u16, &[u8; 4], bool)], references: &[Vec<u8>]) -> Vec<u8> {
        let mut iinf = (items.len() as u16).to_be_bytes().to_vec();
        for &(id, kind, hidden) in items {
            iinf.extend_from_slice(&infe(id, kind, hidden));
        }
        let mut body = full(b"iinf", 0, 0, &iinf);
        body.extend_from_slice(&full(b"iref", 0, 0, &references.concat()));
        full(b"meta", 0, 0, &body)
    }

    fn track(handler: &[u8; 4], samples: u32) -> Vec<u8> {
        let mut hdlr = 0u32.to_be_bytes().to_vec();
        hdlr.extend_from_slice(handler);
        hdlr.extend_from_slice(&[0; 12]);
        let mut stsz = 0u32.to_be_bytes().to_vec();
        stsz.extend_from_slice(&samples.to_be_bytes());
        let stbl = boxed(b"stbl", &full(b"stsz", 0, 0, &stsz));
        let minf = boxed(b"minf", &stbl);
        let mut mdia = full(b"hdlr", 0, 0, &hdlr);
        mdia.extend_from_slice(&minf);
        boxed(b"trak", &boxed(b"mdia", &mdia))
    }

    fn stored(bytes: &[u8]) -> StoredImages {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("image.heic");
        std::fs::write(&path, bytes).expect("write file");
        stored_images(&path.to_string_lossy()).expect("stored images")
    }

    fn count(bytes: &[u8]) -> u32 {
        stored(bytes).count
    }

    #[test]
    fn a_still_photo_with_its_thumbnail_and_tiles_is_one_image() {
        // Grid 1 of tiles 2 and 3, thumbnail 4, depth map 5 and an EXIF item 6.
        let items: [(u16, &[u8; 4], bool); 6] = [
            (1, b"grid", false),
            (2, b"hvc1", true),
            (3, b"hvc1", true),
            (4, b"hvc1", false),
            (5, b"hvc1", false),
            (6, b"Exif", false),
        ];
        let references = [
            reference(b"dimg", 1, &[2, 3]),
            reference(b"thmb", 4, &[1]),
            reference(b"auxl", 5, &[1]),
            reference(b"cdsc", 6, &[1]),
        ];
        let mut file = ftyp(b"heic");
        file.extend_from_slice(&meta(&items, &references));
        file.extend_from_slice(&boxed(b"mdat", &[0; 32]));

        assert_eq!(count(&file), 1);
    }

    #[test]
    fn every_master_image_of_a_collection_is_counted() {
        let items: [(u16, &[u8; 4], bool); 3] = [
            (1, b"hvc1", false),
            (2, b"hvc1", false),
            (3, b"hvc1", false),
        ];
        let mut file = ftyp(b"heic");
        file.extend_from_slice(&meta(&items, &[]));

        assert_eq!(
            stored(&file),
            StoredImages {
                count: 3,
                sequence: false
            }
        );
    }

    #[test]
    fn a_sequence_counts_the_frames_of_its_picture_track() {
        let mut file = ftyp(b"avis");
        file.extend_from_slice(&meta(&[(1, b"av01", false)], &[]));
        let mut moov = track(b"pict", 24);
        // The alpha plane of the sequence lives in its own track and adds no frames.
        moov.extend_from_slice(&track(b"auxv", 40));
        file.extend_from_slice(&boxed(b"moov", &moov));
        file.extend_from_slice(&boxed(b"mdat", &[0; 32]));

        assert_eq!(
            stored(&file),
            StoredImages {
                count: 24,
                sequence: true
            }
        );
    }

    #[test]
    fn a_file_that_is_not_isobmff_is_one_image() {
        assert_eq!(count(b"\xFF\xD8\xFF\xE0 a JPEG named .heic"), 1);
        assert_eq!(count(b""), 1);
    }

    #[test]
    fn a_box_that_overruns_its_parent_ends_the_walk() {
        let mut iinf = 2u16.to_be_bytes().to_vec();
        iinf.extend_from_slice(&infe(1, b"hvc1", false));
        let mut broken = infe(2, b"hvc1", false);
        broken[3] = 0xFF;
        iinf.extend_from_slice(&broken);
        let mut file = ftyp(b"heic");
        file.extend_from_slice(&full(b"meta", 0, 0, &full(b"iinf", 0, 0, &iinf)));

        assert_eq!(count(&file), 1);
    }
}
