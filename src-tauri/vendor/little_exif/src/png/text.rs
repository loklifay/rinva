// Copyright © 2025-2026 Tobias J. Prisching <tobias.prisching@icloud.com> and CONTRIBUTORS
// See https://github.com/TechnikTobi/little_exif#license for licensing details

use miniz_oxide::inflate::decompress_to_vec_zlib_with_limit;
use miniz_oxide::deflate::compress_to_vec_zlib;

use crate::general_file_io::io_error;

/// Largest text accepted from a compressed chunk. Metadata takes kilobytes,
/// while a small deflate stream can expand into gigabytes.
const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;

/// This gets the keyword of a $TEXT chunk.
/// Fortunately, this is the same for tEXt, zTXt and iTXt, as they all
/// start with a keyword that is followed by a NUL separator.
pub(crate) fn
get_keyword_from_text_chunk
(
    chunk_data: &[u8]
)
-> String
{
    let mut keyword_buffer = Vec::new();
    for character in chunk_data
    {
        if *character == 0x00 { break; }
        keyword_buffer.push(*character);
    }
    return String::from_utf8_lossy(&keyword_buffer).into_owned()
}

pub(crate) fn
get_data_from_text_chunk
(
    chunk_name: &str,
    chunk_data: &[u8],
)
-> Result<Vec<u8>, std::io::Error>
{
    let (_, text, compressed) = split_text_chunk(chunk_name, chunk_data)?;

    if !compressed
    {
        return Ok(text.to_vec());
    }

    // Decode zlib data
    if let Ok(decompressed_data) = decompress_to_vec_zlib_with_limit(
        text,
        MAX_TEXT_BYTES
    )
    {
        return Ok(decompressed_data);
    }
    else
    {
        return io_error!(
            Other,
            "Could not inflate compressed chunk data!"
        );
    }
}

pub(crate) fn
construct_similar_with_new_data
(
    chunk_name:     &str,
    old_chunk_data: &[u8],
    new_data:       &[u8],
)
-> Result<Vec<u8>, std::io::Error>
{
    // Note: data is just the text after the keyword an so on, while *chunk*
    // data describes the entire data field that includes the keyword, the
    // compression information and so on
    let (head, _, compressed) = split_text_chunk(chunk_name, old_chunk_data)?;
    let mut new_chunk_data    = head.to_vec();

    if compressed
    {
        new_chunk_data.extend(compress_to_vec_zlib(new_data, 8).iter());
    }
    else
    {
        new_chunk_data.extend(new_data);
    }

    return Ok(new_chunk_data);
}

/// Splits the data of a text chunk into everything in front of the text and
/// the text itself, and tells whether the text is compressed.
///
/// The iTXt chunk is in its structure more complex than e.g. tEXt. The data
/// section consists of (from the specifications, see paragraph 11.3.3.4 of
/// https://www.w3.org/TR/png ):
/// - Keyword              1-79 bytes (character string)
/// - Null separator       1 byte (null character)
/// - Compression flag     1 byte
/// - Compression method   1 byte
/// - Language tag         0 or more bytes (character string)
/// - Null separator       1 byte (null character)
/// - Translated keyword   0 or more bytes
/// - Null separator       1 byte (null character)
/// - Text                 0 or more bytes
fn
split_text_chunk<'a>
(
    chunk_name: &str,
    chunk_data: &'a [u8],
)
-> Result<(&'a [u8], &'a [u8], bool), std::io::Error>
{
    let keyword_end = field_end(chunk_data, 0)?;

    let (text_start, compression_method) = match chunk_name
    {
        "tEXt" => (keyword_end, None),

        "zTXt" => (keyword_end + 1, Some(byte_at(chunk_data, keyword_end)?)),

        "iTXt" => {
            let compression_flag   = byte_at(chunk_data, keyword_end)?;
            let compression_method = byte_at(chunk_data, keyword_end + 1)?;
            let language_tag_end   = field_end(chunk_data, keyword_end + 2)?;
            (
                field_end(chunk_data, language_tag_end)?,
                (compression_flag != 0x00).then_some(compression_method)
            )
        },

        _ => {
            return io_error!(Other, "Unknown text chunk!");
        }
    };

    if compression_method.is_some_and(|method| method != 0x00)
    {
        return io_error!(Other, "Unknown compression method for text chunk!");
    }

    let (head, text) = chunk_data.split_at(text_start);
    return Ok((head, text, compression_method.is_some()));
}

/// Position after the NUL that ends the field starting at the given position
fn
field_end
(
    chunk_data: &[u8],
    start:      usize,
)
-> Result<usize, std::io::Error>
{
    let length = chunk_data
        .get(start..)
        .and_then(|rest| rest.iter().position(|byte| *byte == 0x00));

    match length
    {
        Some(length) => return Ok(start + length + 1),
        None         => return io_error!(InvalidData, "Text chunk ends inside its header!"),
    }
}

fn
byte_at
(
    chunk_data: &[u8],
    position:   usize,
)
-> Result<u8, std::io::Error>
{
    match chunk_data.get(position)
    {
        Some(byte) => return Ok(*byte),
        None       => return io_error!(InvalidData, "Text chunk ends inside its header!"),
    }
}
