//! Walks JPEG marker segments up to the start of scan, shared by the IPTC ([`crate::iptc`]), XMP
//! ([`crate::xmp`]) and ICC ([`crate::icc`]) readers and writers. Segment selection and payload
//! parsing stay with them.

use std::fs::File;
use std::io::{BufReader, Read};
use std::ops::Range;

/// Length-carrying segments of an in-memory JPEG as the marker and the range from the `FF` before
/// it to the end of the payload. Stops where [`next_segment`] does.
pub(crate) fn in_memory(data: &[u8]) -> impl Iterator<Item = (u8, Range<usize>)> + '_ {
    let mut position = if data.starts_with(&[0xFF, 0xD8]) {
        2
    } else {
        data.len()
    };
    std::iter::from_fn(move || {
        loop {
            if data.get(position) != Some(&0xFF) {
                return None;
            }
            let mut at = position + 1;
            while data.get(at) == Some(&0xFF) {
                at += 1;
            }
            let marker = *data.get(at)?;
            if (0xD0..=0xD9).contains(&marker) {
                position = at + 1;
                continue;
            }
            let length = data.get(at + 1..at + 3)?;
            let length = usize::from(u16::from_be_bytes([length[0], length[1]]));
            let end = at + 1 + length;
            if marker == 0xDA || length < 2 || end > data.len() {
                return None;
            }
            position = end;
            return Some((marker, at - 1..end));
        }
    })
}

/// Opens a JPEG for streaming and checks the SOI marker (`FF D8`). `None` if the file cannot be
/// opened, is shorter than two bytes or is not a JPEG.
pub(crate) fn open(path: &str) -> Option<BufReader<File>> {
    let mut reader = BufReader::new(File::open(path).ok()?);
    let mut start = [0u8; 2];
    reader.read_exact(&mut start).ok()?;
    (start == [0xFF, 0xD8]).then_some(reader)
}

/// Marker and payload length of the next segment, leaving the reader at the payload, which the
/// caller must read or skip in full. `None` at stream end, start of scan (SOS) or a bad length.
pub(crate) fn next_segment(reader: &mut BufReader<File>) -> Option<(u8, usize)> {
    loop {
        let marker = next_marker(reader)?;
        if (0xD0..=0xD9).contains(&marker) {
            continue;
        }
        let mut length = [0u8; 2];
        reader.read_exact(&mut length).ok()?;
        let length = usize::from(u16::from_be_bytes(length)).checked_sub(2)?;
        if marker == 0xDA {
            return None;
        }
        return Some((marker, length));
    }
}

/// Marker byte after the leading `0xFF`; any number of `0xFF` fill bytes may precede it.
fn next_marker(reader: &mut BufReader<File>) -> Option<u8> {
    let mut byte = [0u8; 1];
    reader.read_exact(&mut byte).ok()?;
    if byte[0] != 0xFF {
        return None;
    }
    loop {
        reader.read_exact(&mut byte).ok()?;
        if byte[0] != 0xFF {
            return Some(byte[0]);
        }
    }
}
