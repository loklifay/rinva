//! Frame dimensions without decoding pixels.
//!
//! Physical sizes come from the file header and select the decode path ([`header_dimensions`]).
//! Displayed sizes include the EXIF rotation ([`read_source_dimensions`]). [`swaps_axes`] decides
//! whether the sides are exchanged.

use crate::utils::{container_ext, ext_of, is_raw_format};
use image::ImageDecoder;
use image::metadata::Orientation;

/// Whether the orientation exchanges width and height.
pub(crate) fn swaps_axes(orientation: Orientation) -> bool {
    matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

/// Size of a `width`×`height` frame after rotating by `orientation`.
pub(crate) fn oriented_dimensions(orientation: Orientation, width: u32, height: u32) -> (u32, u32) {
    if swaps_axes(orientation) {
        (height, width)
    } else {
        (width, height)
    }
}

/// Dimensions from the header, without decoder limits; they decide between the regular and the
/// downscaling decode path.
pub(crate) fn header_dimensions(path: &str) -> Option<(u32, u32)> {
    image::ImageReader::open(path)
        .ok()?
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()
}

/// Source header, read once per file to save HDD seeks. Formats `image` cannot open (HEIC, HEIF,
/// AVIF) give an empty header and use the system codec.
pub(crate) struct SourceHeader {
    pub(crate) color_type: Option<image::ColorType>,
    /// Displayed dimensions, including the EXIF rotation.
    pub(crate) dimensions: Option<(u32, u32)>,
    /// EXIF rotates the frame by a quarter turn.
    pub(crate) quarter_turn: bool,
}

impl SourceHeader {
    pub(crate) fn read(path: &str, ext: &str) -> Self {
        if ext == "jxl" {
            return Self {
                color_type: None,
                dimensions: jxl_header(path).map(|decoder| decoder.dimensions()),
                quarter_turn: false,
            };
        }

        let Some(mut decoder) = image::ImageReader::open(path)
            .ok()
            .and_then(|reader| reader.with_guessed_format().ok())
            .and_then(|reader| reader.into_decoder().ok())
        else {
            return Self {
                color_type: None,
                dimensions: None,
                quarter_turn: false,
            };
        };

        let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
        let (width, height) = decoder.dimensions();
        Self {
            color_type: Some(decoder.color_type()),
            dimensions: Some(oriented_dimensions(orientation, width, height)),
            quarter_turn: swaps_axes(orientation),
        }
    }
}

/// Whether the decoded image can hold transparent pixels, judged from the header. A header this
/// module cannot read (HEIC, HEIF, AVIF) counts as transparent.
pub(crate) fn may_have_alpha(path: &str) -> bool {
    let ext = container_ext(path);
    match ext.as_str() {
        "svg" => true,
        "gif" => crate::frames::gif_declares_transparency(path).unwrap_or(true),
        "jxl" => jxl_header(path).is_none_or(|decoder| decoder.color_type().has_alpha()),
        _ if is_raw_format(&ext) => false,
        _ => SourceHeader::read(path, &ext)
            .color_type
            .is_none_or(image::ColorType::has_alpha),
    }
}

/// Logical SVG size, the same that `load_image` reports to the viewer.
fn svg_dimensions(path: &str) -> Option<(u32, u32)> {
    let size = crate::utils::read_svg_tree(path).ok()?.size();
    Some((size.width() as u32, size.height() as u32))
}

/// Decoder that has read the file only as far as the image header. `JxlImage::open` would read all
/// frames into memory.
fn jxl_header(path: &str) -> Option<jxl_oxide::integration::JxlDecoder<std::fs::File>> {
    jxl_oxide::integration::JxlDecoder::new(std::fs::File::open(path).ok()?).ok()
}

/// Dimensions of the embedded preview, not the sensor, since the thumbnail is made from the
/// preview. Read from the embedded JPEG header without decoding.
pub(crate) fn raw_dimensions(path: &str) -> Option<(u32, u32)> {
    crate::raw_preview::preview_dimensions(path)
}

/// Displayed frame dimensions with EXIF orientation (RAW: [`crate::raw_preview::orientation`]);
/// the single, cache-independent source for the masonry layout.
pub(crate) fn read_source_dimensions(path: &str) -> Option<(u32, u32)> {
    let ext = ext_of(path);

    if ext == "svg" {
        return svg_dimensions(path);
    }

    if is_raw_format(&ext) {
        return raw_dimensions(path);
    }

    if let Some(dims) = SourceHeader::read(path, &ext).dimensions {
        return Some(dims);
    }

    // The system codec reports the size without the EXIF rotation.
    #[cfg(windows)]
    {
        let (width, height) = crate::windows_wic::frame_dimensions(path).ok()?;
        let orientation =
            crate::windows_wic::exif_orientation(path).unwrap_or(Orientation::NoTransforms);
        Some(oriented_dimensions(orientation, width, height))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_dimensions_respect_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("d.png");
        let img = image::RgbaImage::new(120, 34);
        image::DynamicImage::ImageRgba8(img).save(&path).unwrap();

        assert_eq!(
            SourceHeader::read(path.to_str().unwrap(), "png").dimensions,
            Some((120, 34))
        );
        assert_eq!(
            SourceHeader::read("Z:\\nope\\missing.png", "png").dimensions,
            None
        );
    }

    #[test]
    fn a_jxl_header_does_not_depend_on_the_frames_after_it() {
        /// The start of a 6×4 JPEG XL without alpha, encoded by libjxl.
        const JXL_START: &[u8] = &[
            0xFF, 0x0A, 0x18, 0x40, 0x10, 0x09, 0x08, 0x04, 0x01, 0x00, 0x54, 0x00, 0x4B, 0x18,
            0x8B, 0x15,
        ];
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("photo.jxl");
        std::fs::write(&path, JXL_START).unwrap();
        let path = path.to_str().unwrap();

        assert_eq!(read_source_dimensions(path), Some((6, 4)));
        assert!(!may_have_alpha(path));
    }

    #[test]
    fn source_dimensions_cover_formats_without_image_header() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vector.svg");
        std::fs::write(
            &path,
            br#"<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120"></svg>"#,
        )
        .unwrap();

        let svg = path.to_str().unwrap();
        assert_eq!(SourceHeader::read(svg, "svg").dimensions, None);
        assert_eq!(read_source_dimensions(svg), Some((300, 120)));
    }

    #[test]
    fn source_dimensions_follow_the_exif_rotation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rotated.jpg");
        image::RgbImage::new(40, 20)
            .save_with_format(&path, image::ImageFormat::Jpeg)
            .unwrap();
        let mut metadata = little_exif::metadata::Metadata::new();
        metadata.set_tag(little_exif::exif_tag::ExifTag::Orientation(vec![6]));
        metadata.write_to_file(&path).unwrap();

        assert_eq!(
            read_source_dimensions(path.to_str().unwrap()),
            Some((20, 40))
        );
    }
}
