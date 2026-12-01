//! Walks PNG chunks without a decoder, for [`crate::frames`], [`crate::xmp`] and [`crate::icc`].
//! The caller decides when to stop and what to do with a chunk.

use std::fs::File;
use std::io::{BufReader, Read};
#[cfg(test)]
use std::ops::Range;

pub(crate) const SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Chunk of an in-memory PNG. Tests read written files with it.
#[cfg(test)]
pub(crate) struct Chunk {
    pub kind: [u8; 4],
    /// The whole chunk, from the length field to the end of the CRC.
    pub whole: Range<usize>,
}

/// Chunks of an in-memory PNG; none without the signature. Iteration stops at a chunk that does
/// not fit with its CRC.
#[cfg(test)]
pub(crate) fn in_memory(data: &[u8]) -> impl Iterator<Item = Chunk> + '_ {
    let mut position = if data.starts_with(&SIGNATURE) {
        SIGNATURE.len()
    } else {
        data.len()
    };
    std::iter::from_fn(move || {
        let header = data.get(position..position.checked_add(8)?)?;
        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
        let kind = [header[4], header[5], header[6], header[7]];
        let end = (position + 8)
            .checked_add(usize::try_from(length).ok()?)?
            .checked_add(4)
            .filter(|&end| end <= data.len())?;
        let chunk = Chunk {
            kind,
            whole: position..end,
        };
        position = end;
        Some(chunk)
    })
}

pub(crate) fn read_signature(reader: &mut impl Read) -> bool {
    let mut signature = [0u8; 8];
    reader.read_exact(&mut signature).is_ok() && signature == SIGNATURE
}

pub(crate) struct ChunkHeader {
    pub kind: [u8; 4],
    pub length: u32,
}

/// Chunk header, leaving the reader at the first payload byte; the caller reads what it needs and
/// skips the rest with [`skip_rest`]. `None` when the stream ends.
pub(crate) fn next_header(reader: &mut impl Read) -> Option<ChunkHeader> {
    let mut header = [0u8; 8];
    reader.read_exact(&mut header).ok()?;
    Some(ChunkHeader {
        kind: [header[4], header[5], header[6], header[7]],
        length: u32::from_be_bytes([header[0], header[1], header[2], header[3]]),
    })
}

/// Skips the `remaining` unread payload bytes and the CRC, leaving the reader at the next chunk.
pub(crate) fn skip_rest(reader: &mut BufReader<File>, remaining: u32) -> std::io::Result<()> {
    reader.seek_relative(i64::from(remaining) + 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(payload);
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        bytes
    }

    #[test]
    fn chunks_are_listed_up_to_one_that_does_not_fit() {
        let header = chunk(b"IHDR", &[0; 13]);
        let pixels = chunk(b"IDAT", &[1, 2, 3]);
        let mut file = SIGNATURE.to_vec();
        file.extend_from_slice(&header);
        file.extend_from_slice(&pixels);
        // The last chunk is cut in the middle of its CRC.
        file.extend_from_slice(&chunk(b"IEND", &[])[..10]);

        let chunks: Vec<_> = in_memory(&file)
            .map(|chunk| (chunk.kind, chunk.whole))
            .collect();

        let second = 8 + header.len();
        assert_eq!(
            chunks,
            [
                (*b"IHDR", 8..second),
                (*b"IDAT", second..second + pixels.len()),
            ]
        );
    }

    #[test]
    fn a_buffer_without_the_signature_has_no_chunks() {
        let mut file = b"\x89PNG\r\n\x1a\x00".to_vec();
        file.extend_from_slice(&chunk(b"IHDR", &[0; 13]));

        assert_eq!(in_memory(&file).count(), 0);
    }
}
