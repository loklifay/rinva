//! Edits written back over a file with several frames or pages: turns, flips, crops, resizing
//! and conversion into the same format.
//!
//! Turns, flips, inversion and crops without straightening move the stored pixels of GIF and APNG
//! frames, keeping offsets, delays, disposal, blending, palettes and bit depth. Resizing,
//! straightening and every WebP edit encode the composed frames anew. TIFF pages are edited one
//! by one with their own orientation, profile and XMP. Frames stream one at a time.

use crate::commands::cancel::StopToken;
use crate::commands::file_ops::write_image_atomic;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::FileEdit;
use crate::pixel_source::CarriedMetadata;
use crate::timelapse::{AnimationHeader, TimelapseEncoder, TimelapseFormat};
use crate::utils::{MAX_DECODE_ALLOC, Orientation, decode_limits, ensure_max_dimensions, ext_of};
use image::{DynamicImage, ImageDecoder, ImageFormat, RgbaImage};
use std::borrow::Cow;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;

/// Whether a write through `edit` replaces `source` itself while it holds several frames or pages.
/// A source with images [`rewrite`] cannot carry (HEIF and AVIF sequences and collections, JPEG XL
/// animation) is refused, since one frame written over it drops the rest.
pub(crate) fn replaces_frames(source: &str, edit: &FileEdit) -> CommandResult<bool> {
    replaces_frames_of(source, edit.targets(source))
}

/// [`replaces_frames`] for a write whose target is or is not `source`.
pub(crate) fn replaces_frames_of(source: &str, targets_source: bool) -> CommandResult<bool> {
    if !targets_source {
        return Ok(false);
    }
    if crate::frames::unpaged_image_count(source)?.is_some_and(|count| count > 1) {
        return Err(frames_would_be_lost(source));
    }
    Ok(crate::frames::frame_info(source)?.frame_count > 1)
}

pub(crate) fn frames_would_be_lost(source: &str) -> CommandError {
    let name = Path::new(source)
        .file_name()
        .map_or_else(|| source.into(), |name| name.to_string_lossy());
    CommandError::new(
        ErrorCode::FramesWouldBeLost,
        format!("Writing one frame over {source} would drop its other frames"),
    )
    .with("name", name)
}

/// Whether [`rewrite`] can write `source` back as `format`: the same container, all frames kept.
pub(crate) fn keeps_container(source: &str, format: ImageFormat) -> bool {
    matches!(
        (ext_of(source).as_str(), format),
        ("gif", ImageFormat::Gif)
            | ("png", ImageFormat::Png)
            | ("webp", ImageFormat::WebP)
            | ("tif" | "tiff", ImageFormat::Tiff)
    )
}

/// Whether [`convert_animation`] can write the animation `source` as `format`.
pub(crate) fn converts_animation(source: &str, format: ImageFormat) -> bool {
    matches!(ext_of(source).as_str(), "gif" | "png" | "webp")
        && matches!(
            format,
            ImageFormat::Gif | ImageFormat::Png | ImageFormat::WebP
        )
}

/// Pixel rectangle covering `x..x + width` and `y..y + height`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Rect {
    pub(crate) x: u32,
    pub(crate) y: u32,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

impl Rect {
    const fn of_size((width, height): (u32, u32)) -> Self {
        Self {
            x: 0,
            y: 0,
            width,
            height,
        }
    }

    fn right(self) -> u64 {
        u64::from(self.x) + u64::from(self.width)
    }

    fn bottom(self) -> u64 {
        u64::from(self.y) + u64::from(self.height)
    }

    /// `None` when the rectangles share no pixel.
    fn intersect(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let width =
            u32::try_from(self.right().min(other.right()).checked_sub(u64::from(x))?).ok()?;
        let height = u32::try_from(
            self.bottom()
                .min(other.bottom())
                .checked_sub(u64::from(y))?,
        )
        .ok()?;
        (width > 0 && height > 0).then_some(Self {
            x,
            y,
            width,
            height,
        })
    }

    /// Where the rectangle lands when `orientation` turns the `canvas` holding it.
    fn turned(self, orientation: Orientation, canvas: (u32, u32)) -> Self {
        let (ax, ay) = orientation.map_point((self.x, self.y), canvas);
        let far = (self.x + self.width - 1, self.y + self.height - 1);
        let (bx, by) = orientation.map_point(far, canvas);
        Self {
            x: ax.min(bx),
            y: ay.min(by),
            width: ax.abs_diff(bx) + 1,
            height: ay.abs_diff(by) + 1,
        }
    }
}

/// An edit that moves stored pixels one to one, so a frame keeps its encoding.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ExactEdit {
    /// Turns and flips of the displayed frame, which already has the file's own orientation.
    pub(crate) orientation: Orientation,
    pub(crate) invert: bool,
    /// Box on the turned frame, `None` keeps all of it.
    pub(crate) crop: Option<Rect>,
}

impl ExactEdit {
    pub(crate) const UNCHANGED: Self = Self {
        orientation: Orientation::IDENTITY,
        invert: false,
        crop: None,
    };
}

/// What happens to each frame or page.
pub(crate) struct FrameEdit<'a> {
    /// The edit as pixel moves, when it is one: GIF and APNG frames then keep their storage.
    pub(crate) exact: Option<ExactEdit>,
    /// The edit of one displayed frame, as the single-frame command applies it.
    pub(crate) frame: &'a dyn Fn(DynamicImage) -> CommandResult<DynamicImage>,
    /// The edit is defined for one frame size: pages of different sizes are refused.
    pub(crate) same_size_pages: bool,
}

/// Encoder settings a conversion chooses. The defaults lose nothing: WebP is lossless.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Encoding {
    /// Lossy WebP quality, 1..=100.
    pub(crate) webp_quality: Option<u8>,
    pub(crate) png_compression: png::Compression,
}

/// Writes `source`, held by `edit`, with `change` applied to every frame or page. A failure on
/// any frame leaves the file as it was.
pub(crate) fn rewrite(
    source: &str,
    edit: &FileEdit,
    change: &FrameEdit<'_>,
    encoding: Encoding,
    stop: Option<&StopToken>,
) -> CommandResult<()> {
    match ext_of(source).as_str() {
        "tif" | "tiff" => rewrite_pages(source, edit, change, stop),
        "gif" => match change.exact {
            Some(exact) => rewrite_gif(source, edit, exact, stop),
            None => {
                let header = AnimationHeader {
                    plays: crate::timelapse::gif_plays(gif_repeat(source)?),
                    icc: None,
                    exif: None,
                    keeps_repeats: true,
                };
                recompose(
                    source,
                    edit,
                    change,
                    image_frames(source)?,
                    Recomposed::Gif(header),
                    image::metadata::Orientation::NoTransforms,
                    stop,
                )
            }
        },
        "png" => {
            let (orientation, metadata) = crate::pixel_source::read_oriented_metadata(source);
            metadata.refuse_xmp_loss(edit)?;
            let apng = StoredApng::open(source)?;
            // A crop must be able to blank frames it removes, which an opaque layout cannot.
            if let Some(exact) = change.exact
                && (exact.crop.is_none() || apng.can_blank)
            {
                let exact = ExactEdit {
                    orientation: exact.orientation.after(orientation.into()),
                    ..exact
                };
                return apng.rewrite(edit, exact, &metadata, encoding, stop);
            }
            let plays = apng.plays;
            drop(apng);
            recompose(
                source,
                edit,
                change,
                image_frames(source)?,
                Recomposed::Apng(plays, &metadata),
                orientation,
                stop,
            )
        }
        "webp" => {
            let (orientation, _) = crate::pixel_source::read_oriented_metadata(source);
            let (loops, frames) = webp_frames(source)?;
            recompose(
                source,
                edit,
                change,
                frames,
                Recomposed::WebP(encoding.webp_quality, loops),
                orientation,
                stop,
            )
        }
        ext => Err(CommandError::new(
            ErrorCode::UnsupportedFormat,
            format!("Format .{ext} has no frames to rewrite"),
        )
        .with("format", ext)),
    }
}

fn interrupted(stop: Option<&StopToken>) -> CommandResult<()> {
    stop.map_or(Ok(()), StopToken::interrupted)
}

/// Where the stored frames of a `canvas` go under an [`ExactEdit`].
struct Plan {
    canvas: (u32, u32),
    orientation: Orientation,
    /// The kept part of the turned canvas.
    visible: Rect,
}

/// The part of a stored frame that stays, and its place on the result.
struct Placement {
    /// Within the stored frame.
    kept: Rect,
    /// On the result canvas.
    target: Rect,
    orientation: Orientation,
}

impl Plan {
    /// Fails if the crop box leaves the turned canvas.
    fn new(
        canvas: (u32, u32),
        orientation: Orientation,
        crop: Option<Rect>,
    ) -> CommandResult<Self> {
        let turned = Rect::of_size(orientation.dimensions(canvas));
        let visible = match crop {
            None => turned,
            Some(crop) if crop.intersect(turned) == Some(crop) => crop,
            Some(_) => {
                return Err(CommandError::new(
                    ErrorCode::RegionOutOfBounds,
                    "Crop region exceeds image bounds",
                ));
            }
        };
        Ok(Self {
            canvas,
            orientation,
            visible,
        })
    }

    fn size(&self) -> (u32, u32) {
        (self.visible.width, self.visible.height)
    }

    /// `None` when nothing of the frame at `stored` remains visible.
    fn place(&self, stored: Rect) -> Option<Placement> {
        let on_canvas = stored.intersect(Rect::of_size(self.canvas))?;
        let shown = on_canvas
            .turned(self.orientation, self.canvas)
            .intersect(self.visible)?;
        let kept = shown.turned(
            self.orientation.inverse(),
            self.orientation.dimensions(self.canvas),
        );
        Some(Placement {
            kept: Rect {
                x: kept.x - stored.x,
                y: kept.y - stored.y,
                ..kept
            },
            target: Rect {
                x: shown.x - self.visible.x,
                y: shown.y - self.visible.y,
                ..shown
            },
            orientation: self.orientation,
        })
    }
}

impl Placement {
    /// Pixels of a stored frame `width` pixels wide, `bytes` per pixel, cut and turned.
    fn pixels(&self, stored: &[u8], width: u32, bytes: usize) -> CommandResult<Vec<u8>> {
        let kept = cut(stored, width, bytes, self.kept)?;
        turn(
            &kept,
            (self.kept.width, self.kept.height),
            bytes,
            self.orientation,
        )
    }
}

fn short_frame() -> CommandError {
    CommandError::new(
        ErrorCode::DecodeFailed,
        "Frame holds fewer pixels than declared",
    )
}

fn cut(pixels: &[u8], width: u32, bytes: usize, rect: Rect) -> CommandResult<Vec<u8>> {
    let row = width as usize * bytes;
    let start = rect.x as usize * bytes;
    let length = rect.width as usize * bytes;
    let mut kept = Vec::with_capacity(length * rect.height as usize);
    for line in pixels
        .chunks_exact(row)
        .skip(rect.y as usize)
        .take(rect.height as usize)
    {
        kept.extend_from_slice(line.get(start..start + length).ok_or_else(short_frame)?);
    }
    if kept.len() != length * rect.height as usize {
        return Err(short_frame());
    }
    Ok(kept)
}

/// Pixels of a `width`×`height` image after `orientation`, `bytes` per pixel.
fn turn(
    pixels: &[u8],
    (width, height): (u32, u32),
    bytes: usize,
    orientation: Orientation,
) -> CommandResult<Vec<u8>> {
    if orientation == Orientation::IDENTITY {
        return Ok(pixels.to_vec());
    }
    let turned = orientation.dimensions((width, height));
    let back = orientation.inverse();
    // The source index of a turned pixel is affine in its coordinates.
    let index = |point: (u32, u32)| {
        let (x, y) = back.map_point(point, turned);
        i64::from(y) * i64::from(width) + i64::from(x)
    };
    let origin = index((0, 0));
    let step_x = if turned.0 > 1 {
        index((1, 0)) - origin
    } else {
        0
    };
    let step_y = if turned.1 > 1 {
        index((0, 1)) - origin
    } else {
        0
    };

    let mut out = Vec::with_capacity(pixels.len());
    for y in 0..i64::from(turned.1) {
        let row = origin + y * step_y;
        for x in 0..i64::from(turned.0) {
            let at = usize::try_from(row + x * step_x).map_err(|_| short_frame())? * bytes;
            out.extend_from_slice(pixels.get(at..at + bytes).ok_or_else(short_frame)?);
        }
    }
    Ok(out)
}

fn invert_palette(palette: &mut [u8]) {
    for channel in palette {
        *channel = !*channel;
    }
}

fn gif_side(side: u32) -> CommandResult<u16> {
    u16::try_from(side).map_err(|_| "GIF side exceeds 65535".into())
}

fn gif_decoder(source: &str) -> CommandResult<gif::Decoder<BufReader<File>>> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::Indexed);
    if let Some(limit) = std::num::NonZeroU64::new(MAX_DECODE_ALLOC) {
        options.set_memory_limit(gif::MemoryLimit::Bytes(limit));
    }
    let file = File::open(source).context("Failed to open GIF")?;
    Ok(options.read_info(BufReader::new(file))?)
}

/// The loop extension precedes the first frame, so the header read finds it.
fn gif_repeat(source: &str) -> CommandResult<gif::Repeat> {
    Ok(gif_decoder(source)?.repeat())
}

/// A transparent one-pixel frame: it keeps a cropped-away frame's delay and changes nothing.
fn blank_gif_frame(stored: &gif::Frame<'_>) -> gif::Frame<'static> {
    gif::Frame {
        delay: stored.delay,
        needs_user_input: stored.needs_user_input,
        width: 1,
        height: 1,
        buffer: Cow::Owned(vec![0]),
        palette: Some(vec![0, 0, 0]),
        transparent: Some(0),
        ..gif::Frame::default()
    }
}

/// GIF frames stay palette indices: inversion inverts the palettes.
fn rewrite_gif(
    source: &str,
    edit: &FileEdit,
    exact: ExactEdit,
    stop: Option<&StopToken>,
) -> CommandResult<()> {
    let mut decoder = gif_decoder(source)?;
    let canvas = (u32::from(decoder.width()), u32::from(decoder.height()));
    ensure_max_dimensions(canvas.0, canvas.1)?;
    let plan = Plan::new(canvas, exact.orientation, exact.crop)?;
    let (width, height) = plan.size();
    let mut global = decoder
        .global_palette()
        .map(<[u8]>::to_vec)
        .unwrap_or_default();
    let local = |palette: &Option<Vec<u8>>| {
        palette.clone().map(|mut palette| {
            if exact.invert {
                invert_palette(&mut palette);
            }
            palette
        })
    };
    if exact.invert {
        invert_palette(&mut global);
    }
    let repeat = decoder.repeat();

    write_image_atomic(edit, |writer| {
        let mut encoder =
            gif::Encoder::new(&mut *writer, gif_side(width)?, gif_side(height)?, &global)?;
        encoder.set_repeat(repeat)?;
        while let Some(stored) = decoder.read_next_frame()? {
            interrupted(stop)?;
            let rect = Rect {
                x: u32::from(stored.left),
                y: u32::from(stored.top),
                width: u32::from(stored.width),
                height: u32::from(stored.height),
            };
            let frame = match plan.place(rect) {
                Some(placement) => gif::Frame {
                    left: gif_side(placement.target.x)?,
                    top: gif_side(placement.target.y)?,
                    width: gif_side(placement.target.width)?,
                    height: gif_side(placement.target.height)?,
                    buffer: Cow::Owned(placement.pixels(&stored.buffer, rect.width, 1)?),
                    palette: local(&stored.palette),
                    transparent: stored.transparent,
                    delay: stored.delay,
                    dispose: stored.dispose,
                    needs_user_input: stored.needs_user_input,
                    // The decoder hands out rows in display order.
                    interlaced: false,
                },
                None => blank_gif_frame(stored),
            };
            encoder.write_frame(&frame)?;
        }
        // Writes the trailer.
        encoder.into_inner()?;
        Ok(())
    })
}

/// Sample layout of a PNG as stored.
#[derive(Clone, Copy)]
struct PngLayout {
    color: png::ColorType,
    depth: png::BitDepth,
}

impl PngLayout {
    fn channels(self) -> usize {
        match self.color {
            png::ColorType::Grayscale | png::ColorType::Indexed => 1,
            png::ColorType::GrayscaleAlpha => 2,
            png::ColorType::Rgb => 3,
            png::ColorType::Rgba => 4,
        }
    }

    fn has_alpha(self) -> bool {
        matches!(
            self.color,
            png::ColorType::GrayscaleAlpha | png::ColorType::Rgba
        )
    }

    /// Below eight bits a sample is widened to one byte while frames are moved.
    fn bits(self) -> u8 {
        self.depth as u8
    }

    fn sample_bytes(self) -> usize {
        if self.depth == png::BitDepth::Sixteen {
            2
        } else {
            1
        }
    }

    fn pixel_bytes(self) -> usize {
        self.channels() * self.sample_bytes()
    }

    /// Largest sample value, also the mask that inverts a sample.
    fn sample_max(self) -> u16 {
        u16::MAX >> (16 - u16::from(self.bits()))
    }

    /// Unpacked pixels of `height` rows of `line` bytes.
    fn unpack(self, raw: &[u8], (width, height): (u32, u32), line: usize) -> Vec<u8> {
        let rows = raw.chunks(line).take(height as usize);
        let bits = self.bits();
        if bits >= 8 {
            return rows.flatten().copied().collect();
        }
        let per_byte = usize::from(8 / bits);
        let mask = self.sample_max() as u8;
        let mut pixels = Vec::with_capacity(width as usize * height as usize);
        for row in rows {
            for x in 0..width as usize {
                let byte = row.get(x / per_byte).copied().unwrap_or(0);
                let shift = 8 - bits * (x % per_byte + 1) as u8;
                pixels.push((byte >> shift) & mask);
            }
        }
        pixels
    }

    /// Inverse of [`Self::unpack`].
    fn pack(self, pixels: &[u8], width: u32) -> Vec<u8> {
        let bits = self.bits();
        if bits >= 8 {
            return pixels.to_vec();
        }
        let per_byte = usize::from(8 / bits);
        let mut packed = Vec::new();
        for row in pixels.chunks(width.max(1) as usize) {
            for group in row.chunks(per_byte) {
                let byte = group.iter().enumerate().fold(0u8, |byte, (index, sample)| {
                    byte | (sample << (8 - bits * (index as u8 + 1)))
                });
                packed.push(byte);
            }
        }
        packed
    }

    /// Inverts the color samples of unpacked pixels. Alpha and palette indices stay.
    fn invert(self, pixels: &mut [u8]) {
        if self.color == png::ColorType::Indexed {
            return;
        }
        if self.bits() < 8 {
            let mask = self.sample_max() as u8;
            for sample in pixels {
                *sample ^= mask;
            }
            return;
        }
        let alpha = if self.has_alpha() {
            self.sample_bytes()
        } else {
            0
        };
        let color = self.pixel_bytes() - alpha;
        for pixel in pixels.chunks_exact_mut(self.pixel_bytes()) {
            for byte in &mut pixel[..color] {
                *byte = !*byte;
            }
        }
    }

    /// The key color of a grayscale or RGB `tRNS` chunk, inverted like the samples.
    fn invert_key(self, key: &mut [u8]) {
        let max = self.sample_max();
        for sample in key.as_chunks_mut::<2>().0 {
            *sample = (u16::from_be_bytes(*sample) ^ max).to_be_bytes();
        }
    }

    /// An unpacked pixel that shows nothing, if the layout has one.
    fn blank_pixel(self, trns: Option<&[u8]>) -> Option<Vec<u8>> {
        match (self.color, trns) {
            (png::ColorType::GrayscaleAlpha | png::ColorType::Rgba, _) => {
                Some(vec![0; self.pixel_bytes()])
            }
            (png::ColorType::Indexed, Some(alphas)) => {
                let index = alphas.iter().position(|&alpha| alpha == 0)?;
                Some(vec![u8::try_from(index).ok()?])
            }
            (png::ColorType::Grayscale | png::ColorType::Rgb, Some(key)) => {
                let samples = key.as_chunks::<2>().0.iter().take(self.channels());
                Some(match self.sample_bytes() {
                    2 => samples.flatten().copied().collect(),
                    _ => samples.map(|&[_, low]| low).collect(),
                })
            }
            _ => None,
        }
    }
}

/// An APNG opened for reading its stored frames.
struct StoredApng {
    reader: png::Reader<BufReader<File>>,
    layout: PngLayout,
    canvas: (u32, u32),
    frames: u32,
    plays: u32,
    /// The `IDAT` image is a fallback for viewers without APNG, not the first frame.
    separate_default: bool,
    /// Whether the layout has a pixel that shows nothing, for frames a crop removes.
    can_blank: bool,
}

impl StoredApng {
    fn open(source: &str) -> CommandResult<Self> {
        let file = File::open(source).context("Failed to open PNG")?;
        let limits = png::Limits {
            bytes: usize::try_from(MAX_DECODE_ALLOC).unwrap_or(usize::MAX),
        };
        let mut decoder = png::Decoder::new_with_limits(BufReader::new(file), limits);
        decoder.set_transformations(png::Transformations::IDENTITY);
        let reader = decoder.read_info()?;
        let info = reader.info();
        let canvas = (info.width, info.height);
        ensure_max_dimensions(canvas.0, canvas.1)?;
        let animation = info
            .animation_control()
            .ok_or("PNG has no animation frames")?;
        let layout = PngLayout {
            color: info.color_type,
            depth: info.bit_depth,
        };
        Ok(Self {
            layout,
            canvas,
            frames: animation.num_frames,
            plays: animation.num_plays,
            separate_default: info.frame_control().is_none(),
            can_blank: layout.blank_pixel(info.trns.as_deref()).is_some(),
            reader,
        })
    }

    /// `exact.orientation` includes the file's own orientation.
    fn rewrite(
        mut self,
        edit: &FileEdit,
        exact: ExactEdit,
        metadata: &CarriedMetadata,
        encoding: Encoding,
        stop: Option<&StopToken>,
    ) -> CommandResult<()> {
        let plan = Plan::new(self.canvas, exact.orientation, exact.crop)?;
        let (width, height) = plan.size();
        let layout = self.layout;
        let source = self.reader.info();

        let mut info = png::Info::with_size(width, height);
        info.color_type = layout.color;
        info.bit_depth = layout.depth;
        info.palette = source.palette.clone().map(|palette| {
            let mut palette = palette.into_owned();
            if exact.invert {
                invert_palette(&mut palette);
            }
            Cow::Owned(palette)
        });
        info.trns = source.trns.clone().map(|trns| {
            let mut trns = trns.into_owned();
            if exact.invert && layout.color != png::ColorType::Indexed {
                layout.invert_key(&mut trns);
            }
            Cow::Owned(trns)
        });
        info.source_gamma = source.source_gamma;
        info.source_chromaticities = source.source_chromaticities;
        info.srgb = source.srgb;
        info.icc_profile = metadata.icc().map(|icc| Cow::Owned(icc.to_vec()));
        info.exif_metadata = metadata.exif_for(width, height).map(Cow::Owned);
        let blank = layout.blank_pixel(info.trns.as_deref());

        let buffer_size = self
            .reader
            .output_buffer_size()
            .filter(|&size| size as u64 <= MAX_DECODE_ALLOC)
            .ok_or_else(|| crate::utils::dimensions_too_large(self.canvas.0, self.canvas.1))?;
        let mut buffer = vec![0; buffer_size];
        let stored_frames = self.frames + u32::from(self.separate_default);

        let encode = |sink: &mut dyn Write| -> CommandResult<()> {
            let mut encoder = png::Encoder::with_info(sink, info)?;
            encoder.set_animated(self.frames, self.plays)?;
            encoder.set_sep_def_img(self.separate_default)?;
            encoder.set_compression(encoding.png_compression);
            let mut writer = encoder.write_header()?;

            for index in 0..stored_frames {
                interrupted(stop)?;
                let output = self.reader.next_frame(&mut buffer)?;
                let control = if index == 0 && self.separate_default {
                    None
                } else {
                    self.reader.info().frame_control().copied()
                };
                let stored = control.map_or(Rect::of_size(self.canvas), |control| Rect {
                    x: control.x_offset,
                    y: control.y_offset,
                    width: control.width,
                    height: control.height,
                });
                let raw = buffer
                    .get(..output.line_size * output.height as usize)
                    .ok_or_else(short_frame)?;
                let mut pixels =
                    layout.unpack(raw, (output.width, output.height), output.line_size);
                if exact.invert {
                    layout.invert(&mut pixels);
                }

                let (target, data, blend) = match plan.place(stored) {
                    Some(placement) => {
                        let moved =
                            placement.pixels(&pixels, output.width, layout.pixel_bytes())?;
                        let target = placement.target;
                        let blend =
                            control.map_or(png::BlendOp::Source, |control| control.blend_op);
                        (target, layout.pack(&moved, target.width), blend)
                    }
                    None => {
                        let pixel = blank.clone().ok_or("APNG frame has no transparent pixel")?;
                        (
                            Rect::of_size((1, 1)),
                            layout.pack(&pixel, 1),
                            png::BlendOp::Over,
                        )
                    }
                };

                if let Some(control) = control {
                    writer.set_frame_delay(control.delay_num, control.delay_den)?;
                    writer.set_dispose_op(control.dispose_op)?;
                    writer.set_blend_op(blend)?;
                    writer.reset_frame_position()?;
                    writer.set_frame_dimension(target.width, target.height)?;
                    writer.set_frame_position(target.x, target.y)?;
                }
                writer.write_image_data(&data)?;
            }
            writer.finish()?;
            Ok(())
        };

        write_image_atomic(edit, |writer| {
            if !metadata.has_xmp() {
                return encode(writer);
            }
            let mut encoded = Vec::new();
            encode(&mut encoded)?;
            let bytes = metadata.with_xmp(ImageFormat::Png, encoded)?;
            writer.write_all(&bytes).context("Failed to write image")
        })
    }
}

/// Container of an animation encoded anew from composed frames.
enum Recomposed<'a> {
    Gif(AnimationHeader),
    /// Plays and the metadata carried into the header.
    Apng(u32, &'a CarriedMetadata),
    /// Lossy quality (lossless when `None`) and loop count.
    WebP(Option<u8>, u32),
}

/// Full frames with their delays in milliseconds.
type ComposedFrames = Box<dyn Iterator<Item = CommandResult<(RgbaImage, u32)>>>;

fn delay_ms(delay: image::Delay) -> u32 {
    let (numerator, denominator) = delay.numer_denom_ms();
    if denominator == 0 {
        return 0;
    }
    (numerator + denominator / 2) / denominator
}

/// GIF and APNG frames composed by `image`, as the viewer extracts them.
fn image_frames(source: &str) -> CommandResult<ComposedFrames> {
    let frames =
        crate::frames::composed_frames(source)?.ok_or("The file has no animation frames")?;
    Ok(Box::new(frames.map(|frame| {
        let frame = frame.context("Failed to decode frame")?;
        let delay = delay_ms(frame.delay());
        Ok((frame.into_buffer(), delay))
    })))
}

/// WebP frames composed by libwebp, and the loop count. The `image` decoder blends a frame over
/// the one before with an error of one level, which a rewrite would bake into the file.
fn webp_frames(source: &str) -> CommandResult<(u32, ComposedFrames)> {
    let size = std::fs::metadata(source)
        .context("Failed to read WebP")?
        .len();
    if size > MAX_DECODE_ALLOC {
        return Err(CommandError::new(
            ErrorCode::ImageTooLarge,
            format!("WebP of {size} bytes exceeds the read limit"),
        ));
    }
    let data = std::fs::read(source).context("Failed to read WebP")?;
    let mut limits = webpx::Limits::none()
        .with_max_width(crate::utils::MAX_IMAGE_DIMENSIONS)
        .with_max_height(crate::utils::MAX_IMAGE_DIMENSIONS);
    limits.max_input_bytes = Some(MAX_DECODE_ALLOC);
    let mut decoder =
        webpx::AnimationDecoder::with_options_limits(&data, webpx::ColorMode::Rgba, false, &limits)
            .context("Failed to decode WebP")?;
    let loops = decoder.info().loop_count;
    let frames = std::iter::from_fn(move || decoder.next_frame().transpose()).map(|frame| {
        let frame = frame.context("Failed to decode WebP frame")?;
        let image = RgbaImage::from_raw(frame.width, frame.height, frame.data)
            .ok_or("WebP frame holds fewer pixels than declared")?;
        Ok((image, frame.duration_ms))
    });
    Ok((loops, Box::new(frames)))
}

/// Each composed frame, turned by the file's `orientation`, goes through `change.frame`.
fn recompose(
    source: &str,
    edit: &FileEdit,
    change: &FrameEdit<'_>,
    frames: ComposedFrames,
    container: Recomposed<'_>,
    orientation: image::metadata::Orientation,
    stop: Option<&StopToken>,
) -> CommandResult<()> {
    let mut edited = frames.map(|frame| -> CommandResult<(RgbaImage, u32)> {
        interrupted(stop)?;
        let (frame, delay) = frame?;
        let mut image = DynamicImage::ImageRgba8(frame);
        image.apply_orientation(orientation);
        Ok(((change.frame)(image)?.into_rgba8(), delay))
    });

    let (format, mut header, metadata) = match container {
        Recomposed::WebP(quality, loops) => {
            let quality = quality.map(|quality| f32::from(quality.clamp(1, 100)));
            let encoded = animated_webp(edited, quality, loops, stop)?;
            return write_image_atomic(edit, |writer| {
                writer.write_all(&encoded).context("Failed to write WebP")
            });
        }
        Recomposed::Gif(header) => (TimelapseFormat::Gif, header, None),
        Recomposed::Apng(plays, metadata) => (
            TimelapseFormat::Apng,
            AnimationHeader {
                plays,
                icc: metadata.icc().map(<[u8]>::to_vec),
                exif: None,
                keeps_repeats: true,
            },
            Some(metadata),
        ),
    };
    let frame_count = crate::frames::frame_info(source)?.frame_count;
    let (first, first_delay) = edited.next().ok_or("The file has no animation frames")??;
    let (width, height) = first.dimensions();
    if let Some(metadata) = metadata {
        header.exif = metadata.exif_for(width, height);
    }

    let encode = |sink: &mut dyn Write| -> CommandResult<()> {
        let mut encoder =
            TimelapseEncoder::with_header(sink, format, width, height, frame_count, header)?;
        encoder.push(first.as_raw(), first_delay)?;
        for frame in edited {
            let (frame, delay) = frame?;
            encoder.push(frame.as_raw(), delay)?;
        }
        encoder.finish()
    };
    write_image_atomic(edit, |writer| match metadata {
        Some(metadata) if metadata.has_xmp() => {
            let mut encoded = Vec::new();
            encode(&mut encoded)?;
            let bytes = metadata.with_xmp(ImageFormat::Png, encoded)?;
            writer.write_all(&bytes).context("Failed to write image")
        }
        _ => encode(writer),
    })
}

/// Animated WebP of full RGBA frames with their delays in milliseconds. Without `quality` every
/// frame is lossless. With it libwebp may still keep a frame lossless when that is smaller.
pub(crate) fn animated_webp(
    frames: impl Iterator<Item = CommandResult<(RgbaImage, u32)>>,
    quality: Option<f32>,
    loops: u32,
    stop: Option<&StopToken>,
) -> CommandResult<Vec<u8>> {
    let mut encoder: Option<webpx::AnimationEncoder> = None;
    // Timestamps are `i32` milliseconds, so an overflowing delay sum is an error.
    let mut timestamp: i32 = 0;
    for frame in frames {
        interrupted(stop)?;
        let (frame, delay) = frame?;
        if encoder.is_none() {
            let (width, height) = frame.dimensions();
            let mut created =
                webpx::AnimationEncoder::with_options(width, height, quality.is_some(), loops)
                    .context("Failed to create WebP animation encoder")?;
            match quality {
                Some(quality) => created.set_quality(quality),
                None => created.set_lossless(true),
            }
            encoder = Some(created);
        }
        let Some(encoder) = encoder.as_mut() else {
            continue;
        };
        encoder
            .add_frame_rgba(frame.as_raw(), timestamp)
            .context("Failed to add WebP frame")?;
        let delay = i32::try_from(delay).unwrap_or(i32::MAX).max(1);
        timestamp = timestamp
            .checked_add(delay)
            .ok_or("Animation is too long for WebP")?;
    }
    encoder
        .ok_or("Animation has no frames")?
        .finish(timestamp)
        .context("Failed to finish WebP animation")
}

/// Writes the animation `source` as another animated container (see [`converts_animation`]),
/// keeping the frame delays and the number of plays.
pub(crate) fn convert_animation(
    source: &str,
    edit: &FileEdit,
    format: ImageFormat,
    encoding: Encoding,
    stop: Option<&StopToken>,
) -> CommandResult<()> {
    let (orientation, metadata) = crate::pixel_source::read_oriented_metadata(source);
    // Every count is in plays: the GIF repeat count is translated on reading and on writing.
    let (plays, frames) = match ext_of(source).as_str() {
        "gif" => (
            crate::timelapse::gif_plays(gif_repeat(source)?),
            image_frames(source)?,
        ),
        "png" => (StoredApng::open(source)?.plays, image_frames(source)?),
        "webp" => webp_frames(source)?,
        ext => return Err(unconvertible(ext)),
    };
    let container = match format {
        ImageFormat::Gif => Recomposed::Gif(AnimationHeader {
            plays,
            icc: None,
            exif: None,
            keeps_repeats: true,
        }),
        ImageFormat::Png => Recomposed::Apng(plays, &metadata),
        ImageFormat::WebP => Recomposed::WebP(encoding.webp_quality, plays),
        other => return Err(unconvertible(other.extensions_str().first().unwrap_or(&""))),
    };
    let unchanged: fn(DynamicImage) -> CommandResult<DynamicImage> = Ok;
    let change = FrameEdit {
        exact: None,
        frame: &unchanged,
        same_size_pages: false,
    };
    recompose(source, edit, &change, frames, container, orientation, stop)
}

fn unconvertible(format: &str) -> CommandError {
    CommandError::new(
        ErrorCode::UnsupportedFormat,
        format!("Format .{format} holds no animation to convert"),
    )
    .with("format", format)
}

/// A page of a TIFF: the offset of its directory and its size as displayed.
struct Page {
    directory: u64,
    size: (u32, u32),
}

fn tiff_pages(source: &str) -> CommandResult<Vec<Page>> {
    let file = File::open(source).context("Failed to open TIFF")?;
    let mut decoder = tiff::decoder::Decoder::new(BufReader::new(file))?;
    let mut pages = Vec::new();
    loop {
        let directory = decoder.ifd_pointer().ok_or("TIFF page has no directory")?.0;
        let size = decoder.dimensions()?;
        let orientation = decoder
            .find_tag_unsigned::<u8>(tiff::tags::Tag::Orientation)?
            .map_or(Orientation::IDENTITY, Orientation::from_exif);
        pages.push(Page {
            directory,
            size: orientation.dimensions(size),
        });
        if !decoder.more_images() || pages.len() >= crate::frames::MAX_FRAMES as usize {
            return Ok(pages);
        }
        decoder.next_image()?;
    }
}

/// The file seen with its header pointing at one page, so a decoder of the first page reads it.
struct PageView<R> {
    inner: R,
    header: Vec<u8>,
    position: u64,
}

impl<R: Read + Seek> PageView<R> {
    fn new(mut inner: R, directory: u64) -> CommandResult<Self> {
        let not_tiff = || CommandError::new(ErrorCode::DecodeFailed, "Not a TIFF file");
        let mut header = [0u8; 16];
        inner.read_exact(&mut header[..8])?;
        let little_endian = match &header[..2] {
            b"II" => true,
            b"MM" => false,
            _ => return Err(not_tiff()),
        };
        let magic = [header[2], header[3]];
        let magic = if little_endian {
            u16::from_le_bytes(magic)
        } else {
            u16::from_be_bytes(magic)
        };
        let length = match magic {
            42 => {
                let pointer = u32::try_from(directory).map_err(|_| not_tiff())?;
                let bytes = if little_endian {
                    pointer.to_le_bytes()
                } else {
                    pointer.to_be_bytes()
                };
                header[4..8].copy_from_slice(&bytes);
                8
            }
            // BigTIFF: an offset size, a reserved word and an eight-byte pointer.
            43 => {
                inner.read_exact(&mut header[8..16])?;
                let bytes = if little_endian {
                    directory.to_le_bytes()
                } else {
                    directory.to_be_bytes()
                };
                header[8..16].copy_from_slice(&bytes);
                16
            }
            _ => return Err(not_tiff()),
        };
        inner.seek(SeekFrom::Start(0))?;
        Ok(Self {
            inner,
            header: header[..length].to_vec(),
            position: 0,
        })
    }
}

impl<R: Read> Read for PageView<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let count = self.inner.read(buf)?;
        if let Ok(start) = usize::try_from(self.position)
            && start < self.header.len()
        {
            let end = (start + count).min(self.header.len());
            if let (Some(target), Some(patch)) =
                (buf.get_mut(..end - start), self.header.get(start..end))
            {
                target.copy_from_slice(patch);
            }
        }
        self.position += count as u64;
        Ok(count)
    }
}

impl<R: Seek> Seek for PageView<R> {
    fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
        self.position = self.inner.seek(position)?;
        Ok(self.position)
    }
}

/// A page turned by its own orientation, with the ICC profile and XMP packet it carries.
struct PageSource {
    image: DynamicImage,
    icc: Option<Vec<u8>>,
    xmp: Option<String>,
}

fn read_page(source: &str, page: &Page) -> CommandResult<PageSource> {
    let file = File::open(source).context("Failed to open TIFF")?;
    let view = PageView::new(file, page.directory)?;
    let mut decoder = image::codecs::tiff::TiffDecoder::new(BufReader::new(view))?;
    // Tags are read first: `set_limits` caps tag values at the page's pixel bytes, which fails
    // the profile and XMP of a small page.
    let orientation = decoder.orientation()?;
    let icc = decoder.icc_profile()?;
    let xmp = decoder
        .xmp_metadata()?
        .and_then(|packet| String::from_utf8(packet).ok())
        .map(|packet| crate::pixel_source::upright_xmp(packet, orientation));
    decoder.set_limits(decode_limits())?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok(PageSource { image, icc, xmp })
}

fn encode_failed(error: tiff::TiffError) -> CommandError {
    match error {
        tiff::TiffError::IoError(io) => CommandError::from(io),
        other => CommandError::new(ErrorCode::EncodeFailed, other.to_string()),
    }
}

/// TIFF tag of an embedded XMP packet.
const TAG_XMP: tiff::tags::Tag = tiff::tags::Tag::Unknown(700);

fn write_page_as<W, C>(
    encoder: &mut tiff::encoder::TiffEncoder<W>,
    (width, height): (u32, u32),
    samples: &[C::Inner],
    page: &PageSource,
) -> CommandResult<()>
where
    W: Write + Seek,
    C: tiff::encoder::colortype::ColorType,
    [C::Inner]: tiff::encoder::TiffValue,
{
    let mut image = encoder
        .new_image::<C>(width, height)
        .map_err(encode_failed)?;
    if let Some(icc) = &page.icc {
        image
            .encoder()
            .write_tag(tiff::tags::Tag::IccProfile, icc.as_slice())
            .map_err(encode_failed)?;
    }
    if let Some(xmp) = &page.xmp {
        image
            .encoder()
            .write_tag(TAG_XMP, xmp.as_bytes())
            .map_err(encode_failed)?;
    }
    image.write_data(samples).map_err(encode_failed)
}

/// Gray with alpha has no TIFF writer here and goes as RGBA of the same depth.
fn write_page<W: Write + Seek>(
    encoder: &mut tiff::encoder::TiffEncoder<W>,
    page: &PageSource,
) -> CommandResult<()> {
    use tiff::encoder::colortype as color;

    let size = (page.image.width(), page.image.height());
    match &page.image {
        DynamicImage::ImageLuma8(pixels) => {
            write_page_as::<_, color::Gray8>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageRgb8(pixels) => {
            write_page_as::<_, color::RGB8>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageLuma16(pixels) => {
            write_page_as::<_, color::Gray16>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageRgb16(pixels) => {
            write_page_as::<_, color::RGB16>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageRgba16(pixels) => {
            write_page_as::<_, color::RGBA16>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageLumaA16(_) => {
            let pixels = page.image.to_rgba16();
            write_page_as::<_, color::RGBA16>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageRgb32F(pixels) => {
            write_page_as::<_, color::RGB32Float>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageRgba32F(pixels) => {
            write_page_as::<_, color::RGBA32Float>(encoder, size, pixels.as_raw(), page)
        }
        DynamicImage::ImageRgba8(pixels) => {
            write_page_as::<_, color::RGBA8>(encoder, size, pixels.as_raw(), page)
        }
        other => {
            let pixels = other.to_rgba8();
            write_page_as::<_, color::RGBA8>(encoder, size, pixels.as_raw(), page)
        }
    }
}

/// Pages are compressed with Deflate, which keeps samples exact.
fn rewrite_pages(
    source: &str,
    edit: &FileEdit,
    change: &FrameEdit<'_>,
    stop: Option<&StopToken>,
) -> CommandResult<()> {
    let pages = tiff_pages(source)?;
    if change.same_size_pages
        && let Some(first) = pages.first()
        && pages.iter().any(|page| page.size != first.size)
    {
        let name = Path::new(source)
            .file_name()
            .map_or_else(|| source.into(), |name| name.to_string_lossy());
        return Err(CommandError::new(
            ErrorCode::PagesDifferInSize,
            format!("The pages of {source} differ in size"),
        )
        .with("name", name));
    }

    write_image_atomic(edit, |writer| {
        let mut encoder = tiff::encoder::TiffEncoder::new(&mut *writer)
            .map_err(encode_failed)?
            .with_compression(tiff::encoder::Compression::Deflate(
                tiff::encoder::compression::DeflateLevel::Balanced,
            ));
        for page in &pages {
            interrupted(stop)?;
            let PageSource { image, icc, xmp } = read_page(source, page)?;
            let edited = PageSource {
                image: (change.frame)(image)?,
                icc,
                xmp,
            };
            write_page(&mut encoder, &edited)?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every orientation moves pixels as [`DynamicImage::apply_orientation`] does.
    #[test]
    fn turning_matches_the_image_crate_for_every_orientation() {
        let image = RgbaImage::from_fn(5, 3, |x, y| image::Rgba([x as u8, y as u8, 7, 255]));
        for tag in 1..=8u8 {
            let orientation = Orientation::from_exif(tag);
            let mut expected = DynamicImage::ImageRgba8(image.clone());
            expected.apply_orientation(
                image::metadata::Orientation::from_exif(tag).expect("orientation tag"),
            );
            let turned = turn(image.as_raw(), image.dimensions(), 4, orientation).expect("turn");
            assert_eq!(
                (expected.width(), expected.height()),
                orientation.dimensions(image.dimensions()),
                "tag {tag}"
            );
            assert_eq!(turned, expected.into_rgba8().into_raw(), "tag {tag}");
        }
    }

    #[test]
    fn sub_byte_samples_survive_unpacking_and_packing() {
        let layout = PngLayout {
            color: png::ColorType::Indexed,
            depth: png::BitDepth::Two,
        };
        // Five two-bit pixels per row: the second byte of each row is padded.
        let raw = [0b00_01_10_11, 0b01_000000, 0b11_10_01_00, 0b10_000000];
        let pixels = layout.unpack(&raw, (5, 2), 2);
        assert_eq!(pixels, [0, 1, 2, 3, 1, 3, 2, 1, 0, 2]);
        assert_eq!(layout.pack(&pixels, 5), raw);
    }
}
