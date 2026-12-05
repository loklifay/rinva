//! TIFF pages with ICC profile, XMP packet and density, shared by single-page writes and
//! page-by-page rewrites. Pages use fast Deflate with the horizontal predictor.

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::resolution::Resolution;
use image::DynamicImage;
use std::io::{Seek, Write};
use tiff::encoder::compression::DeflateLevel;
use tiff::encoder::{Compression, Rational, TiffEncoder, colortype};
use tiff::tags::{Predictor, Tag};

pub(crate) const TAG_XMP: Tag = Tag::Unknown(700);

/// What a page carries besides its pixels.
pub(crate) struct PageTags<'a> {
    pub(crate) icc: Option<&'a [u8]>,
    pub(crate) xmp: Option<&'a str>,
    pub(crate) resolution: Option<Resolution>,
}

fn encode_failed(error: tiff::TiffError) -> CommandError {
    match error {
        tiff::TiffError::IoError(io) => CommandError::from(io),
        other => CommandError::new(ErrorCode::EncodeFailed, other.to_string()),
    }
}

/// Encoder whose pages [`write_page`] adds. The encoder seeks back to link pages, so `writer`
/// is usually an in-memory buffer or a file.
pub(crate) fn encoder<W: Write + Seek>(writer: W) -> CommandResult<TiffEncoder<W>> {
    Ok(TiffEncoder::new(writer)
        .map_err(encode_failed)?
        .with_compression(Compression::Deflate(DeflateLevel::Fast)))
}

/// Encodes one TIFF of a single page into `writer`.
pub(crate) fn write_single(
    image: &DynamicImage,
    tags: &PageTags<'_>,
    writer: &mut impl Write,
) -> CommandResult<()> {
    let mut encoded = std::io::Cursor::new(Vec::new());
    write_page(encoder(&mut encoded)?, image, tags)?;
    writer
        .write_all(encoded.get_ref())
        .context("Failed to write image")
}

/// Appends `image` as a page and returns the encoder for the next one. Gray with alpha has no
/// TIFF writer here and goes as RGBA of the same depth.
pub(crate) fn write_page<W: Write + Seek>(
    encoder: TiffEncoder<W>,
    image: &DynamicImage,
    tags: &PageTags<'_>,
) -> CommandResult<TiffEncoder<W>> {
    // The `tiff` crate has no predictor for floating-point samples.
    let predictor = match image {
        DynamicImage::ImageRgb32F(_) | DynamicImage::ImageRgba32F(_) => Predictor::None,
        _ => Predictor::Horizontal,
    };
    let mut encoder = encoder.with_predictor(predictor);
    let size = (image.width(), image.height());
    match image {
        DynamicImage::ImageLuma8(pixels) => {
            write_page_as::<_, colortype::Gray8>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageRgb8(pixels) => {
            write_page_as::<_, colortype::RGB8>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageLuma16(pixels) => {
            write_page_as::<_, colortype::Gray16>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageRgb16(pixels) => {
            write_page_as::<_, colortype::RGB16>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageRgba16(pixels) => {
            write_page_as::<_, colortype::RGBA16>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageLumaA16(_) => {
            let pixels = image.to_rgba16();
            write_page_as::<_, colortype::RGBA16>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageRgb32F(pixels) => {
            write_page_as::<_, colortype::RGB32Float>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageRgba32F(pixels) => {
            write_page_as::<_, colortype::RGBA32Float>(&mut encoder, size, pixels.as_raw(), tags)
        }
        DynamicImage::ImageRgba8(pixels) => {
            write_page_as::<_, colortype::RGBA8>(&mut encoder, size, pixels.as_raw(), tags)
        }
        other => {
            let pixels = other.to_rgba8();
            write_page_as::<_, colortype::RGBA8>(&mut encoder, size, pixels.as_raw(), tags)
        }
    }?;
    Ok(encoder)
}

fn write_page_as<W, C>(
    encoder: &mut TiffEncoder<W>,
    (width, height): (u32, u32),
    samples: &[C::Inner],
    tags: &PageTags<'_>,
) -> CommandResult<()>
where
    W: Write + Seek,
    C: colortype::ColorType,
    [C::Inner]: tiff::encoder::TiffValue,
{
    let mut image = encoder
        .new_image::<C>(width, height)
        .map_err(encode_failed)?;
    let directory = image.encoder();
    if let Some(icc) = tags.icc {
        directory
            .write_tag(Tag::IccProfile, icc)
            .map_err(encode_failed)?;
    }
    if let Some(xmp) = tags.xmp {
        directory
            .write_tag(TAG_XMP, xmp.as_bytes())
            .map_err(encode_failed)?;
    }
    // Replaces the encoder's default of 1/1 without a unit.
    let resolution = tags.resolution.unwrap_or(Resolution::UNKNOWN);
    for (tag, (n, d)) in [
        (Tag::XResolution, resolution.x()),
        (Tag::YResolution, resolution.y()),
    ] {
        directory
            .write_tag(tag, Rational { n, d })
            .map_err(encode_failed)?;
    }
    directory
        .write_tag(Tag::ResolutionUnit, resolution.unit())
        .map_err(encode_failed)?;
    image.write_data(samples).map_err(encode_failed)
}
