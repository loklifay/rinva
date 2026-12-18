//! Animation frames (GIF, APNG, WebP, JPEG XL), document pages (TIFF) and HEIF or AVIF
//! collections, paged alike. [`frame_info`] is the one count used for paging and for refusing
//! writes that would drop frames.

use crate::commands::cancel::StopToken;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::png_chunks;
use crate::utils::{MAX_DECODE_ALLOC, MAX_IMAGE_DIMENSIONS, container_ext, decode_limits};
use image::metadata::Orientation;
use image::{AnimationDecoder, DynamicImage, Frames, ImageDecoder, RgbaImage};
use std::fs::File;
use std::io::{BufReader, Cursor, Read};
use std::ops::ControlFlow;
use std::sync::mpsc;

/// What a file pages through.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FrameKind {
    /// One frame; nothing to page.
    Single,
    /// Animation frames; the WebView plays such a file by itself.
    Animation,
    /// Document pages.
    Pages,
    /// Frames that are paged but not played: JPEG XL animation, which the WebView cannot show, and
    /// the images of a HEIF or AVIF collection.
    Frames,
    /// Frames of a HEIF or AVIF picture track. They are counted but not paged: the system codec
    /// hands out only the still image of such a file. The WebView plays an AVIF sequence itself.
    Sequence,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameInfo {
    pub frame_count: u32,
    pub kind: FrameKind,
}

impl FrameInfo {
    fn single() -> Self {
        Self {
            frame_count: 1,
            kind: FrameKind::Single,
        }
    }
}

/// Frame cap when walking a container, so crafted files terminate.
pub(crate) const MAX_FRAMES: u32 = 65_536;

/// Frames, pages or images the file stores, read from the container without decoding pixels.
/// The container is the file's own ([`container_ext`]), whatever the name says.
pub fn frame_info(path: &str) -> CommandResult<FrameInfo> {
    let ext = container_ext(path);

    let (count, kind) = match ext.as_str() {
        "gif" => (count_gif_frames(path)?, FrameKind::Animation),
        "png" => (count_apng_frames(path)?, FrameKind::Animation),
        "webp" => (count_webp_frames(path)?, FrameKind::Animation),
        "tiff" | "tif" => (count_tiff_pages(path)?, FrameKind::Pages),
        "heic" | "heif" | "avif" => {
            let stored = crate::heif_images::stored_images(path)?;
            let kind = if stored.sequence {
                FrameKind::Sequence
            } else {
                FrameKind::Frames
            };
            (stored.count, kind)
        }
        "jxl" => (count_jxl_frames(path)?, FrameKind::Frames),
        _ => return Ok(FrameInfo::single()),
    };

    if count <= 1 {
        return Ok(FrameInfo::single());
    }

    Ok(FrameInfo {
        frame_count: count.min(MAX_FRAMES),
        kind,
    })
}

/// jxl-oxide reads frame headers and keeps the coded data, decoding only on render.
fn count_jxl_frames(path: &str) -> CommandResult<u32> {
    let image = jxl_oxide::JxlImage::builder().open(path).map_err(|error| {
        CommandError::new(
            ErrorCode::DecodeFailed,
            format!("Failed to read JXL: {error}"),
        )
    })?;
    Ok(u32::try_from(image.num_loaded_keyframes()).unwrap_or(MAX_FRAMES))
}

/// Frame or page by index. Animation frames decode through all earlier ones, TIFF pages are
/// read directly. A TIFF page is turned by its own orientation, other frames by the file's.
pub fn extract_frame(path: &str, index: u32) -> CommandResult<DynamicImage> {
    extract_frame_within(path, index, crate::utils::MAX_IMAGE_DIMENSIONS, None)
}

/// [`extract_frame`] for a preview: TIFF pages and HEIF images are decoded within `target` on a
/// side, animation frames at full size. `stop` is checked before each decoded frame.
pub fn extract_frame_within(
    path: &str,
    index: u32,
    target: u32,
    stop: Option<&StopToken>,
) -> CommandResult<DynamicImage> {
    let interrupted = || stop.map_or(Ok(()), StopToken::interrupted);
    if let Some(animation) = Animation::open(path)? {
        let mut frames = animation.frames;
        for _ in 0..index {
            interrupted()?;
            next_frame(&mut frames, index)?;
        }
        interrupted()?;
        return Ok(DynamicImage::ImageRgba8(next_frame(&mut frames, index)?));
    }

    interrupted()?;
    let ext = container_ext(path);
    match ext.as_str() {
        #[cfg(target_os = "windows")]
        "tiff" | "tif" => {
            let mut page = crate::windows_wic::decode_frame(path, index, target)
                .map_err(|error| CommandError::new(ErrorCode::DecodeFailed, error))?;
            page.apply_orientation(tiff_page_orientation(path, index));
            Ok(page)
        }
        #[cfg(target_os = "windows")]
        "heic" | "heif" | "avif" => crate::windows_wic::decode_frame_detailed(
            path,
            index,
            crate::windows_wic::FrameSize::Within(target),
        )
        .map_err(|error| crate::commands::image::wic_error(error, &ext)),
        "jxl" => crate::commands::image::jxl_keyframe(path, index),
        _ => Err(CommandError::new(
            ErrorCode::UnsupportedFormat,
            format!("Format .{ext} has no frames to extract"),
        )),
    }
}

/// Size of the frame [`extract_frame`] returns, without decoding pixels. Animation frames are
/// composed on the full canvas, so they all share the header size.
pub fn frame_dimensions(path: &str, index: u32) -> Option<(u32, u32)> {
    match container_ext(path).as_str() {
        ext @ ("gif" | "png" | "webp") => {
            crate::frame_geometry::SourceHeader::read(path, ext).dimensions
        }
        "tiff" | "tif" => page_dimensions(path, index),
        #[cfg(target_os = "windows")]
        "heic" | "heif" | "avif" => crate::windows_wic::frame_dimensions_within(
            path,
            index,
            crate::utils::MAX_IMAGE_DIMENSIONS,
        )
        .ok(),
        "jxl" => jxl_oxide::integration::JxlDecoder::new(File::open(path).ok()?)
            .ok()
            .map(|decoder| decoder.dimensions()),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
fn page_dimensions(path: &str, index: u32) -> Option<(u32, u32)> {
    let (width, height) = crate::windows_wic::frame_dimensions_within(
        path,
        index,
        crate::utils::MAX_IMAGE_DIMENSIONS,
    )
    .ok()?;
    Some(crate::frame_geometry::oriented_dimensions(
        tiff_page_orientation(path, index),
        width,
        height,
    ))
}

/// The `Orientation` tag of the page itself, as `image` reads it for the first page and the
/// rewrite for every page. WIC decodes a page as stored.
#[cfg(target_os = "windows")]
fn tiff_page_orientation(path: &str, index: u32) -> image::metadata::Orientation {
    let read_tag = || -> tiff::TiffResult<Option<u16>> {
        let mut decoder = tiff::decoder::Decoder::new(BufReader::new(File::open(path)?))?;
        decoder.seek_to_image(index as usize)?;
        decoder.find_tag_unsigned(tiff::tags::Tag::Orientation)
    };
    read_tag()
        .ok()
        .flatten()
        .and_then(|tag| u8::try_from(tag).ok())
        .and_then(image::metadata::Orientation::from_exif)
        .unwrap_or(image::metadata::Orientation::NoTransforms)
}

#[cfg(not(target_os = "windows"))]
fn page_dimensions(_path: &str, _index: u32) -> Option<(u32, u32)> {
    None
}

/// Full frames composed on the canvas and turned by the file's EXIF orientation, as the WebView
/// plays them, with their delays in milliseconds.
pub(crate) type ComposedFrames = Box<dyn Iterator<Item = CommandResult<(RgbaImage, u32)>>>;

fn upright(frames: ComposedFrames, orientation: Orientation) -> ComposedFrames {
    if orientation == Orientation::NoTransforms {
        return frames;
    }
    Box::new(frames.map(move |frame| {
        let (image, delay) = frame?;
        let mut image = DynamicImage::ImageRgba8(image);
        image.apply_orientation(orientation);
        Ok((image.into_rgba8(), delay))
    }))
}

/// Frame assembler shared by one-off extraction and the sequential session.
struct Animation {
    frames: ComposedFrames,
    /// Bytes of one RGBA8 canvas the decoder keeps between frames.
    canvas_bytes: u64,
    /// Bytes of the encoded file the decoder holds in memory, zero for a streamed one.
    source_bytes: u64,
}

impl Animation {
    /// `None` if the format has no animation frames.
    fn open(path: &str) -> CommandResult<Option<Self>> {
        let (decoder_canvas, orientation, frames) = match container_ext(path).as_str() {
            "gif" => {
                let mut decoder = image::codecs::gif::GifDecoder::new(open_buffered(path)?)
                    .context("Failed to decode GIF")?;
                decoder.set_limits(decode_limits())?;
                (
                    decoder.dimensions(),
                    Orientation::NoTransforms,
                    decoder.into_frames(),
                )
            }
            "png" => {
                let mut decoder = image::codecs::png::PngDecoder::new(open_buffered(path)?)
                    .context("Failed to decode PNG")?;
                decoder.set_limits(decode_limits())?;
                let canvas = decoder.dimensions();
                let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
                (
                    canvas,
                    orientation,
                    decoder
                        .apng()
                        .context("Failed to read APNG frames")?
                        .into_frames(),
                )
            }
            "webp" => {
                let webp = WebPAnimation::open(path)?;
                return Ok(Some(Self {
                    canvas_bytes: webp.canvas_bytes,
                    source_bytes: webp.source_bytes,
                    frames: webp.frames,
                }));
            }
            _ => return Ok(None),
        };
        let (width, height) = decoder_canvas;
        Ok(Some(Self {
            frames: upright(image_frames(frames), orientation),
            canvas_bytes: u64::from(width) * u64::from(height) * 4,
            source_bytes: 0,
        }))
    }
}

fn image_frames(frames: Frames<'static>) -> ComposedFrames {
    Box::new(frames.map(|frame| {
        let frame = frame.context("Failed to decode frame")?;
        let delay = delay_ms(frame.delay());
        Ok((frame.into_buffer(), delay))
    }))
}

fn delay_ms(delay: image::Delay) -> u32 {
    let (numerator, denominator) = delay.numer_denom_ms();
    if denominator == 0 {
        return 0;
    }
    (numerator + denominator / 2) / denominator
}

/// Animated WebP composed by libwebp. The `image` decoder (`image-webp` 0.2) blends even opaque
/// pixels over the canvas and darkens them by one level, which libwebp skips.
pub(crate) struct WebPAnimation {
    pub(crate) frames: ComposedFrames,
    /// Times the animation plays, zero for endlessly.
    pub(crate) loops: u32,
    canvas_bytes: u64,
    source_bytes: u64,
}

impl WebPAnimation {
    pub(crate) fn open(path: &str) -> CommandResult<Self> {
        let size = std::fs::metadata(path)
            .context("Failed to read WebP")?
            .len();
        if size > MAX_DECODE_ALLOC {
            return Err(CommandError::new(
                ErrorCode::ImageTooLarge,
                format!("WebP of {size} bytes exceeds the read limit"),
            ));
        }
        let data = std::fs::read(path).context("Failed to read WebP")?;
        let limits = webpx::Limits::none()
            .with_max_width(MAX_IMAGE_DIMENSIONS)
            .with_max_height(MAX_IMAGE_DIMENSIONS)
            .with_max_input_bytes(MAX_DECODE_ALLOC);
        let mut decoder = webpx::AnimationDecoder::with_options_limits(
            &data,
            webpx::ColorMode::Rgba,
            false,
            &limits,
        )
        .context("Failed to decode WebP")?;
        // libwebp composes the frames as stored.
        let orientation = image::codecs::webp::WebPDecoder::new(Cursor::new(&data))
            .and_then(|mut container| container.orientation())
            .unwrap_or(Orientation::NoTransforms);
        let info = decoder.info();
        let (loops, width, height) = (info.loop_count, info.width, info.height);
        let frames = std::iter::from_fn(move || decoder.next_frame().transpose()).map(|frame| {
            let frame = frame.context("Failed to decode WebP frame")?;
            let image = RgbaImage::from_raw(frame.width, frame.height, frame.data)
                .ok_or("WebP frame holds fewer pixels than declared")?;
            Ok((image, frame.duration_ms))
        });
        Ok(Self {
            frames: upright(Box::new(frames), orientation),
            loops,
            canvas_bytes: u64::from(width) * u64::from(height) * 4,
            source_bytes: data.len() as u64,
        })
    }
}

/// Frames of an animation, each composed on the full canvas as [`extract_frame`] returns it, under
/// [`decode_limits`]. `None` if the format has no animation frames.
pub(crate) fn composed_frames(path: &str) -> CommandResult<Option<ComposedFrames>> {
    Ok(Animation::open(path)?.map(|animation| animation.frames))
}

/// Next frame; `wanted` is the index being sought, used in the error text.
fn next_frame(frames: &mut ComposedFrames, wanted: u32) -> CommandResult<RgbaImage> {
    match frames.next() {
        Some(frame) => frame.map(|(image, _)| image),
        None => Err(CommandError::new(
            ErrorCode::RegionOutOfBounds,
            format!("Frame index {wanted} out of bounds"),
        )),
    }
}

/// Memory a session may hold: decoder state and the last assembled frame.
const SESSION_BUDGET_BYTES: u64 = 256 * 1024 * 1024;

/// Canvases per session: two in the decoder (assembled and APNG rollback), the last frame, its copy.
const SESSION_CANVASES: u64 = 4;

/// Idle time before a session releases its decoder.
const SESSION_IDLE: std::time::Duration = std::time::Duration::from_secs(60);

/// Frame from a session that keeps the decoder open, avoiding [`extract_frame`]'s O(N²) paging.
/// `version` must change with the file content, and an empty one disables the session. `stop` is
/// checked before each decoded frame.
pub fn sequential_frame(
    path: &str,
    version: &str,
    index: u32,
    stop: Option<&StopToken>,
) -> CommandResult<DynamicImage> {
    let direct = || extract_frame_within(path, index, MAX_IMAGE_DIMENSIONS, stop);
    if version.is_empty() || !matches!(container_ext(path).as_str(), "gif" | "png" | "webp") {
        return direct();
    }

    let (reply, answer) = mpsc::channel();
    let request = FrameRequest {
        path: path.to_string(),
        version: version.to_string(),
        index,
        stop: stop.cloned(),
        reply,
    };
    {
        let mut session = SESSION.lock();
        let unsent = match session.as_ref() {
            Some(requests) => requests
                .send(request)
                .err()
                .map(|mpsc::SendError(request)| request),
            None => Some(request),
        };
        if let Some(request) = unsent {
            let (requests, incoming) = mpsc::channel();
            let spawned = std::thread::Builder::new()
                .name("animation-session".into())
                .spawn(move || serve_session(&incoming));
            if spawned.is_ok() && requests.send(request).is_ok() {
                *session = Some(requests);
            }
        }
    }

    answer.recv().unwrap_or_else(|_| direct())
}

struct FrameRequest {
    path: String,
    version: String,
    index: u32,
    stop: Option<StopToken>,
    reply: mpsc::Sender<CommandResult<DynamicImage>>,
}

static SESSION: parking_lot::Mutex<Option<mpsc::Sender<FrameRequest>>> =
    parking_lot::Mutex::new(None);

fn serve_session(incoming: &mpsc::Receiver<FrameRequest>) {
    let mut cursor: Option<AnimationCursor> = None;
    while let Ok(request) = incoming.recv_timeout(SESSION_IDLE) {
        let result = frame_from(&mut cursor, &request);
        let _ = request.reply.send(result);
    }
}

fn frame_from(
    slot: &mut Option<AnimationCursor>,
    request: &FrameRequest,
) -> CommandResult<DynamicImage> {
    let stop = request.stop.as_ref();
    stop.map_or(Ok(()), StopToken::interrupted)?;
    if !slot.as_ref().is_some_and(|cursor| cursor.reaches(request)) {
        *slot = None;
        let Some(animation) = Animation::open(&request.path)? else {
            return extract_frame(&request.path, request.index);
        };
        *slot = Some(AnimationCursor {
            path: request.path.clone(),
            version: request.version.clone(),
            retained: animation
                .canvas_bytes
                .saturating_mul(SESSION_CANVASES)
                .saturating_add(animation.source_bytes)
                <= SESSION_BUDGET_BYTES,
            frames: animation.frames,
            next: 0,
            last: None,
        });
    }
    let Some(cursor) = slot.as_mut() else {
        return extract_frame(&request.path, request.index);
    };
    let result = cursor.frame(request.index, stop);
    let failed = result
        .as_ref()
        .is_err_and(|error| error.code() != ErrorCode::Cancelled);
    if failed || !cursor.retained {
        *slot = None;
    }
    result
}

/// Position of the sequential decode of one source.
struct AnimationCursor {
    path: String,
    version: String,
    /// Whether the state fits [`SESSION_BUDGET_BYTES`]; otherwise the decoder is released after
    /// each reply.
    retained: bool,
    frames: ComposedFrames,
    /// Index of the frame the decoder yields next.
    next: u32,
    last: Option<(u32, DynamicImage)>,
}

impl AnimationCursor {
    fn reaches(&self, request: &FrameRequest) -> bool {
        self.path == request.path
            && self.version == request.version
            && (request.index >= self.next
                || self
                    .last
                    .as_ref()
                    .is_some_and(|(at, _)| *at == request.index))
    }

    fn frame(&mut self, index: u32, stop: Option<&StopToken>) -> CommandResult<DynamicImage> {
        if let Some((at, image)) = &self.last
            && *at == index
        {
            return Ok(image.clone());
        }
        let interrupted = || stop.map_or(Ok(()), StopToken::interrupted);
        while self.next < index {
            interrupted()?;
            next_frame(&mut self.frames, index)?;
            self.next += 1;
        }
        interrupted()?;
        let image = DynamicImage::ImageRgba8(next_frame(&mut self.frames, index)?);
        self.next += 1;
        if self.retained {
            self.last = Some((index, image.clone()));
        }
        Ok(image)
    }
}

fn open_buffered(path: &str) -> CommandResult<BufReader<File>> {
    Ok(BufReader::new(
        File::open(path).context("Failed to open file")?,
    ))
}

/// Reads the 13-byte GIF header and skips the global palette; `false` on a truncated header.
fn read_gif_header(reader: &mut BufReader<File>) -> CommandResult<bool> {
    let mut header = [0u8; 13];
    if reader.read_exact(&mut header).is_err() {
        return Ok(false);
    }
    let packed = header[10];
    if packed & 0x80 != 0 {
        skip(reader, color_table_bytes(packed))?;
    }
    Ok(true)
}

/// Skips an image descriptor (`0x2C`) with its palette and pixel sub-blocks; `false` if truncated.
fn skip_gif_image(reader: &mut BufReader<File>) -> CommandResult<bool> {
    let mut descriptor = [0u8; 9];
    if reader.read_exact(&mut descriptor).is_err() {
        return Ok(false);
    }
    let packed = descriptor[8];
    if packed & 0x80 != 0 {
        skip(reader, color_table_bytes(packed))?;
    }
    skip(reader, 1)?;
    skip_sub_blocks(reader)?;
    Ok(true)
}

/// GIF block reported to the visitor by the walk.
enum GifBlock {
    /// Image descriptor (`0x2C`): one frame.
    Image,
    /// Graphic control extension (`0x21 0xF9`) and its packed byte.
    Control(u8),
}

/// Walks GIF blocks without decoding pixels, stopping at corruption (including a control
/// extension not four bytes long, as in the `gif` decoder), [`MAX_FRAMES`] or a visitor break.
fn walk_gif_blocks(
    path: &str,
    mut visit: impl FnMut(GifBlock) -> ControlFlow<()>,
) -> CommandResult<()> {
    let mut reader = open_buffered(path)?;
    if !read_gif_header(&mut reader)? {
        return Ok(());
    }

    let mut frames = 0u32;
    while frames < MAX_FRAMES {
        let mut marker = [0u8; 1];
        if reader.read_exact(&mut marker).is_err() {
            break;
        }
        let block = match marker[0] {
            0x21 => {
                let mut label = [0u8; 1];
                if reader.read_exact(&mut label).is_err() {
                    break;
                }
                let control = if label[0] == 0xF9 {
                    let mut block = [0u8; 5];
                    if reader.read_exact(&mut block).is_err() || block[0] != 4 {
                        break;
                    }
                    Some(GifBlock::Control(block[1]))
                } else {
                    None
                };
                // Rest of the chain: the zero terminator for a control extension, the extension's
                // own sub-blocks for the others.
                skip_sub_blocks(&mut reader)?;
                control
            }
            0x2C => {
                if !skip_gif_image(&mut reader)? {
                    break;
                }
                frames += 1;
                Some(GifBlock::Image)
            }
            // 0x3B is the trailer; anything else is corruption with block lengths lost.
            _ => break,
        };
        if let Some(block) = block
            && visit(block).is_break()
        {
            break;
        }
    }
    Ok(())
}

/// GIF frame count: image descriptors in the block stream (the header holds no count).
fn count_gif_frames(path: &str) -> CommandResult<u32> {
    let mut frames = 0u32;
    walk_gif_blocks(path, |block| {
        if matches!(block, GifBlock::Image) {
            frames += 1;
        }
        ControlFlow::Continue(())
    })?;
    Ok(frames.max(1))
}

/// Whether any frame's control extension declares a transparent color (low bit of the packed
/// byte). `GifDecoder::color_type()` in `image` 0.25 returns `Rgba8` for any file.
pub(crate) fn gif_declares_transparency(path: &str) -> CommandResult<bool> {
    let mut found = false;
    walk_gif_blocks(path, |block| match block {
        GifBlock::Control(packed) if packed & 0x01 != 0 => {
            found = true;
            ControlFlow::Break(())
        }
        _ => ControlFlow::Continue(()),
    })?;
    Ok(found)
}

/// GIF palette size: 3 bytes per color, the color count is a power of two from the packed byte.
fn color_table_bytes(packed: u8) -> i64 {
    3 * (1i64 << ((packed & 0x07) + 1))
}

/// Skips forward; `seek_relative` keeps the [`BufReader`] buffer that `seek` would discard.
fn skip(reader: &mut BufReader<File>, bytes: i64) -> CommandResult<()> {
    reader.seek_relative(bytes).context("Failed to read file")?;
    Ok(())
}

/// GIF sub-block chain: a length byte, that many data bytes, repeated until a zero length.
fn skip_sub_blocks(reader: &mut BufReader<File>) -> CommandResult<()> {
    loop {
        let mut length = [0u8; 1];
        if reader.read_exact(&mut length).is_err() || length[0] == 0 {
            return Ok(());
        }
        skip(reader, i64::from(length[0]))?;
    }
}

/// APNG frame count from `acTL`, which must precede the first `IDAT`; the walk stops there.
/// A short `acTL` marks a damaged file, not an animation.
fn count_apng_frames(path: &str) -> CommandResult<u32> {
    let mut reader = open_buffered(path)?;
    if !png_chunks::read_signature(&mut reader) {
        return Ok(1);
    }

    while let Some(chunk) = png_chunks::next_header(&mut reader) {
        match &chunk.kind {
            b"acTL" if chunk.length >= 4 => {
                let mut count = [0u8; 4];
                if reader.read_exact(&mut count).is_err() {
                    return Ok(1);
                }
                return Ok(u32::from_be_bytes(count).clamp(1, MAX_FRAMES));
            }
            b"acTL" | b"IDAT" | b"IEND" => return Ok(1),
            _ => png_chunks::skip_rest(&mut reader, chunk.length).context("Failed to read file")?,
        }
    }
    Ok(1)
}

/// WebP frame count: `ANMF` chunks (`ANIM` holds no counter).
fn count_webp_frames(path: &str) -> CommandResult<u32> {
    let mut reader = open_buffered(path)?;

    // "RIFF", the file size and "WEBP": twelve bytes before the first chunk.
    let mut header = [0u8; 12];
    if reader.read_exact(&mut header).is_err() {
        return Ok(1);
    }

    let mut frames = 0u32;
    while frames < MAX_FRAMES {
        let mut chunk = [0u8; 8];
        if reader.read_exact(&mut chunk).is_err() {
            break;
        }
        let length = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
        if &chunk[0..4] == b"ANMF" {
            frames += 1;
        }
        // RIFF chunks are padded to an even boundary.
        skip(&mut reader, i64::from(length) + i64::from(length % 2))?;
    }

    Ok(frames.max(1))
}

#[cfg(target_os = "windows")]
fn count_tiff_pages(path: &str) -> CommandResult<u32> {
    crate::windows_wic::frame_count(path)
        .map(|count| count.clamp(1, MAX_FRAMES))
        .map_err(|error| CommandError::new(ErrorCode::DecodeFailed, error))
}

#[cfg(not(target_os = "windows"))]
fn count_tiff_pages(_path: &str) -> CommandResult<u32> {
    Ok(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    #[test]
    fn gif_frames_are_counted_without_decoding() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("animation.gif");
        let frames: Vec<_> = [
            Rgba([255u8, 0, 0, 255]),
            Rgba([0, 255, 0, 255]),
            Rgba([0, 0, 255, 255]),
        ]
        .into_iter()
        .map(|color| image::Frame::new(ImageBuffer::<Rgba<u8>, Vec<u8>>::from_pixel(8, 8, color)))
        .collect();

        {
            let file = std::fs::File::create(&path).expect("create gif");
            let mut encoder = image::codecs::gif::GifEncoder::new(file);
            encoder.encode_frames(frames).expect("write gif");
        }

        let path = path.to_string_lossy().to_string();
        let info = frame_info(&path).expect("frame info");
        assert_eq!(info.frame_count, 3);
        assert_eq!(info.kind, FrameKind::Animation);

        let second = extract_frame(&path, 1).expect("second frame");
        assert_eq!(second.to_rgba8().get_pixel(0, 0).0, [0, 255, 0, 255]);
    }

    /// Frame `index` is gray at that level. `stop` is raised once frame 2 is decoded.
    fn cursor_stopping_after_frame_two(
        retained: bool,
        stop: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> AnimationCursor {
        let stop = std::sync::Arc::clone(stop);
        let frames = (0..10u8).map(move |index| {
            if index == 2 {
                stop.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            Ok((ImageBuffer::from_pixel(1, 1, Rgba([index; 4])), 0))
        });
        AnimationCursor {
            path: String::new(),
            version: String::new(),
            retained,
            frames: Box::new(frames),
            next: 0,
            last: None,
        }
    }

    #[test]
    fn a_cancelled_jump_stops_between_frames_and_keeps_the_position() {
        let flag = std::sync::Arc::default();
        let mut cursor = cursor_stopping_after_frame_two(true, &flag);

        let error = cursor
            .frame(9, Some(&StopToken::new(std::sync::Arc::clone(&flag))))
            .expect_err("the jump must be cancelled");

        assert_eq!(error.code(), ErrorCode::Cancelled);
        assert_eq!(cursor.next, 3);
        let frame = cursor.frame(5, None).expect("a later frame");
        assert_eq!(frame.to_rgba8().get_pixel(0, 0).0, [5; 4]);
    }

    #[test]
    fn only_a_retained_session_keeps_the_last_frame() {
        for retained in [true, false] {
            let mut cursor = cursor_stopping_after_frame_two(retained, &std::sync::Arc::default());

            cursor.frame(1, None).expect("frame");

            assert_eq!(cursor.last.is_some(), retained);
        }
    }

    #[test]
    fn gif_transparency_is_read_from_the_container() {
        let dir = tempfile::tempdir().expect("create tempdir");

        let opaque = dir.path().join("opaque.gif");
        let clear = dir.path().join("clear.gif");
        for (path, alpha) in [(&opaque, 255u8), (&clear, 0u8)] {
            let file = std::fs::File::create(path).expect("create gif");
            let mut encoder = image::codecs::gif::GifEncoder::new(file);
            encoder
                .encode_frame(image::Frame::new(
                    ImageBuffer::<Rgba<u8>, Vec<u8>>::from_pixel(8, 8, Rgba([10u8, 20, 30, alpha])),
                ))
                .expect("write gif");
        }

        assert!(
            !gif_declares_transparency(&opaque.to_string_lossy()).expect("opaque"),
            "an opaque GIF declares no transparent color"
        );
        assert!(
            gif_declares_transparency(&clear.to_string_lossy()).expect("clear"),
            "a GIF with a transparent pixel declares a transparent color"
        );
    }

    #[test]
    fn truncated_gif_reports_no_transparency() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("cut.gif");
        std::fs::write(&path, b"GIF89a\x08\x00\x08\x00\x00").expect("write");

        assert!(!gif_declares_transparency(&path.to_string_lossy()).expect("truncated"));
    }

    #[test]
    fn plain_png_reports_a_single_frame() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("plain.png");
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(8, 8, Rgba([1u8, 2, 3, 255])))
            .save(&path)
            .expect("write png");

        let info = frame_info(&path.to_string_lossy()).expect("frame info");
        assert_eq!(info.frame_count, 1);
        assert_eq!(info.kind, FrameKind::Single);
    }

    #[test]
    fn plain_webp_reports_a_single_frame() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("plain.webp");
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(8, 8, Rgba([1u8, 2, 3, 255])))
            .save(&path)
            .expect("write webp");

        let info = frame_info(&path.to_string_lossy()).expect("frame info");
        assert_eq!(info.frame_count, 1);
    }

    /// Two-color palette; its size is declared by the three low bits of the packed byte.
    const GIF_PALETTE: [u8; 6] = [0, 0, 0, 255, 255, 255];
    /// High bit of the packed byte: a palette is present.
    const GIF_HAS_PALETTE: u8 = 0x80;
    /// Low bit of the control extension's packed byte: a transparent color is declared.
    const GIF_TRANSPARENT: u8 = 0x01;

    /// GIF frame for the assembler: an own palette and a control extension before it.
    #[derive(Clone, Copy)]
    struct GifFrame {
        local_palette: bool,
        /// Packed byte of the control extension; `None` means no extension at all.
        control: Option<u8>,
    }

    impl GifFrame {
        fn plain() -> Self {
            Self {
                local_palette: true,
                control: None,
            }
        }

        fn transparent() -> Self {
            Self {
                local_palette: true,
                control: Some(GIF_TRANSPARENT),
            }
        }
    }

    /// GIF with the given frames, assembled from bytes: the `image` encoder writes one file layout
    /// only (global palette, one kind of control extension), and parsing must handle the others.
    fn gif_bytes(global_palette: bool, frames: &[GifFrame]) -> Vec<u8> {
        let mut out = Vec::from(*b"GIF89a");
        out.extend_from_slice(&2u16.to_le_bytes()); // screen width
        out.extend_from_slice(&2u16.to_le_bytes()); // screen height
        out.push(if global_palette { GIF_HAS_PALETTE } else { 0 });
        out.extend_from_slice(&[0x00, 0x00]); // background color and pixel aspect ratio
        if global_palette {
            out.extend_from_slice(&GIF_PALETTE);
        }

        for frame in frames {
            if let Some(packed) = frame.control {
                out.extend_from_slice(&[0x21, 0xF9, 0x04, packed]);
                out.extend_from_slice(&0u16.to_le_bytes()); // delay
                out.push(0); // transparent color index
                out.push(0x00); // end of sub-block chain
            }
            out.push(0x2C); // image descriptor
            out.extend_from_slice(&[0, 0, 0, 0]); // frame position
            out.extend_from_slice(&2u16.to_le_bytes());
            out.extend_from_slice(&2u16.to_le_bytes());
            out.push(if frame.local_palette {
                GIF_HAS_PALETTE
            } else {
                0
            });
            if frame.local_palette {
                out.extend_from_slice(&GIF_PALETTE);
            }
            out.push(0x02); // LZW code size
            out.push(0x02); // sub-block of two bytes
            out.extend_from_slice(&[0x44, 0x01]);
            out.push(0x00); // end of sub-block chain
        }
        out.push(0x3B); // trailer
        out
    }

    #[test]
    fn gif_frames_are_counted_with_any_combination_of_palettes() {
        let dir = tempfile::tempdir().expect("create tempdir");

        for (global, local) in [(true, true), (true, false), (false, true), (false, false)] {
            let path = dir.path().join(format!("g{global}-l{local}.gif"));
            let frames = [GifFrame {
                local_palette: local,
                control: None,
            }; 3];
            std::fs::write(&path, gif_bytes(global, &frames)).expect("write gif");

            let info = frame_info(&path.to_string_lossy()).expect("frame info");

            assert_eq!(
                info.frame_count, 3,
                "глобальная палитра: {global}, локальная: {local}"
            );
            assert_eq!(info.kind, FrameKind::Animation);
        }
    }

    #[test]
    fn gif_transparency_comes_only_from_the_control_extension() {
        let dir = tempfile::tempdir().expect("create tempdir");

        let cases: [(&str, bool, Vec<GifFrame>); 4] = [
            // No extension at all: no transparent color declared.
            ("none", false, vec![GifFrame::plain()]),
            // Extension present, low bit of the packed byte clear.
            (
                "opaque",
                false,
                vec![GifFrame {
                    local_palette: true,
                    control: Some(0x00),
                }],
            ),
            // The same bit set.
            ("clear", true, vec![GifFrame::transparent()]),
            // Declared by a frame other than the first.
            (
                "later",
                true,
                vec![GifFrame::plain(), GifFrame::transparent()],
            ),
        ];

        for (name, expected, frames) in cases {
            let path = dir.path().join(format!("{name}.gif"));
            std::fs::write(&path, gif_bytes(true, &frames)).expect("write gif");

            assert_eq!(
                gif_declares_transparency(&path.to_string_lossy()).expect(name),
                expected,
                "случай «{name}»"
            );
        }
    }

    #[test]
    fn gif_transparency_is_found_without_a_global_palette() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("no-palette.gif");
        std::fs::write(&path, gif_bytes(false, &[GifFrame::transparent()])).expect("write gif");

        assert!(gif_declares_transparency(&path.to_string_lossy()).expect("transparency"));
    }

    #[test]
    fn gif_walk_stops_at_a_malformed_control_block() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("broken.gif");
        let mut bytes = gif_bytes(
            true,
            &[
                GifFrame::plain(),
                GifFrame::transparent(),
                GifFrame::transparent(),
            ],
        );
        // Corrupt the length byte right after the extension label, leaving the transparency bit
        // after it set.
        let length_at = bytes
            .windows(2)
            .position(|pair| pair == [0x21, 0xF9])
            .expect("управляющее расширение")
            + 2;
        bytes[length_at] = 5;
        std::fs::write(&path, bytes).expect("write gif");

        let path = path.to_string_lossy();
        assert!(!gif_declares_transparency(&path).expect("broken"));
        assert_eq!(count_gif_frames(&path).expect("broken"), 1);
    }

    /// PNG with the given chunks. The frame counter reads chunk headers only, so no pixels are
    /// needed, just correct chunk order and lengths.
    fn png_with_chunks(chunks: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        for (kind, payload) in chunks {
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            let mut checked = kind.to_vec();
            checked.extend_from_slice(payload);
            out.extend_from_slice(&checked);
            out.extend_from_slice(&crc32fast::hash(&checked).to_be_bytes());
        }
        out
    }

    /// Image header: 2×2, eight bits per channel, RGBA.
    fn png_ihdr() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&2u32.to_be_bytes());
        out.extend_from_slice(&2u32.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0]);
        out
    }

    #[test]
    fn apng_reports_the_declared_frame_count() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("animation.png");
        let mut actl = Vec::new();
        actl.extend_from_slice(&7u32.to_be_bytes()); // frames
        actl.extend_from_slice(&0u32.to_be_bytes()); // loops: infinite
        std::fs::write(
            &path,
            png_with_chunks(&[
                (b"IHDR", png_ihdr()),
                (b"acTL", actl),
                (b"IDAT", vec![0; 4]),
                (b"IEND", Vec::new()),
            ]),
        )
        .expect("write apng");

        let info = frame_info(&path.to_string_lossy()).expect("frame info");

        assert_eq!(info.frame_count, 7);
        assert_eq!(info.kind, FrameKind::Animation);
    }

    #[test]
    fn apng_frame_count_needs_a_whole_actl_in_a_png() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let mut actl = Vec::new();
        actl.extend_from_slice(&7u32.to_be_bytes());
        actl.extend_from_slice(&0u32.to_be_bytes());
        let whole = png_with_chunks(&[
            (b"IHDR", png_ihdr()),
            (b"acTL", actl),
            (b"IDAT", vec![0; 4]),
            (b"IEND", Vec::new()),
        ]);
        let short = png_with_chunks(&[
            (b"IHDR", png_ihdr()),
            (b"acTL", vec![0, 0]),
            (b"IDAT", vec![0; 4]),
            (b"IEND", Vec::new()),
        ]);
        let mut foreign = whole.clone();
        foreign[1] = b'X';

        for (name, bytes) in [("short", short), ("foreign", foreign)] {
            let path = dir.path().join(format!("{name}.png"));
            std::fs::write(&path, bytes).expect("write png");

            assert_eq!(
                count_apng_frames(&path.to_string_lossy()).expect(name),
                1,
                "{name}"
            );
        }
    }

    #[test]
    fn apng_ignores_a_frame_count_declared_after_the_pixels() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("late.png");
        let mut actl = Vec::new();
        actl.extend_from_slice(&5u32.to_be_bytes());
        actl.extend_from_slice(&0u32.to_be_bytes());
        std::fs::write(
            &path,
            png_with_chunks(&[
                (b"IHDR", png_ihdr()),
                (b"IDAT", vec![0; 4]),
                (b"acTL", actl),
                (b"IEND", Vec::new()),
            ]),
        )
        .expect("write png");

        assert_eq!(
            frame_info(&path.to_string_lossy())
                .expect("frame info")
                .frame_count,
            1
        );
    }

    /// WebP with the given chunks inside a RIFF header.
    fn webp_with_chunks(chunks: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut body = Vec::from(*b"WEBP");
        for (kind, payload) in chunks {
            body.extend_from_slice(kind.as_slice());
            body.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            body.extend_from_slice(payload);
            // RIFF chunks are padded to an even boundary.
            if payload.len() % 2 == 1 {
                body.push(0);
            }
        }
        let mut out = Vec::from(*b"RIFF");
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn animated_webp_frames_are_counted_by_chunks() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("animation.webp");
        let mut chunks: Vec<(&[u8; 4], Vec<u8>)> = vec![
            (b"VP8X", vec![0x02, 0, 0, 0, 1, 0, 0, 1, 0, 0]),
            (b"ANIM", vec![0; 6]),
        ];
        for _ in 0..4 {
            chunks.push((b"ANMF", vec![0; 17]));
        }
        std::fs::write(&path, webp_with_chunks(&chunks)).expect("write webp");

        let info = frame_info(&path.to_string_lossy()).expect("frame info");

        assert_eq!(info.frame_count, 4);
        assert_eq!(info.kind, FrameKind::Animation);
    }

    #[test]
    fn odd_sized_webp_chunks_do_not_desync_the_walk() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("padded.webp");
        let chunks: Vec<(&[u8; 4], Vec<u8>)> = vec![
            (b"VP8X", vec![0x02, 0, 0, 0, 1, 0, 0, 1, 0, 0]),
            (b"XMP ", vec![0; 5]),
            (b"ANMF", vec![0; 17]),
            (b"ANMF", vec![0; 17]),
        ];
        std::fs::write(&path, webp_with_chunks(&chunks)).expect("write webp");

        assert_eq!(
            frame_info(&path.to_string_lossy())
                .expect("frame info")
                .frame_count,
            2
        );
    }

    /// Uncompressed zlib stream: header, one stored block and an Adler-32 checksum. Used for APNG
    /// chunk data because no animated PNG encoder is in the dependency graph.
    fn stored_zlib(raw: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01];
        out.push(0x01); // final block, uncompressed
        out.extend_from_slice(&(raw.len() as u16).to_le_bytes());
        out.extend_from_slice(&(!(raw.len() as u16)).to_le_bytes());
        out.extend_from_slice(raw);

        let (mut a, mut b) = (1u32, 0u32);
        for byte in raw {
            a = (a + u32::from(*byte)) % 65521;
            b = (b + a) % 65521;
        }
        out.extend_from_slice(&((b << 16) | a).to_be_bytes());
        out
    }

    /// Scanlines of a single-color 2×2 frame, each preceded by a filter byte.
    fn apng_frame_scanlines(color: [u8; 4]) -> Vec<u8> {
        let mut raw = Vec::new();
        for _ in 0..2 {
            // Row filter: none.
            raw.extend_from_slice(&[0]);
            for _ in 0..2 {
                raw.extend_from_slice(&color);
            }
        }
        raw
    }

    /// Frame control chunk: size, position, delay and blend rules.
    fn apng_fctl(sequence: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&sequence.to_be_bytes());
        out.extend_from_slice(&2u32.to_be_bytes()); // width
        out.extend_from_slice(&2u32.to_be_bytes()); // height
        out.extend_from_slice(&0u32.to_be_bytes()); // x offset
        out.extend_from_slice(&0u32.to_be_bytes()); // y offset
        out.extend_from_slice(&1u16.to_be_bytes()); // delay numerator
        out.extend_from_slice(&10u16.to_be_bytes()); // delay denominator
        out.push(0); // dispose op: none
        out.push(0); // blend op: source
        out
    }

    /// Two-frame 2×2 APNG: the first frame in `IDAT`, the second in `fdAT`.
    fn two_frame_apng(first: [u8; 4], second: [u8; 4]) -> Vec<u8> {
        let mut actl = Vec::new();
        actl.extend_from_slice(&2u32.to_be_bytes()); // frames
        actl.extend_from_slice(&0u32.to_be_bytes()); // loops: infinite

        // Sequence numbers are shared by both chunk kinds and must be consecutive: the first
        // `fcTL` is 0, the second `fcTL` is 1, and its `fdAT` is 2.
        let mut fdat = 2u32.to_be_bytes().to_vec();
        fdat.extend_from_slice(&stored_zlib(&apng_frame_scanlines(second)));

        png_with_chunks(&[
            (b"IHDR", png_ihdr()),
            (b"acTL", actl),
            (b"fcTL", apng_fctl(0)),
            (b"IDAT", stored_zlib(&apng_frame_scanlines(first))),
            (b"fcTL", apng_fctl(1)),
            (b"fdAT", fdat),
            (b"IEND", Vec::new()),
        ])
    }

    #[test]
    fn apng_frames_are_extracted_by_index() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("animation.png");
        let first = [200u8, 10, 10, 255];
        let second = [10u8, 20, 200, 255];
        std::fs::write(&path, two_frame_apng(first, second)).expect("write apng");
        let path = path.to_string_lossy().to_string();

        assert_eq!(frame_info(&path).expect("frame info").frame_count, 2);
        assert_eq!(
            extract_frame(&path, 0)
                .expect("frame 0")
                .to_rgba8()
                .get_pixel(0, 0)
                .0,
            first
        );
        assert_eq!(
            extract_frame(&path, 1)
                .expect("frame 1")
                .to_rgba8()
                .get_pixel(0, 0)
                .0,
            second
        );
        assert!(
            extract_frame(&path, 2).is_err(),
            "кадра за последним нет, и просить его — ошибка"
        );
    }

    /// The fixture is built with the encoder the converter uses; the app has no VP8L parser of its
    /// own, and a hand-made fixture would only test itself.
    #[test]
    fn animated_webp_frames_are_extracted_by_index() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("animation.webp");
        let first = [200u8, 10, 10, 255];
        let second = [10u8, 20, 200, 255];

        let mut encoder = webpx::AnimationEncoder::new(8, 8).expect("webp encoder");
        for (index, color) in [first, second].into_iter().enumerate() {
            let buffer = ImageBuffer::<Rgba<u8>, Vec<u8>>::from_pixel(8, 8, Rgba(color));
            encoder
                .add_frame_rgba(buffer.as_raw(), index as i32 * 100)
                .expect("add frame");
        }
        std::fs::write(&path, encoder.finish(200).expect("finish webp")).expect("write webp");
        let path = path.to_string_lossy().to_string();

        assert_eq!(frame_info(&path).expect("frame info").frame_count, 2);
        // Tolerance: the encoder passes the frame through YUV; the colors are far apart.
        for (index, expected) in [(0u32, first), (1, second)] {
            let got = extract_frame(&path, index)
                .unwrap_or_else(|error| panic!("кадр {index}: {error}"))
                .to_rgba8()
                .get_pixel(0, 0)
                .0;
            for channel in 0..4 {
                let delta = got[channel].abs_diff(expected[channel]);
                assert!(delta <= 2, "кадр {index}, канал {channel}: {got:?}");
            }
        }
    }

    #[test]
    fn formats_without_frames_answer_one() {
        let info = frame_info("photo.jpg").expect("frame info");
        assert_eq!(info.frame_count, 1);
        assert_eq!(info.kind, FrameKind::Single);
    }

    /// Two-page 2×2 TIFF built from bytes, since `image` writes single pages only.
    #[cfg(windows)]
    fn two_page_tiff(first: [u8; 3], second: [u8; 3]) -> Vec<u8> {
        const PIXELS_PER_PAGE: u32 = 4;
        const PAGE_BYTES: u32 = PIXELS_PER_PAGE * 3;
        const FIRST_PAGE_AT: u32 = 8;
        const SECOND_PAGE_AT: u32 = FIRST_PAGE_AT + PAGE_BYTES;
        const BITS_AT: u32 = SECOND_PAGE_AT + PAGE_BYTES;
        const FIRST_IFD_AT: u32 = BITS_AT + 6;
        /// Entry count, 12-byte entries and the link to the next directory.
        const IFD_BYTES: u32 = 2 + 10 * 12 + 4;
        const SECOND_IFD_AT: u32 = FIRST_IFD_AT + IFD_BYTES;

        let mut out = Vec::new();
        out.extend_from_slice(b"II\x2a\x00");
        out.extend_from_slice(&FIRST_IFD_AT.to_le_bytes());

        for color in [first, second] {
            for _ in 0..PIXELS_PER_PAGE {
                out.extend_from_slice(&color);
            }
        }
        for _ in 0..3 {
            out.extend_from_slice(&8u16.to_le_bytes());
        }

        // Type 3 is SHORT, type 4 is LONG. A SHORT value sits in the entry itself, in the first
        // two bytes of the value field.
        for (ifd_at, page_at) in [
            (FIRST_IFD_AT, FIRST_PAGE_AT),
            (SECOND_IFD_AT, SECOND_PAGE_AT),
        ] {
            let entries: [(u16, u16, u32, u32); 10] = [
                (256, 3, 1, 2),          // ImageWidth
                (257, 3, 1, 2),          // ImageLength
                (258, 3, 3, BITS_AT),    // BitsPerSample
                (259, 3, 1, 1),          // Compression: none
                (262, 3, 1, 2),          // PhotometricInterpretation: RGB
                (273, 4, 1, page_at),    // StripOffsets
                (277, 3, 1, 3),          // SamplesPerPixel
                (278, 3, 1, 2),          // RowsPerStrip
                (279, 4, 1, PAGE_BYTES), // StripByteCounts
                (284, 3, 1, 1),          // PlanarConfiguration
            ];

            out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            for (tag, kind, count, value) in entries {
                out.extend_from_slice(&tag.to_le_bytes());
                out.extend_from_slice(&kind.to_le_bytes());
                out.extend_from_slice(&count.to_le_bytes());
                out.extend_from_slice(&value.to_le_bytes());
            }
            let next = if ifd_at == FIRST_IFD_AT {
                SECOND_IFD_AT
            } else {
                0
            };
            out.extend_from_slice(&next.to_le_bytes());
        }

        out
    }

    #[cfg(windows)]
    #[test]
    fn tiff_pages_are_listed_and_read_separately() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("scan.tiff");
        std::fs::write(&path, two_page_tiff([200, 10, 10], [10, 20, 200])).expect("write tiff");

        let path = path.to_string_lossy().to_string();
        let info = frame_info(&path).expect("frame info");
        assert_eq!(info.frame_count, 2);
        assert_eq!(info.kind, FrameKind::Pages);

        let second = extract_frame(&path, 1).expect("second page");
        assert_eq!(second.to_rgba8().get_pixel(0, 0).0, [10, 20, 200, 255]);
    }
}
