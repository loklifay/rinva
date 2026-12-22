// Not part of the published crate, see ../../README.md

//! The encoded EXIF block of a file, a TIFF header and its IFDs, read and
//! written as is.

use std::path::Path;

use crate::filetype::get_file_type;
use crate::filetype::FileExtension;
use crate::general_file_io::io_error;
use crate::general_file_io::EXIF_HEADER;
use crate::metadata::Metadata;

/// The block stored in the file at `path`, without the `Exif\0\0` marker some
/// containers keep in front of it.
pub fn
read
(
    path: &Path
)
-> Result<Vec<u8>, std::io::Error>
{
    let mut block = Metadata::read_raw(path)?;
    if block.starts_with(&EXIF_HEADER)
    {
        block.drain(..EXIF_HEADER.len());
    }
    return Ok(block);
}

/// Replaces the block of the file at `path` with `block`, or adds it. A TIFF is
/// refused: the file itself is the block.
pub fn
write
(
    path:  &Path,
    block: &[u8]
)
-> Result<(), std::io::Error>
{
    if get_file_type(path)? == FileExtension::TIFF
    {
        return io_error!(Unsupported, "A TIFF file has no separate EXIF block!");
    }
    return Metadata::from_encoded(block.to_vec()).write_to_file(path);
}
