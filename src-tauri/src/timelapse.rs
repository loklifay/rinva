//! Process timelapse from designer history steps as an animated GIF or APNG, also used for
//! animations edited whole (`frame_rewrite`).
//!
//! Frames stream to the writer, keeping only the shown one and the one waiting for its
//! successor. Only the rectangle that differs from the shown frame is written.

use crate::error::CommandResult;
use crate::utils::ensure_max_dimensions;
use serde::Deserialize;
use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::io::Write;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TimelapseFormat {
    Gif,
    Apng,
}

type Pixel = [u8; 4];

const CLEAR: Pixel = [0, 0, 0, 0];

/// NeuQuant sampling step; 10 is the default of `image` and `gif`.
const NEUQUANT_SAMPLE: i32 = 10;

/// Colors in a GIF frame palette, excluding the transparent one.
const GIF_COLORS: usize = 255;

/// Browsers replace delays under 20 ms with 100 ms.
const GIF_MIN_DELAY_MS: u32 = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
}

/// Rectangle of a repeated frame; both formats require at least one pixel.
const EMPTY_FRAME: Rect = Rect {
    x: 0,
    y: 0,
    width: 1,
    height: 1,
};

enum Sink<W: Write> {
    Gif(gif::Encoder<W>, GifClock),
    Apng(png::Writer<W>),
}

/// Converts millisecond delays to GIF centiseconds by rounding the running total, so the clip
/// lasts as long as the sum of the delays sent and not one rounding error per frame longer. A
/// delay below [`GIF_MIN_DELAY_MS`] counts as that long, so the frames after it keep theirs.
#[derive(Default)]
struct GifClock {
    elapsed_ms: u64,
    written_cs: u64,
}

impl GifClock {
    fn delay(&mut self, delay_ms: u32) -> u16 {
        let delay_ms = u64::from(delay_ms.max(GIF_MIN_DELAY_MS));
        self.elapsed_ms = self.elapsed_ms.saturating_add(delay_ms);
        let target_cs = self.elapsed_ms.saturating_add(5) / 10;
        let centiseconds = target_cs.saturating_sub(self.written_cs);
        let centiseconds = u16::try_from(centiseconds).unwrap_or(u16::MAX);
        self.written_cs = self.written_cs.saturating_add(u64::from(centiseconds));
        centiseconds
    }
}

struct Pending {
    pixels: Vec<Pixel>,
    delay_ms: u32,
}

pub struct TimelapseEncoder<W: Write> {
    width: usize,
    height: usize,
    sink: Sink<W>,
    /// What the player shows after the last written frame; `None` before the first.
    shown: Option<Vec<Pixel>>,
    /// Held back until the next frame reveals whether it is a repeat or erases anything.
    pending: Option<Pending>,
    keeps_repeats: bool,
}

/// Container fields besides the canvas, for re-encoding an existing animation.
#[derive(Default)]
pub struct AnimationHeader {
    /// Times the animation plays, zero for endlessly.
    pub plays: u32,
    /// APNG only.
    pub icc: Option<Vec<u8>>,
    /// APNG only.
    pub exif: Option<Vec<u8>>,
    /// APNG only: the `pHYs` chunk.
    pub density: Option<png::PixelDimensions>,
    /// APNG only: an `iTXt` chunk before the first frame.
    pub xmp: Option<String>,
    /// APNG only.
    pub compression: png::Compression,
    /// A GIF frame equal to the one before stays an empty frame of its own, as in APNG, so the
    /// frame count and delays do not change.
    pub keeps_repeats: bool,
}

impl AnimationHeader {
    /// APNG encoder of `frames` frames for `info`, which receives the header's metadata.
    pub(crate) fn apng_encoder<W: Write>(
        self,
        writer: W,
        mut info: png::Info<'static>,
        frames: u32,
    ) -> CommandResult<png::Encoder<'static, W>> {
        info.icc_profile = self.icc.map(Cow::Owned);
        info.exif_metadata = self.exif.map(Cow::Owned);
        info.pixel_dims = self.density;
        if let Some(packet) = self.xmp.as_deref() {
            info.utf8_text.extend(crate::xmp::png_text_chunk(packet)?);
        }
        let mut encoder = png::Encoder::with_info(writer, info)?;
        encoder.set_animated(frames, self.plays)?;
        encoder.set_compression(self.compression);
        Ok(encoder)
    }
}

impl<W: Write> TimelapseEncoder<W> {
    /// `frames` is the expected frame count: APNG stores it in the header, and [`Self::finish`]
    /// fails if a different number arrives.
    pub fn new(
        writer: W,
        format: TimelapseFormat,
        width: u32,
        height: u32,
        frames: u32,
    ) -> CommandResult<Self> {
        Self::with_header(
            writer,
            format,
            width,
            height,
            frames,
            AnimationHeader::default(),
        )
    }

    pub fn with_header(
        writer: W,
        format: TimelapseFormat,
        width: u32,
        height: u32,
        frames: u32,
        header: AnimationHeader,
    ) -> CommandResult<Self> {
        if width == 0 || height == 0 {
            return Err("Timelapse frame has no pixels".into());
        }
        ensure_max_dimensions(width, height)?;
        let keeps_repeats = header.keeps_repeats;
        let sink = match format {
            TimelapseFormat::Gif => {
                let side = |value: u32| u16::try_from(value).map_err(|_| "GIF side exceeds 65535");
                let mut encoder = gif::Encoder::new(writer, side(width)?, side(height)?, &[])?;
                encoder.set_repeat(gif_repeat(header.plays))?;
                Sink::Gif(encoder, GifClock::default())
            }
            TimelapseFormat::Apng => {
                let mut info = png::Info::with_size(width, height);
                info.color_type = png::ColorType::Rgba;
                info.bit_depth = png::BitDepth::Eight;
                let mut encoder = header.apng_encoder(writer, info, frames)?;
                encoder.validate_sequence(true);
                Sink::Apng(encoder.write_header()?)
            }
        };
        Ok(Self {
            width: width as usize,
            height: height as usize,
            sink,
            shown: None,
            pending: None,
            keeps_repeats,
        })
    }

    /// `rgba` is a straight-alpha frame, top-down, exactly the timelapse size.
    pub fn push(&mut self, rgba: &[u8], delay_ms: u32) -> CommandResult<()> {
        let (pixels, rest) = rgba.as_chunks::<4>();
        if !rest.is_empty() || pixels.len() != self.width.saturating_mul(self.height) {
            return Err(format!(
                "Timelapse frame has {} bytes, expected {}x{} RGBA",
                rgba.len(),
                self.width,
                self.height
            )
            .into());
        }
        let pixels: Vec<Pixel> = match self.sink {
            Sink::Gif(..) => pixels.iter().map(gif_pixel).collect(),
            Sink::Apng(_) => pixels.to_vec(),
        };

        match self.pending.take() {
            Some(mut previous) if self.merges_repeats() && previous.pixels == pixels => {
                previous.delay_ms = previous.delay_ms.saturating_add(delay_ms);
                self.pending = Some(previous);
            }
            Some(previous) => {
                self.write(previous, Some(&pixels))?;
                self.pending = Some(Pending { pixels, delay_ms });
            }
            None => self.pending = Some(Pending { pixels, delay_ms }),
        }
        Ok(())
    }

    /// Writes the last frame and the file trailer, then flushes the writer.
    pub fn finish(mut self) -> CommandResult<()> {
        if let Some(last) = self.pending.take() {
            self.write(last, None)?;
        }
        match self.sink {
            Sink::Gif(encoder, _) => {
                let mut writer = encoder.into_inner()?;
                writer.flush()?;
            }
            Sink::Apng(writer) => writer.finish()?,
        }
        Ok(())
    }

    /// GIF merges a repeat into a longer frame; APNG has declared its frame count, so a repeat is
    /// an empty frame.
    fn merges_repeats(&self) -> bool {
        matches!(self.sink, Sink::Gif(..)) && !self.keeps_repeats
    }

    /// Writes a frame once `next` is known (`None` for the last). GIF transparency also means
    /// "keep the old pixel", so a frame followed by an erasure is written whole and disposed.
    fn write(&mut self, frame: Pending, next: Option<&[Pixel]>) -> CommandResult<()> {
        let Self {
            width,
            height,
            sink,
            shown,
            ..
        } = self;
        let (width, height) = (*width, *height);
        let full = Rect {
            x: 0,
            y: 0,
            width,
            height,
        };
        match sink {
            Sink::Gif(encoder, clock) => {
                let clears = next.is_some_and(|next| erases(&frame.pixels, next));
                let rect = match shown.as_deref() {
                    Some(before) if !clears => changed_rect(before, &frame.pixels, width),
                    _ => Some(full),
                };
                let mut gif_frame = gif_frame(
                    shown.as_deref(),
                    &frame.pixels,
                    width,
                    rect.unwrap_or(EMPTY_FRAME),
                    rect.is_none(),
                )?;
                gif_frame.delay = clock.delay(frame.delay_ms);
                gif_frame.dispose = if clears {
                    gif::DisposalMethod::Background
                } else {
                    gif::DisposalMethod::Keep
                };
                encoder.write_frame(&gif_frame)?;
                *shown = Some(if clears {
                    vec![CLEAR; frame.pixels.len()]
                } else {
                    frame.pixels
                });
            }
            Sink::Apng(writer) => {
                let rect = match shown.as_deref() {
                    Some(before) => changed_rect(before, &frame.pixels, width),
                    None => Some(full),
                };
                let (rect, blend, data) = match rect {
                    Some(rect) => (
                        rect,
                        png::BlendOp::Source,
                        window_bytes(&frame.pixels, width, rect),
                    ),
                    None => (EMPTY_FRAME, png::BlendOp::Over, Cow::Borrowed(&CLEAR[..])),
                };
                let (numerator, denominator) = apng_delay(frame.delay_ms);
                writer.set_frame_delay(numerator, denominator)?;
                writer.set_blend_op(blend)?;
                writer.set_dispose_op(png::DisposeOp::None)?;
                writer.reset_frame_position()?;
                writer.set_frame_dimension(dimension(rect.width)?, dimension(rect.height)?)?;
                writer.set_frame_position(dimension(rect.x)?, dimension(rect.y)?)?;
                writer.write_image_data(&data)?;
                *shown = Some(frame.pixels);
            }
        }
        Ok(())
    }
}

/// A delay as the fraction of a second APNG stores: exact if its reduced form fits, else with
/// the largest denominator that keeps the numerator in range.
fn apng_delay(delay_ms: u32) -> (u16, u16) {
    let (mut divisor, mut rest) = (1000, delay_ms);
    while rest != 0 {
        (divisor, rest) = (rest, divisor % rest);
    }
    if let (Ok(numerator), Ok(denominator)) = (
        u16::try_from(delay_ms / divisor),
        u16::try_from(1000 / divisor),
    ) {
        return (numerator, denominator);
    }
    let denominator = (u64::from(u16::MAX) * 1000 / u64::from(delay_ms.max(1))).clamp(1, 1000);
    let numerator = (u64::from(delay_ms) * denominator + 500) / 1000;
    (
        u16::try_from(numerator).unwrap_or(u16::MAX),
        u16::try_from(denominator).unwrap_or(1),
    )
}

fn dimension(value: usize) -> CommandResult<u32> {
    u32::try_from(value).map_err(|_| "Timelapse frame side exceeds u32".into())
}

/// GIF has one-bit transparency: alpha below 128 becomes empty, the rest becomes opaque.
fn gif_pixel(pixel: &Pixel) -> Pixel {
    let [red, green, blue, alpha] = *pixel;
    if alpha < 128 {
        CLEAR
    } else {
        [red, green, blue, u8::MAX]
    }
}

fn erases(frame: &[Pixel], next: &[Pixel]) -> bool {
    frame
        .iter()
        .zip(next)
        .any(|(before, after)| before[3] != 0 && after[3] == 0)
}

/// The NETSCAPE loop count is the number of repeats after the first play.
fn gif_repeat(plays: u32) -> gif::Repeat {
    match plays.checked_sub(1) {
        None => gif::Repeat::Infinite,
        Some(repeats) => gif::Repeat::Finite(u16::try_from(repeats).unwrap_or(u16::MAX)),
    }
}

/// Inverse of [`gif_repeat`].
pub(crate) fn gif_plays(repeat: gif::Repeat) -> u32 {
    match repeat {
        gif::Repeat::Infinite => 0,
        gif::Repeat::Finite(repeats) => u32::from(repeats) + 1,
    }
}

/// Smallest rectangle outside which `after` equals `before`; `None` if the frames are identical.
fn changed_rect(before: &[Pixel], after: &[Pixel], width: usize) -> Option<Rect> {
    let mut bounds: Option<(usize, usize, usize, usize)> = None;
    for (y, (old_row, new_row)) in before
        .chunks_exact(width)
        .zip(after.chunks_exact(width))
        .enumerate()
    {
        let Some(left) = old_row.iter().zip(new_row).position(|(a, b)| a != b) else {
            continue;
        };
        let right = old_row
            .iter()
            .zip(new_row)
            .rposition(|(a, b)| a != b)
            .unwrap_or(left);
        bounds = Some(match bounds {
            None => (left, y, right, y),
            Some((x0, y0, x1, _)) => (x0.min(left), y0, x1.max(right), y),
        });
    }
    bounds.map(|(x0, y0, x1, y1)| Rect {
        x: x0,
        y: y0,
        width: x1 - x0 + 1,
        height: y1 - y0 + 1,
    })
}

/// Rows of `rect` within a frame of the given `width`.
fn window(pixels: &[Pixel], width: usize, rect: Rect) -> impl Iterator<Item = &[Pixel]> {
    pixels
        .chunks_exact(width)
        .skip(rect.y)
        .take(rect.height)
        .filter_map(move |row| row.get(rect.x..rect.x + rect.width))
}

/// Bytes of [`window`], borrowed when `rect` spans whole rows.
fn window_bytes(pixels: &[Pixel], width: usize, rect: Rect) -> Cow<'_, [u8]> {
    match pixels.get(rect.y * width..(rect.y + rect.height) * width) {
        Some(rows) if rect.width == width => Cow::Borrowed(rows.as_flattened()),
        _ => Cow::Owned(
            window(pixels, width, rect)
                .flatten()
                .flatten()
                .copied()
                .collect(),
        ),
    }
}

/// GIF frame for `rect`. Already shown pixels are written transparent: LZW compresses such runs
/// well and the palette goes to changed colors only. `empty` marks a repeat of the shown frame.
fn gif_frame(
    shown: Option<&[Pixel]>,
    pixels: &[Pixel],
    width: usize,
    rect: Rect,
    empty: bool,
) -> CommandResult<gif::Frame<'static>> {
    let shown_rows = shown.map(|shown| window(shown, width, rect));
    let rows: Vec<(&[Pixel], Option<&[Pixel]>)> = match shown_rows {
        Some(shown_rows) => window(pixels, width, rect)
            .zip(shown_rows.map(Some))
            .collect(),
        None => window(pixels, width, rect).map(|row| (row, None)).collect(),
    };
    let painted = |pixel: &Pixel, before: Option<&Pixel>| {
        !empty && pixel[3] != 0 && before.is_none_or(|before| before != pixel)
    };

    let mut colors: Vec<Pixel> = Vec::new();
    for (row, before) in &rows {
        for (index, pixel) in row.iter().enumerate() {
            if painted(pixel, before.and_then(|before| before.get(index))) {
                colors.push(*pixel);
            }
        }
    }
    let palette = Palette::of(&colors);

    let mut indices = Vec::with_capacity(rect.width * rect.height);
    for (row, before) in &rows {
        for (index, pixel) in row.iter().enumerate() {
            indices.push(
                if painted(pixel, before.and_then(|before| before.get(index))) {
                    palette.index_of(pixel)
                } else {
                    palette.transparent
                },
            );
        }
    }

    let side = |value: usize| u16::try_from(value).map_err(|_| "GIF side exceeds 65535");
    Ok(gif::Frame {
        left: side(rect.x)?,
        top: side(rect.y)?,
        width: side(rect.width)?,
        height: side(rect.height)?,
        buffer: Cow::Owned(indices),
        transparent: Some(palette.transparent),
        palette: Some(palette.rgb),
        ..gif::Frame::default()
    })
}

/// Frame palette: exact up to `GIF_COLORS` colors, NeuQuant beyond. The transparent index
/// follows the colors.
struct Palette {
    rgb: Vec<u8>,
    transparent: u8,
    lookup: Lookup,
}

enum Lookup {
    Exact(HashMap<Pixel, u8>),
    Quantized(color_quant::NeuQuant),
}

impl Palette {
    fn of(colors: &[Pixel]) -> Self {
        let mut exact: HashMap<Pixel, u8> = HashMap::new();
        let mut overflow = false;
        for color in colors {
            let next = exact.len();
            if let Entry::Vacant(slot) = exact.entry(*color) {
                match u8::try_from(next) {
                    Ok(index) if next < GIF_COLORS => {
                        slot.insert(index);
                    }
                    _ => {
                        overflow = true;
                        break;
                    }
                }
            }
        }

        if !overflow {
            let mut rgb = vec![0; (exact.len() + 1) * 3];
            for (color, index) in &exact {
                let at = usize::from(*index) * 3;
                if let Some(slot) = rgb.get_mut(at..at + 3) {
                    slot.copy_from_slice(&color[..3]);
                }
            }
            let transparent = u8::try_from(exact.len()).unwrap_or(u8::MAX);
            return Self {
                rgb,
                transparent,
                lookup: Lookup::Exact(exact),
            };
        }

        let quantizer =
            color_quant::NeuQuant::new(NEUQUANT_SAMPLE, GIF_COLORS, colors.as_flattened());
        let mut rgb = quantizer.color_map_rgb();
        rgb.extend_from_slice(&[0, 0, 0]);
        Self {
            rgb,
            transparent: u8::try_from(GIF_COLORS).unwrap_or(u8::MAX),
            lookup: Lookup::Quantized(quantizer),
        }
    }

    fn index_of(&self, pixel: &Pixel) -> u8 {
        match &self.lookup {
            Lookup::Exact(map) => map.get(pixel).copied().unwrap_or(self.transparent),
            Lookup::Quantized(quantizer) => {
                u8::try_from(quantizer.index_of(pixel)).unwrap_or(self.transparent)
            }
        }
    }
}
