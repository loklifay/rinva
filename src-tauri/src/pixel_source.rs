//! Source for commands that write new pixels: resize, convert, re-encoding save as, background
//! removal. Pixels arrive upright as the viewer shows them, and the container metadata is
//! carried into the result:
//!
//! | Metadata | JPEG | PNG | TIFF | WebP | other |
//! |----------|------|-----|------|------|-------|
//! | ICC | yes | yes | yes | yes | no |
//! | EXIF | yes | yes | no | yes | no |
//! | XMP | yes | yes | yes | yes | no |
//! | resolution | JFIF, EXIF | `pHYs`, EXIF | tags | EXIF | no |
//!
//! The carried packet is the one the viewer reads, a sidecar and IPTC IIM captions included.
//! JXL, HEIF and AVIF give their metadata through [`crate::bmff_metadata`].

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::FileEdit;
use crate::resolution::Resolution;
use crate::utils::{
    container_ext, decode_limits, decoder_with_tags, is_raw_format, raw_developed_image,
    raw_embedded_image, sniffed_reader, try_decode_with_formats,
};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageFormat};
use std::io::{Cursor, Write};

/// Frame rotated per EXIF and the metadata that must survive writing it.
pub(crate) struct PixelSource {
    pub(crate) image: DynamicImage,
    pub(crate) metadata: CarriedMetadata,
}

/// Source metadata adjusted for the rotated frame: orientation tags are reset and the EXIF
/// thumbnail, which shows the old frame, is dropped.
#[derive(Default)]
pub(crate) struct CarriedMetadata {
    icc: Option<Vec<u8>>,
    exif: Option<Vec<u8>>,
    xmp: Option<String>,
    /// Source whose XMP packet is not carried whole: unreadable, over the read limit, or with an
    /// extended part that cannot be merged.
    xmp_left_in: Option<String>,
    /// Along the axes of the frame as written: commands that turn the frame turn it with
    /// [`Self::turned`].
    resolution: Option<Resolution>,
}

/// Reads the source, an APNG as its first animation frame. Files `image` cannot parse itself,
/// RAW frames ([`raw_frame`]) and SVG come without metadata.
pub(crate) fn read(path: &str) -> CommandResult<PixelSource> {
    let ext = container_ext(path);
    if ext == "jxl" {
        let file = std::fs::File::open(path).context("Failed to open JXL file")?;
        return read_jxl(path, file);
    }
    if let Some(image) = routed_frame(path, &ext) {
        return Ok(PixelSource {
            image: image?,
            metadata: read_metadata(path),
        });
    }
    let (image, metadata) = match decoded_upright(path, |decoder| carried_by(path, decoder)) {
        Some(decoded) => decoded,
        None => (try_decode_with_formats(path)?, CarriedMetadata::default()),
    };
    Ok(PixelSource { image, metadata })
}

/// The frame of [`read`] without looking for its metadata.
pub(crate) fn read_pixels(path: &str) -> CommandResult<DynamicImage> {
    let ext = container_ext(path);
    if ext == "jxl" {
        return crate::commands::image::jxl_frame(path);
    }
    if let Some(image) = routed_frame(path, &ext) {
        return image;
    }
    let orientation = |decoder: &mut dyn ImageDecoder| {
        let orientation = decoder.orientation();
        (orientation.unwrap_or(Orientation::NoTransforms), ())
    };
    match decoded_upright(path, orientation) {
        Some((image, ())) => Ok(image),
        None => try_decode_with_formats(path),
    }
}

/// The frame of a file whose pixels do not come from the `image` decoder of the whole file.
fn routed_frame(path: &str, ext: &str) -> Option<CommandResult<DynamicImage>> {
    if is_raw_format(ext) {
        return Some(raw_frame(path));
    }
    if ext == "png" && has_separate_default_image(path) {
        return Some(crate::frames::extract_frame(path, 0));
    }
    crate::commands::image::foreign_codec_frame(path, ext)
}

/// The frame turned by the orientation `read_tags` returns, and the rest of its answer.
fn decoded_upright<T>(
    path: &str,
    read_tags: impl FnOnce(&mut dyn ImageDecoder) -> (Orientation, T),
) -> Option<(DynamicImage, T)> {
    let (reader, _) = sniffed_reader(path).ok()?;
    let (decoder, (orientation, tags)) =
        decoder_with_tags(reader, decode_limits(), read_tags).ok()?;
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    Some((image, tags))
}

/// Whether the PNG is an animation whose `IDAT` image is only a fallback, never shown.
fn has_separate_default_image(path: &str) -> bool {
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let limits = png::Limits {
        bytes: usize::try_from(crate::utils::MAX_DECODE_ALLOC).unwrap_or(usize::MAX),
    };
    png::Decoder::new_with_limits(std::io::BufReader::new(file), limits)
        .read_info()
        .is_ok_and(|reader| {
            let info = reader.info();
            info.animation_control().is_some() && info.frame_control().is_none()
        })
}

/// Source metadata only, without decoding pixels, for designer output already rotated per EXIF.
/// Same limits as [`read`].
pub(crate) fn read_metadata(path: &str) -> CarriedMetadata {
    read_oriented_metadata(path).1
}

/// [`read_metadata`] with the orientation the carried metadata no longer records, for writers
/// that turn the pixels themselves.
pub(crate) fn read_oriented_metadata(path: &str) -> (Orientation, CarriedMetadata) {
    let nothing = (Orientation::NoTransforms, CarriedMetadata::default());
    let ext = container_ext(path);
    if is_raw_format(&ext) {
        return nothing;
    }
    // Foreign codecs hand over upright pixels, so no orientation is left to apply.
    if let Some(metadata) = foreign_codec_metadata(path, &ext) {
        return (Orientation::NoTransforms, metadata);
    }
    sniffed_reader(path)
        .ok()
        .and_then(|(reader, _)| {
            decoder_with_tags(reader, decode_limits(), |decoder| carried_by(path, decoder)).ok()
        })
        .map_or(nothing, |(_, carried)| carried)
}

/// RAW frame the viewer shows: the embedded preview when large enough, otherwise the developed
/// sensor. Both are rotated per [`crate::raw_preview::orientation`].
pub(crate) fn raw_frame(path: &str) -> CommandResult<DynamicImage> {
    if let Some(image) = raw_embedded_image(path)
        && preview_stands_for_raw((image.width(), image.height()))
    {
        return Ok(match image {
            DynamicImage::ImageRgb8(_) => image,
            other => DynamicImage::ImageRgb8(other.to_rgb8()),
        });
    }

    raw_developed_image(path)
}

/// Dimensions of the frame [`raw_frame`] returns, without decoding pixels: the preview's, or the
/// developed sensor's when the preview is too small. `None` if neither is known.
pub(crate) fn raw_frame_dimensions(path: &str) -> Option<(u32, u32)> {
    let preview = crate::raw_preview::preview_dimensions(path);
    if preview.is_some_and(preview_stands_for_raw) {
        return preview;
    }
    developed_dimensions(path)
}

fn preview_stands_for_raw((width, height): (u32, u32)) -> bool {
    width.max(height) >= crate::raw_preview::USABLE_PREVIEW_SIDE
}

/// The size [`raw_developed_image`] produces: the sensor reduced to the side limit, turned.
#[cfg(windows)]
fn developed_dimensions(path: &str) -> Option<(u32, u32)> {
    let (width, height) = crate::windows_wic::frame_dimensions(path).ok()?;
    let (width, height) =
        crate::windows_wic::fit(width, height, crate::utils::MAX_IMAGE_DIMENSIONS);
    Some(crate::frame_geometry::oriented_dimensions(
        crate::raw_preview::orientation(path),
        width,
        height,
    ))
}

#[cfg(not(windows))]
fn developed_dimensions(_path: &str) -> Option<(u32, u32)> {
    None
}

/// The XMP packet is the one the viewer reads, sidecar and IIM captions included, found by the
/// writer's rules ([`crate::xmp::packet_to_carry`]), so a PNG packet after `IDAT` is carried too.
fn carried_by(path: &str, decoder: &mut dyn ImageDecoder) -> (Orientation, CarriedMetadata) {
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let icc = decoder.icc_profile().ok().flatten();
    // The decoder sees only `eXIf`, and the viewer ignores an orientation stored elsewhere.
    let exif = decoder.exif_metadata().ok().flatten().or_else(|| {
        let block = crate::commands::exif::png_exif_block(path)?;
        crate::bmff_metadata::tiff_block(&block, 0)
    });
    let carried = crate::xmp::packet_to_carry(path);
    let xmp = carried
        .packet
        .or_else(|| crate::xmp::read_packet(path))
        .or_else(|| {
            decoder
                .xmp_metadata()
                .ok()
                .flatten()
                .and_then(|bytes| String::from_utf8(bytes).ok())
        });
    let xmp = crate::metadata::with_iim_captions(path, xmp);
    let from_exif = || {
        exif.clone()
            .and_then(|mut chunk| ExifBlock::new(&mut chunk)?.resolution())
    };
    // A container's own field first: EXIF beside it is often a camera's untouched 72 dpi.
    let resolution = match container_ext(path).as_str() {
        "tif" | "tiff" => Resolution::of_first_tiff_page(path),
        "jpg" | "jpeg" => Resolution::of_jfif(path).or_else(from_exif),
        "png" => Resolution::of_png(path).or_else(from_exif),
        _ => from_exif(),
    }
    .map(|resolution| resolution.turned(orientation.into()));
    (
        orientation,
        CarriedMetadata {
            icc,
            exif: exif.map(upright_exif),
            xmp: xmp.map(|packet| upright_xmp(packet, orientation)),
            xmp_left_in: (!carried.complete).then(|| path.to_string()),
            resolution,
        },
    )
}

/// The JPEG XL at `path` from `reader`, frame and metadata in one pass.
fn read_jxl(path: &str, reader: impl std::io::Read) -> CommandResult<PixelSource> {
    let (image, mut decoder) = crate::commands::image::jxl_frame_and_decoder(reader)?;
    let metadata = match decoder.load_aux_boxes() {
        Ok(()) => {
            let (icc, embedded) = jxl_metadata(decoder.image());
            carried_foreign(path, icc, embedded)
        }
        Err(_) => CarriedMetadata::default(),
    };
    Ok(PixelSource { image, metadata })
}

/// The profile and boxes of a JPEG XL read as far as its metadata.
fn jxl_metadata(image: &jxl_oxide::JxlImage) -> (Option<Vec<u8>>, crate::bmff_metadata::Embedded) {
    // `jxl_frame` converts CMYK to sRGB, which needs no profile.
    let icc = (!image.pixel_format().has_black()).then(|| image.rendered_icc());
    (icc, crate::bmff_metadata::jxl(image))
}

/// Metadata of a JPEG XL or of a format [`crate::commands::image::foreign_codec_frame`] decodes,
/// orientation reset for the upright frame. A sidecar packet is merged over the embedded one.
fn foreign_codec_metadata(path: &str, ext: &str) -> Option<CarriedMetadata> {
    let (icc, embedded) = match ext {
        "jxl" => jxl_metadata(crate::bmff_metadata::jxl_with_boxes(path)?.image()),
        #[cfg(target_os = "windows")]
        "heic" | "heif" | "avif" => (
            crate::windows_wic::color_profile(path),
            crate::bmff_metadata::heif(path),
        ),
        _ => return None,
    };
    Some(carried_foreign(path, icc, embedded))
}

fn carried_foreign(
    path: &str,
    icc: Option<Vec<u8>>,
    embedded: crate::bmff_metadata::Embedded,
) -> CarriedMetadata {
    let crate::bmff_metadata::Embedded { exif, xmp } = embedded;
    // EXIF fields follow the stored axes, which its orientation tag turns.
    let resolution = exif.clone().and_then(|mut chunk| {
        let turn = Orientation::from_exif_chunk(&chunk).unwrap_or(Orientation::NoTransforms);
        Some(
            ExifBlock::new(&mut chunk)?
                .resolution()?
                .turned(turn.into()),
        )
    });
    CarriedMetadata {
        icc,
        exif: exif.map(upright_exif),
        // The packet the viewer shows: the sidecar merged over the embedded one.
        xmp: crate::xmp::with_sidecar(path, xmp).map(without_xmp_orientation),
        xmp_left_in: None,
        resolution,
    }
}

/// Frame `frame` of the file. A later TIFF page carries its own profile, XMP and resolution,
/// other later frames carry nothing: the EXIF of a multi-frame file describes the whole file.
pub(crate) fn read_frame(path: &str, frame: u32) -> CommandResult<PixelSource> {
    if frame == 0 {
        return read(path);
    }
    let image = crate::frames::extract_frame(path, frame)?;
    let metadata = match container_ext(path).as_str() {
        "tif" | "tiff" => crate::frame_rewrite::tiff_page_metadata(path, frame)
            .map_or_else(|_| CarriedMetadata::default(), CarriedMetadata::from),
        _ => CarriedMetadata::default(),
    };
    Ok(PixelSource { image, metadata })
}

/// Frame `frame` as dialogs list it ([`crate::frames::extract_frame`]). A TIFF page comes
/// from [`read_frame`] with its tags, frames of other formats carry nothing.
pub(crate) fn read_listed_frame(path: &str, frame: u32) -> CommandResult<PixelSource> {
    if matches!(container_ext(path).as_str(), "tif" | "tiff") {
        return read_frame(path, frame);
    }
    Ok(PixelSource {
        image: crate::frames::extract_frame(path, frame)?,
        metadata: CarriedMetadata::default(),
    })
}

impl From<crate::frame_rewrite::PageMetadata> for CarriedMetadata {
    fn from(page: crate::frame_rewrite::PageMetadata) -> Self {
        let crate::frame_rewrite::PageMetadata {
            icc,
            xmp,
            resolution,
        } = page;
        Self {
            icc,
            exif: None,
            xmp,
            xmp_left_in: None,
            resolution,
        }
    }
}

fn upright_exif(mut chunk: Vec<u8>) -> Vec<u8> {
    let _ = Orientation::remove_from_exif_chunk(&mut chunk);
    if let Some(length) = ExifBlock::new(&mut chunk).and_then(|mut block| block.drop_thumbnail()) {
        chunk.truncate(length);
    }
    chunk
}

/// The EXIF block `chunk` (empty for none) rebuilt by `little_exif` with the density fields
/// [`ExifBlock`] cannot add. `None` if the block does not parse.
fn with_resolution_fields(chunk: &[u8], resolution: Resolution) -> Option<Vec<u8>> {
    use little_exif::exif_tag::ExifTag;
    use little_exif::filetype::FileExtension;
    use little_exif::metadata::Metadata;
    use little_exif::rational::uR64;

    let mut metadata = if chunk.is_empty() {
        Metadata::new()
    } else {
        Metadata::new_from_vec(&chunk.to_vec(), FileExtension::TIFF).ok()?
    };
    let fraction = |(nominator, denominator): (u32, u32)| {
        vec![uR64 {
            nominator,
            denominator,
        }]
    };
    metadata.set_tag(ExifTag::XResolution(fraction(resolution.x())));
    metadata.set_tag(ExifTag::YResolution(fraction(resolution.y())));
    metadata.set_tag(ExifTag::ResolutionUnit(vec![resolution.unit()]));
    metadata.encode().ok()
}

fn exif_without_gps(mut chunk: Vec<u8>) -> Option<Vec<u8>> {
    ExifBlock::new(&mut chunk)?.drop_gps()?;
    Some(chunk)
}

pub(crate) fn upright_xmp(packet: String, orientation: Orientation) -> String {
    if orientation == Orientation::NoTransforms {
        return packet;
    }
    without_xmp_orientation(packet)
}

/// A packet that fails to parse is kept as is: erasing it for one tag would lose the rest.
fn without_xmp_orientation(packet: String) -> String {
    match crate::xmp::patch(&packet, &[(crate::xmp::TIFF_ORIENTATION, None)]) {
        Some((patched, _)) => patched,
        None => packet,
    }
}

impl CarriedMetadata {
    pub(crate) fn is_empty(&self) -> bool {
        self.icc.is_none() && self.exif.is_none() && self.xmp.is_none() && self.resolution.is_none()
    }

    /// Metadata for the frame after `orientation` turns it.
    pub(crate) fn turned(self, orientation: crate::utils::Orientation) -> Self {
        Self {
            resolution: self
                .resolution
                .map(|resolution| resolution.turned(orientation)),
            ..self
        }
    }

    /// Metadata without the source's pixel density, for output that is not the source's pixel
    /// grid turned or scaled as a whole.
    pub(crate) fn without_resolution(self) -> Self {
        Self {
            resolution: None,
            ..self
        }
    }

    /// Fails if the result would replace its own source while part of the source's XMP is not
    /// carried: the write would erase what could not be read. Another file may go without it.
    pub(crate) fn refuse_xmp_loss(&self, edit: &FileEdit) -> CommandResult<()> {
        match &self.xmp_left_in {
            Some(source) if edit.targets(source) => {
                let name = std::path::Path::new(source)
                    .file_name()
                    .map_or_else(|| source.into(), |name| name.to_string_lossy());
                Err(CommandError::new(
                    ErrorCode::ExifReadFailed,
                    format!(
                        "The XMP packet of {source} cannot be read whole, so it is left untouched"
                    ),
                )
                .with("name", name))
            }
            _ => Ok(()),
        }
    }

    /// Metadata without the profile, for pixels already converted to sRGB.
    pub(crate) fn without_profile(self) -> Self {
        Self { icc: None, ..self }
    }

    /// Metadata without capture coordinates. An EXIF block or XMP packet that fails to parse is
    /// dropped whole, since it may still hold coordinates.
    pub(crate) fn without_gps(self) -> Self {
        Self {
            exif: self.exif.and_then(exif_without_gps),
            xmp: self.xmp.and_then(|packet| crate::xmp::without_gps(&packet)),
            ..self
        }
    }

    /// Metadata without place names, which live only in XMP. A packet that fails to parse is
    /// dropped whole, as in [`Self::without_gps`].
    pub(crate) fn without_place_names(self) -> Self {
        Self {
            xmp: self
                .xmp
                .and_then(|packet| crate::xmp::without_place_names(&packet)),
            ..self
        }
    }

    /// Hands ICC and EXIF to the encoder of a `width`×`height` frame; an encoder that rejects them
    /// goes without.
    fn hand_to<E: ImageEncoder>(&self, encoder: &mut E, width: u32, height: u32) {
        if let Some(icc) = &self.icc {
            let _ = encoder.set_icc_profile(icc.clone());
        }
        if let Some(exif) = self.exif_for(width, height) {
            let _ = encoder.set_exif_metadata(exif);
        }
    }

    /// The EXIF block with the pixel dimensions of a `width`×`height` frame and the carried
    /// resolution.
    pub(crate) fn exif_for(&self, width: u32, height: u32) -> Option<Vec<u8>> {
        let mut exif = self.exif.clone()?;
        let mut lacks_resolution = false;
        if let Some(mut block) = ExifBlock::new(&mut exif) {
            let _ = block.set_pixel_dimensions(width, height);
            if let Some(resolution) = self.resolution {
                let _ = block.set_resolution(resolution);
                lacks_resolution = block.resolution() != Some(resolution);
            }
        }
        if lacks_resolution && let Some(resolution) = self.resolution {
            return Some(with_resolution_fields(&exif, resolution).unwrap_or(exif));
        }
        Some(exif)
    }

    /// Header of an APNG with `width`×`height` frames that carries this metadata.
    pub(crate) fn apng_header(
        &self,
        plays: u32,
        compression: png::Compression,
        (width, height): (u32, u32),
    ) -> crate::timelapse::AnimationHeader {
        crate::timelapse::AnimationHeader {
            plays,
            icc: self.icc.clone(),
            exif: self.exif_for(width, height),
            density: self.resolution.map(Resolution::png_dimensions),
            xmp: self.xmp.clone(),
            compression,
            keeps_repeats: true,
        }
    }

    /// Whether a PNG from the `image` encoder needs [`Self::finish_png`].
    pub(crate) fn completes_png(&self) -> bool {
        self.xmp.is_some() || self.resolution.is_some()
    }

    /// Adds the `pHYs` chunk and the XMP packet to an encoded PNG, which its encoder cannot write.
    pub(crate) fn finish_png(&self, mut encoded: Vec<u8>) -> CommandResult<Vec<u8>> {
        if let Some(resolution) = self.resolution {
            encoded = resolution.into_png(encoded);
        }
        self.with_xmp(ImageFormat::Png, encoded)
    }

    /// Inserts the XMP packet into an encoded JPEG or PNG, other containers come back unchanged.
    fn with_xmp(&self, format: ImageFormat, encoded: Vec<u8>) -> CommandResult<Vec<u8>> {
        match &self.xmp {
            Some(packet) => crate::xmp::embed_packet(format, encoded, packet),
            None => Ok(encoded),
        }
    }

    /// Adds ICC, EXIF and XMP chunks to an encoded WebP with a `width`×`height` canvas. A
    /// density without EXIF gets an EXIF block, as WebP has no field for it.
    pub(crate) fn embed_in_webp(
        &self,
        mut webp: Vec<u8>,
        (width, height): (u32, u32),
    ) -> CommandResult<Vec<u8>> {
        let failed = "Failed to write WebP metadata";
        if let Some(icc) = &self.icc {
            webp = webpx::embed_icc(&webp, icc).context(failed)?;
        }
        let exif = self.exif_for(width, height).or_else(|| {
            self.resolution
                .and_then(|resolution| with_resolution_fields(&[], resolution))
        });
        if let Some(exif) = exif {
            webp = webpx::embed_exif(&webp, &exif).context(failed)?;
        }
        if let Some(packet) = &self.xmp {
            webp = webpx::embed_xmp(&webp, packet.as_bytes()).context(failed)?;
        }
        Ok(webp)
    }

    /// Encodes the frame as `format` with default encoder settings and writes it with the
    /// metadata; formats without room for metadata are written without it.
    pub(crate) fn encode(
        &self,
        image: &DynamicImage,
        format: ImageFormat,
        writer: &mut impl Write,
    ) -> CommandResult<()> {
        let encoder = match format {
            ImageFormat::Jpeg => MetadataEncoder::Jpeg { quality: None },
            ImageFormat::Png => MetadataEncoder::Png {
                compression: CompressionType::default(),
                filter: FilterType::default(),
            },
            ImageFormat::Tiff => MetadataEncoder::Tiff,
            _ => {
                let mut encoded = Cursor::new(Vec::new());
                image
                    .write_to(&mut encoded, format)
                    .map_err(|e| CommandError::from(e).context("Failed to save image"))?;
                let mut encoded = encoded.into_inner();
                if format == ImageFormat::WebP {
                    encoded = self.embed_in_webp(encoded, (image.width(), image.height()))?;
                }
                return writer.write_all(&encoded).context("Failed to write image");
            }
        };
        self.encode_with(image, encoder, writer)
    }

    /// Encodes the frame with its metadata. The XMP of a JPEG or PNG and the PNG density
    /// are inserted after encoding, the rest goes through the encoder.
    pub(crate) fn encode_with(
        &self,
        image: &DynamicImage,
        encoder: MetadataEncoder,
        writer: &mut impl Write,
    ) -> CommandResult<()> {
        let completed_after = match encoder {
            MetadataEncoder::Jpeg { .. } => self.xmp.is_some(),
            MetadataEncoder::Png { .. } => self.completes_png(),
            MetadataEncoder::Tiff => false,
        };
        if !completed_after {
            return self.encode_to(image, encoder, writer);
        }

        let mut encoded = Vec::new();
        self.encode_to(image, encoder, &mut encoded)?;
        let bytes = match encoder {
            MetadataEncoder::Png { .. } => self.finish_png(encoded)?,
            _ => self.with_xmp(encoder.format(), encoded)?,
        };
        writer.write_all(&bytes).context("Failed to write image")
    }

    fn encode_to(
        &self,
        image: &DynamicImage,
        encoder: MetadataEncoder,
        out: &mut impl Write,
    ) -> CommandResult<()> {
        let save_failed = |e| CommandError::from(e).context("Failed to save image");
        let (width, height) = (image.width(), image.height());
        match encoder {
            MetadataEncoder::Jpeg { quality } => {
                let mut encoder = match quality {
                    Some(quality) => JpegEncoder::new_with_quality(out, quality),
                    None => JpegEncoder::new(out),
                };
                if let Some(resolution) = self.resolution {
                    encoder.set_pixel_density(resolution.jfif());
                }
                self.hand_to(&mut encoder, width, height);
                image.write_with_encoder(encoder).map_err(save_failed)
            }
            MetadataEncoder::Png {
                compression,
                filter,
            } => {
                let mut encoder = PngEncoder::new_with_quality(out, compression, filter);
                self.hand_to(&mut encoder, width, height);
                image.write_with_encoder(encoder).map_err(save_failed)
            }
            MetadataEncoder::Tiff => {
                let tags = crate::tiff_write::PageTags {
                    icc: self.icc.as_deref(),
                    xmp: self.xmp.as_deref(),
                    resolution: self.resolution,
                };
                crate::tiff_write::write_single(image, &tags, out)
            }
        }
    }
}

/// PNG encoder for transient frames (designer output, viewer render cache) that favors speed over
/// size: the default adaptive filter tries five filters per row, which takes seconds at 24 MP.
pub(crate) fn transient_png_encoder<W: Write>(writer: W) -> PngEncoder<W> {
    PngEncoder::new_with_quality(writer, CompressionType::Fast, FilterType::NoFilter)
}

/// WebP frame side limit.
pub(crate) const WEBP_MAX_SIDE: u32 = 16383;

/// Static lossy WebP with `quality` clamped to 1..=100. Animation is encoded separately, frame by
/// frame.
pub(crate) fn encode_lossy_webp<S: webpx::Stop>(
    image: &DynamicImage,
    quality: u8,
    stop: S,
) -> CommandResult<Vec<u8>> {
    encode_static_webp(image, stop, |encoder| {
        encoder.quality(f32::from(quality.clamp(1, 100)))
    })
}

pub(crate) fn encode_lossless_webp<S: webpx::Stop>(
    image: &DynamicImage,
    stop: S,
) -> CommandResult<Vec<u8>> {
    encode_static_webp(image, stop, |encoder| encoder.lossless(true))
}

fn encode_static_webp<S: webpx::Stop>(
    image: &DynamicImage,
    stop: S,
    configure: impl FnOnce(webpx::Encoder<'_>) -> webpx::Encoder<'_>,
) -> CommandResult<Vec<u8>> {
    let rgba = match image {
        DynamicImage::ImageRgba8(rgba) => std::borrow::Cow::Borrowed(rgba),
        other => std::borrow::Cow::Owned(other.to_rgba8()),
    };
    configure(webpx::Encoder::new_rgba(
        rgba.as_raw(),
        rgba.width(),
        rgba.height(),
    ))
    .encode(stop)
    .context("Failed to encode WebP")
}

/// Encoder of a container that holds metadata (see the module table).
#[derive(Clone, Copy)]
pub(crate) enum MetadataEncoder {
    /// `None` uses the quality of [`JpegEncoder::new`].
    Jpeg {
        quality: Option<u8>,
    },
    Png {
        compression: CompressionType,
        filter: FilterType,
    },
    Tiff,
}

impl MetadataEncoder {
    fn format(self) -> ImageFormat {
        match self {
            Self::Jpeg { .. } => ImageFormat::Jpeg,
            Self::Png { .. } => ImageFormat::Png,
            Self::Tiff => ImageFormat::Tiff,
        }
    }
}

/// Raw EXIF block, a TIFF header and its directories as the decoder returns it. Values are edited
/// in place and the block is never rebuilt, so all offsets stay valid.
struct ExifBlock<'a> {
    data: &'a mut [u8],
    little_endian: bool,
}

const TAG_EXIF_IFD: u16 = 0x8769;
const TAG_GPS_IFD: u16 = 0x8825;
const TAG_PIXEL_X_DIMENSION: u16 = 0xA002;
const TAG_PIXEL_Y_DIMENSION: u16 = 0xA003;
const TAG_STRIP_OFFSETS: u16 = 0x0111;
const TAG_STRIP_BYTE_COUNTS: u16 = 0x0117;
const TAG_JPEG_INTERCHANGE_FORMAT: u16 = 0x0201;
const TAG_JPEG_INTERCHANGE_FORMAT_LENGTH: u16 = 0x0202;
const TAG_X_RESOLUTION: u16 = 0x011A;
const TAG_Y_RESOLUTION: u16 = 0x011B;
const TAG_RESOLUTION_UNIT: u16 = 0x0128;
const TIFF_HEADER_SIZE: usize = 8;
const TYPE_SHORT: u16 = 3;
const TYPE_LONG: u16 = 4;
const TYPE_RATIONAL: u16 = 5;
const ENTRY_SIZE: usize = 12;

impl<'a> ExifBlock<'a> {
    fn new(data: &'a mut [u8]) -> Option<Self> {
        let little_endian = match data.get(..4)? {
            [0x49, 0x49, 42, 0] => true,
            [0x4D, 0x4D, 0, 42] => false,
            _ => return None,
        };
        Some(Self {
            data,
            little_endian,
        })
    }

    fn u16_at(&self, at: usize) -> Option<u16> {
        let &[a, b] = self.data.get(at..at.checked_add(2)?)? else {
            return None;
        };
        Some(if self.little_endian {
            u16::from_le_bytes([a, b])
        } else {
            u16::from_be_bytes([a, b])
        })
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

    fn put(&mut self, at: usize, bytes: &[u8]) -> Option<()> {
        self.data
            .get_mut(at..at.checked_add(bytes.len())?)?
            .copy_from_slice(bytes);
        Some(())
    }

    fn put_u16(&mut self, at: usize, value: u16) -> Option<()> {
        let bytes = if self.little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        };
        self.put(at, &bytes)
    }

    fn put_u32(&mut self, at: usize, value: u32) -> Option<()> {
        let bytes = if self.little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        };
        self.put(at, &bytes)
    }

    fn first_ifd(&self) -> Option<usize> {
        usize::try_from(self.u32_at(4)?).ok()
    }

    /// Offset of the `tag` entry in the directory at offset `ifd`.
    fn entry(&self, ifd: usize, tag: u16) -> Option<usize> {
        let count = usize::from(self.u16_at(ifd)?);
        self.entries(ifd, tag, count).next()
    }

    fn entries(&self, ifd: usize, tag: u16, count: usize) -> impl Iterator<Item = usize> + '_ {
        (0..count)
            .map(move |index| ifd + 2 + index * ENTRY_SIZE)
            .filter(move |&entry| self.u16_at(entry) == Some(tag))
    }

    /// Unlinks the thumbnail directory and zeroes it and the thumbnail bytes. Returns the length
    /// the block can be cut to when the thumbnail was at the very end.
    fn drop_thumbnail(&mut self) -> Option<usize> {
        let ifd = self.first_ifd()?;
        let count = usize::from(self.u16_at(ifd)?);
        let link = ifd.checked_add(2 + count * ENTRY_SIZE)?;
        let thumbnail = usize::try_from(self.u32_at(link)?).ok()?;
        self.put_u32(link, 0)?;
        if thumbnail == 0 {
            return Some(self.data.len());
        }
        let mut length = self.data.len();
        for (offsets, lengths) in [
            (
                TAG_JPEG_INTERCHANGE_FORMAT,
                TAG_JPEG_INTERCHANGE_FORMAT_LENGTH,
            ),
            (TAG_STRIP_OFFSETS, TAG_STRIP_BYTE_COUNTS),
        ] {
            let (Some(offsets), Some(lengths)) = (
                self.entry(thumbnail, offsets)
                    .and_then(|entry| self.values(entry)),
                self.entry(thumbnail, lengths)
                    .and_then(|entry| self.values(entry)),
            ) else {
                continue;
            };
            for (start, size) in offsets.into_iter().zip(lengths) {
                let end = start.saturating_add(size).min(self.data.len());
                if start >= TIFF_HEADER_SIZE
                    && let Some(bytes) = self.data.get_mut(start..end)
                {
                    bytes.fill(0);
                    if end == length {
                        length = start;
                    }
                }
            }
        }
        self.erase_directory(thumbnail)?;
        Some(length)
    }

    /// Numbers of a SHORT or LONG entry, stored inline or as an array at its offset.
    fn values(&self, entry: usize) -> Option<Vec<usize>> {
        let size = match self.u16_at(entry + 2)? {
            TYPE_SHORT => 2,
            TYPE_LONG => 4,
            _ => return None,
        };
        let count = usize::try_from(self.u32_at(entry + 4)?).ok()?;
        let start = if count.checked_mul(size)? <= 4 {
            entry + 8
        } else {
            usize::try_from(self.u32_at(entry + 8)?).ok()?
        };
        (0..count)
            .map(|index| {
                let at = start.checked_add(index * size)?;
                if size == 2 {
                    self.u16_at(at).map(usize::from)
                } else {
                    usize::try_from(self.u32_at(at)?).ok()
                }
            })
            .collect()
    }

    /// Updates `PixelXDimension` and `PixelYDimension` if present, so they do not keep the
    /// source size after a resize.
    fn set_pixel_dimensions(&mut self, width: u32, height: u32) -> Option<()> {
        let pointer = self.entry(self.first_ifd()?, TAG_EXIF_IFD)?;
        let exif_ifd = usize::try_from(self.u32_at(pointer + 8)?).ok()?;
        for (tag, value) in [
            (TAG_PIXEL_X_DIMENSION, width),
            (TAG_PIXEL_Y_DIMENSION, height),
        ] {
            let Some(entry) = self.entry(exif_ifd, tag) else {
                continue;
            };
            if self.u32_at(entry + 4) != Some(1) {
                continue;
            }
            match self.u16_at(entry + 2) {
                Some(TYPE_SHORT) => {
                    if let Ok(value) = u16::try_from(value) {
                        self.put_u16(entry + 8, value)?;
                    }
                }
                Some(TYPE_LONG) => self.put_u32(entry + 8, value)?,
                _ => {}
            }
        }
        Some(())
    }

    /// Offset of the value of the single RATIONAL `tag` in the first directory.
    fn rational_at(&self, tag: u16) -> Option<usize> {
        let entry = self.entry(self.first_ifd()?, tag)?;
        if self.u16_at(entry + 2) != Some(TYPE_RATIONAL) || self.u32_at(entry + 4) != Some(1) {
            return None;
        }
        usize::try_from(self.u32_at(entry + 8)?).ok()
    }

    /// Offset of the inline value of the single SHORT `ResolutionUnit` in the first directory.
    fn unit_at(&self) -> Option<usize> {
        let entry = self.entry(self.first_ifd()?, TAG_RESOLUTION_UNIT)?;
        (self.u16_at(entry + 2) == Some(TYPE_SHORT) && self.u32_at(entry + 4) == Some(1))
            .then_some(entry + 8)
    }

    /// `XResolution`, `YResolution` and `ResolutionUnit` of the image, not of the thumbnail.
    fn resolution(&self) -> Option<Resolution> {
        let fraction = |tag| {
            let at = self.rational_at(tag)?;
            Some((self.u32_at(at)?, self.u32_at(at + 4)?))
        };
        let unit = self
            .unit_at()
            .and_then(|at| self.u16_at(at))
            .unwrap_or(crate::resolution::UNIT_INCH);
        Resolution::new(
            fraction(TAG_X_RESOLUTION)?,
            fraction(TAG_Y_RESOLUTION)?,
            unit,
        )
    }

    /// Stores `resolution` in the fields the block has. A missing field stays missing, since the
    /// block is not rebuilt.
    fn set_resolution(&mut self, resolution: Resolution) -> Option<()> {
        for (tag, (numerator, denominator)) in [
            (TAG_X_RESOLUTION, resolution.x()),
            (TAG_Y_RESOLUTION, resolution.y()),
        ] {
            if let Some(at) = self.rational_at(tag) {
                self.put_u32(at, numerator)?;
                self.put_u32(at + 4, denominator)?;
            }
        }
        if let Some(at) = self.unit_at() {
            self.put_u16(at, resolution.unit())?;
        }
        Some(())
    }

    /// Unlinks the GPS directory and zeroes it and its values. `None` if the block does not parse
    /// or points to several GPS directories, so it may still hold coordinates.
    fn drop_gps(&mut self) -> Option<()> {
        let ifd = self.first_ifd()?;
        let count = usize::from(self.u16_at(ifd)?);
        let entries_end = ifd.checked_add(2 + count * ENTRY_SIZE)?;
        self.u32_at(entries_end)?;
        let pointer = {
            let mut pointers = self.entries(ifd, TAG_GPS_IFD, count);
            match (pointers.next(), pointers.next()) {
                (None, _) => return Some(()),
                (Some(pointer), None) => pointer,
                (Some(_), Some(_)) => return None,
            }
        };
        self.erase_directory(usize::try_from(self.u32_at(pointer + 8)?).ok()?)?;
        let tail_end = entries_end + 4;
        self.data
            .copy_within(pointer + ENTRY_SIZE..tail_end, pointer);
        self.data.get_mut(tail_end - ENTRY_SIZE..tail_end)?.fill(0);
        self.put_u16(ifd, u16::try_from(count - 1).ok()?)
    }

    /// Zeroes the directory at offset `ifd` and the values its entries store out of line.
    fn erase_directory(&mut self, ifd: usize) -> Option<()> {
        let count = usize::from(self.u16_at(ifd)?);
        let entries_end = ifd.checked_add(2 + count * ENTRY_SIZE)?;
        self.data.get(ifd..entries_end)?;
        for entry in (0..count).map(|index| ifd + 2 + index * ENTRY_SIZE) {
            let size = type_size(self.u16_at(entry + 2)?)?
                .checked_mul(usize::try_from(self.u32_at(entry + 4)?).ok()?)?;
            if size > 4 {
                let at = usize::try_from(self.u32_at(entry + 8)?).ok()?;
                self.data.get_mut(at..at.checked_add(size)?)?.fill(0);
            }
        }
        let end = entries_end.saturating_add(4).min(self.data.len());
        self.data.get_mut(ifd..end)?.fill(0);
        Some(())
    }
}

/// Bytes per value of a TIFF entry type; `None` for an unknown type, whose value extent is unknown.
fn type_size(kind: u16) -> Option<usize> {
    match kind {
        1 | 2 | 6 | 7 => Some(1),
        3 | 8 => Some(2),
        4 | 9 | 11 | 13 => Some(4),
        5 | 10 | 12 => Some(8),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Little-endian EXIF block: orientation 6 and an EXIF subdirectory with 40×20 dimensions, and
    /// a second directory standing in for a thumbnail.
    fn sample_exif() -> Vec<u8> {
        let mut data = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        // First directory at offset 8: two entries and a link to the next.
        data.extend_from_slice(&2u16.to_le_bytes());
        data.extend_from_slice(&0x0112u16.to_le_bytes());
        data.extend_from_slice(&TYPE_SHORT.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&[6, 0, 0, 0]);
        data.extend_from_slice(&TAG_EXIF_IFD.to_le_bytes());
        data.extend_from_slice(&TYPE_LONG.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&38u32.to_le_bytes());
        data.extend_from_slice(&68u32.to_le_bytes());
        // EXIF subdirectory at offset 38.
        data.extend_from_slice(&2u16.to_le_bytes());
        data.extend_from_slice(&TAG_PIXEL_X_DIMENSION.to_le_bytes());
        data.extend_from_slice(&TYPE_SHORT.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&[40, 0, 0, 0]);
        data.extend_from_slice(&TAG_PIXEL_Y_DIMENSION.to_le_bytes());
        data.extend_from_slice(&TYPE_LONG.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&20u32.to_le_bytes());
        data.extend_from_slice(&0u32.to_le_bytes());
        // Second directory at offset 68, empty but linked.
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&0u32.to_le_bytes());
        data
    }

    /// EXIF block with a GPS directory at bytes 50..92 whose latitude is three out-of-line
    /// fractions at offset 68; the EXIF subdirectory is at 92 and the second directory at 110.
    fn exif_with_gps() -> Vec<u8> {
        let mut data = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        data.extend_from_slice(&3u16.to_le_bytes());
        data.extend_from_slice(&0x0112u16.to_le_bytes());
        data.extend_from_slice(&TYPE_SHORT.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&[6, 0, 0, 0]);
        data.extend_from_slice(&TAG_GPS_IFD.to_le_bytes());
        data.extend_from_slice(&TYPE_LONG.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&50u32.to_le_bytes());
        data.extend_from_slice(&TAG_EXIF_IFD.to_le_bytes());
        data.extend_from_slice(&TYPE_LONG.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&92u32.to_le_bytes());
        data.extend_from_slice(&110u32.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&0x0002u16.to_le_bytes());
        data.extend_from_slice(&5u16.to_le_bytes());
        data.extend_from_slice(&3u32.to_le_bytes());
        data.extend_from_slice(&68u32.to_le_bytes());
        data.extend_from_slice(&0u32.to_le_bytes());
        for value in [31u32, 1, 0, 1, 0, 1] {
            data.extend_from_slice(&value.to_le_bytes());
        }
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&TAG_PIXEL_X_DIMENSION.to_le_bytes());
        data.extend_from_slice(&TYPE_SHORT.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&[40, 0, 0, 0]);
        data.extend_from_slice(&0u32.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&0u32.to_le_bytes());
        data
    }

    /// EXIF block with a JPEG thumbnail: its directory is bytes 26..56, the thumbnail six bytes
    /// from 56, and `trailer` follows.
    fn exif_with_thumbnail(trailer: &[u8]) -> Vec<u8> {
        let mut data = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&0x0112u16.to_le_bytes());
        data.extend_from_slice(&TYPE_SHORT.to_le_bytes());
        data.extend_from_slice(&1u32.to_le_bytes());
        data.extend_from_slice(&[6, 0, 0, 0]);
        data.extend_from_slice(&26u32.to_le_bytes());
        data.extend_from_slice(&2u16.to_le_bytes());
        for (tag, value) in [
            (TAG_JPEG_INTERCHANGE_FORMAT, 56u32),
            (TAG_JPEG_INTERCHANGE_FORMAT_LENGTH, 6),
        ] {
            data.extend_from_slice(&tag.to_le_bytes());
            data.extend_from_slice(&TYPE_LONG.to_le_bytes());
            data.extend_from_slice(&1u32.to_le_bytes());
            data.extend_from_slice(&value.to_le_bytes());
        }
        data.extend_from_slice(&0u32.to_le_bytes());
        data.extend_from_slice(&[0xFF, 0xD8, 0x12, 0x34, 0xFF, 0xD9]);
        data.extend_from_slice(trailer);
        data
    }

    /// A thumbnail at the end of the block is cut off; in the middle it is zeroed so later
    /// offsets stay valid.
    #[test]
    fn dropping_the_thumbnail_erases_its_directory_and_bytes() {
        let tail = upright_exif(exif_with_thumbnail(&[]));
        assert_eq!(tail.len(), 56);
        assert!(tail[26..].iter().all(|&byte| byte == 0));

        let middle = upright_exif(exif_with_thumbnail(&[7, 7]));
        assert_eq!(middle.len(), 64);
        assert!(middle[26..62].iter().all(|&byte| byte == 0));
        assert_eq!(middle[62..], [7, 7]);
        let mut middle = middle;
        let block = ExifBlock::new(&mut middle).expect("block");
        assert_eq!(block.u32_at(8 + 2 + ENTRY_SIZE), Some(0));
    }

    #[test]
    fn dropping_gps_erases_the_directory_and_keeps_the_other_entries() {
        let mut chunk = exif_with_gps();
        ExifBlock::new(&mut chunk)
            .expect("block")
            .drop_gps()
            .expect("drop gps");

        assert!(chunk[50..92].iter().all(|&byte| byte == 0));
        assert_eq!(
            Orientation::from_exif_chunk(&chunk),
            Some(Orientation::Rotate90)
        );
        let block = ExifBlock::new(&mut chunk).expect("block");
        assert_eq!(block.u16_at(8), Some(2));
        assert_eq!(block.entry(8, TAG_GPS_IFD), None);
        let exif_ifd = block.entry(8, TAG_EXIF_IFD).expect("exif entry");
        assert_eq!(block.u32_at(exif_ifd + 8), Some(92));
        assert_eq!(block.u32_at(8 + 2 + 2 * ENTRY_SIZE), Some(110));
    }

    /// Readers may follow either pointer, and only one directory could be erased for certain.
    #[test]
    fn a_block_with_two_gps_directories_is_not_exported_without_gps() {
        let mut exif = exif_with_gps();
        let third_entry = TIFF_HEADER_SIZE + 2 + 2 * ENTRY_SIZE;
        ExifBlock::new(&mut exif)
            .expect("block")
            .put_u16(third_entry, TAG_GPS_IFD)
            .expect("second pointer");
        let metadata = CarriedMetadata {
            exif: Some(exif),
            ..CarriedMetadata::default()
        };

        let mut exported = Vec::new();
        metadata
            .without_gps()
            .encode(
                &DynamicImage::new_rgb8(8, 8),
                ImageFormat::Jpeg,
                &mut exported,
            )
            .expect("encode");

        assert!(
            !exported.windows(6).any(|window| window == b"Exif\0\0"),
            "neither set of coordinates may reach the file"
        );
    }

    #[test]
    fn an_upright_block_has_no_rotation_and_no_thumbnail() {
        let chunk = upright_exif(sample_exif());

        assert_eq!(
            Orientation::from_exif_chunk(&chunk),
            Some(Orientation::NoTransforms)
        );
        let mut chunk = chunk;
        let block = ExifBlock::new(&mut chunk).expect("block");
        assert_eq!(block.u32_at(8 + 2 + 2 * ENTRY_SIZE), Some(0));
    }

    #[test]
    fn pixel_dimensions_follow_the_new_frame_in_both_entry_types() {
        let mut chunk = sample_exif();
        ExifBlock::new(&mut chunk)
            .expect("block")
            .set_pixel_dimensions(320, 70000)
            .expect("dimensions");

        let block = ExifBlock::new(&mut chunk).expect("block");
        let x = block.entry(38, TAG_PIXEL_X_DIMENSION).expect("x entry");
        let y = block.entry(38, TAG_PIXEL_Y_DIMENSION).expect("y entry");
        assert_eq!(block.u16_at(x + 8), Some(320));
        assert_eq!(block.u32_at(y + 8), Some(70000));
    }

    /// The density is rewritten in the fields the block has, so a turned frame swaps them.
    #[test]
    fn the_resolution_of_a_block_is_read_and_rewritten_in_place() {
        let resolution =
            Resolution::new((204, 1), (98, 1), crate::resolution::UNIT_INCH).expect("resolution");
        let mut chunk = with_resolution_fields(&[], resolution).expect("new block");
        let turned = resolution.turned(crate::utils::Orientation::from_exif(6));

        let mut block = ExifBlock::new(&mut chunk).expect("block");
        assert_eq!(block.resolution(), Some(resolution));
        block.set_resolution(turned).expect("set resolution");
        assert_eq!(block.resolution(), Some(turned));
        assert_eq!(turned.x(), (98, 1));
    }

    /// A block without the density fields gets them and keeps its other fields.
    #[test]
    fn missing_resolution_fields_are_added() {
        let resolution =
            Resolution::new((300, 1), (300, 1), crate::resolution::UNIT_INCH).expect("resolution");
        let metadata = CarriedMetadata {
            exif: Some(sample_exif()),
            resolution: Some(resolution),
            ..CarriedMetadata::default()
        };

        let mut chunk = metadata.exif_for(40, 20).expect("exif");

        assert_eq!(
            Orientation::from_exif_chunk(&chunk),
            Some(Orientation::Rotate90)
        );
        let block = ExifBlock::new(&mut chunk).expect("block");
        assert_eq!(block.resolution(), Some(resolution));
    }

    #[test]
    fn a_truncated_block_does_not_panic() {
        let full = sample_exif();
        for length in 0..full.len() {
            let mut chunk = upright_exif(full[..length].to_vec());
            if let Some(mut block) = ExifBlock::new(&mut chunk) {
                let _ = block.set_pixel_dimensions(1, 1);
            }
        }
        let with_gps = exif_with_gps();
        for length in 0..with_gps.len() {
            let _ = exif_without_gps(with_gps[..length].to_vec());
        }
        let with_thumbnail = exif_with_thumbnail(&[]);
        for length in 0..with_thumbnail.len() {
            let _ = upright_exif(with_thumbnail[..length].to_vec());
        }
    }

    #[test]
    fn pixels_alone_match_the_frame_read_with_its_metadata() {
        let dir = tempfile::tempdir().expect("tempdir");
        let frame =
            image::RgbImage::from_fn(6, 4, |x, y| image::Rgb([x as u8 * 40, y as u8 * 60, 90]));
        for (name, format) in [
            ("turned.jpg", ImageFormat::Jpeg),
            ("turned.png", ImageFormat::Png),
        ] {
            let path = dir.path().join(name);
            let metadata = CarriedMetadata {
                exif: Some(sample_exif()),
                ..CarriedMetadata::default()
            };
            let mut file = std::fs::File::create(&path).expect("create source");
            metadata
                .encode(&DynamicImage::ImageRgb8(frame.clone()), format, &mut file)
                .expect("encode source");
            drop(file);
            let path = path.to_string_lossy();

            let pixels = read_pixels(&path).expect("read pixels");

            assert_eq!((pixels.width(), pixels.height()), (4, 6), "{name}");
            assert_eq!(pixels, read(&path).expect("read source").image, "{name}");
        }
    }

    /// JPEG whose title and city exist only in IIM.
    fn jpeg_with_iim_captions(dir: &std::path::Path) -> String {
        use crate::iptc::field;
        use crate::iptc::fixtures::{app13, iim, jpeg_with_segment, resource};

        let block = iim(&[(2, field::TITLE, b"Sunset"), (2, field::CITY, b"Sochi")]);
        jpeg_with_segment(dir, "stock.jpg", &app13(&resource(0x0404, &block)))
    }

    fn rewrite_as_jpeg(source: PixelSource, metadata: CarriedMetadata, path: &str) {
        let mut file = std::fs::File::create(path).expect("create result");
        metadata
            .encode(&source.image, ImageFormat::Jpeg, &mut file)
            .expect("encode result");
    }

    #[test]
    fn captions_only_in_iim_move_into_the_packet_of_the_result() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = jpeg_with_iim_captions(dir.path());
        let result = dir.path().join("result.jpg").to_string_lossy().to_string();

        let mut source = read(&path).expect("read source");
        let metadata = std::mem::take(&mut source.metadata);
        rewrite_as_jpeg(source, metadata, &result);

        let captions = crate::metadata::read(&result);
        assert!(crate::iptc::read(&result).is_empty());
        assert_eq!(captions.title, "Sunset");
        assert_eq!(captions.city, "Sochi");
    }

    #[test]
    fn place_names_from_iim_are_dropped_with_the_place_names_option() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = jpeg_with_iim_captions(dir.path());
        let result = dir.path().join("result.jpg").to_string_lossy().to_string();

        let mut source = read(&path).expect("read source");
        let metadata = std::mem::take(&mut source.metadata).without_place_names();
        rewrite_as_jpeg(source, metadata, &result);

        let captions = crate::metadata::read(&result);
        assert_eq!(captions.title, "Sunset");
        assert_eq!(captions.city, "");
    }

    /// A lossless 6×4 JPEG XL animation of three frames, red, green and blue, as a bare
    /// codestream encoded by libjxl.
    const JXL_ANIMATION: &[u8] = &[
        0xFF, 0x0A, 0x18, 0x40, 0x41, 0x13, 0x00, 0x88, 0x09, 0x08, 0x00, 0x01, 0x00, 0x54, 0x00,
        0x4B, 0x18, 0x8B, 0x15, 0xC2, 0x49, 0x42, 0xE5, 0x01, 0xC4, 0x08, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x30, 0x1F, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x00, 0x54, 0x00, 0x4B, 0x18, 0x8B,
        0x15, 0xC2, 0x49, 0x42, 0xE5, 0x01, 0x9C, 0x08, 0x00, 0x00, 0x30, 0x1F, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x08, 0x00, 0x05, 0x00, 0x54, 0x00, 0x4B, 0x18, 0x8B, 0x15, 0xC2, 0x49,
        0x43, 0x59, 0x9E, 0x08, 0x00, 0x00, 0x30, 0x04, 0x00, 0x00, 0x38, 0x24, 0x00, 0x00, 0x00,
    ];

    /// Gives a few bytes a call and counts them, so a test sees how far a decoder read.
    struct CountingReader<'a> {
        bytes: &'a [u8],
        read: &'a std::cell::Cell<usize>,
    }

    impl std::io::Read for CountingReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let count = buf.len().min(self.bytes.len()).min(4);
            let (given, rest) = self.bytes.split_at(count);
            buf[..count].copy_from_slice(given);
            self.bytes = rest;
            self.read.set(self.read.get() + count);
            Ok(count)
        }
    }

    #[test]
    fn a_jxl_is_read_once_and_no_further_than_its_metadata() {
        let read = std::cell::Cell::new(0);
        let reader = CountingReader {
            bytes: JXL_ANIMATION,
            read: &read,
        };

        let source = read_jxl("animation.jxl", reader).expect("read source");

        let frame = source.image.to_rgb8();
        assert_eq!(frame.dimensions(), (6, 4));
        assert_eq!(frame.get_pixel(5, 3).0, [200, 10, 10]);
        assert!(
            read.get() < JXL_ANIMATION.len(),
            "read {} of {} bytes",
            read.get(),
            JXL_ANIMATION.len()
        );
    }
}
