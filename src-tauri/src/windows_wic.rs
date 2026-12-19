use crate::utils::MAX_IMAGE_DIMENSIONS;
use image::DynamicImage;
use windows::{
    Win32::Foundation::{GENERIC_READ, WINCODEC_ERR_COMPONENTNOTFOUND},
    Win32::Graphics::Imaging::*,
    core::{Interface, PCWSTR},
};

/// Why the system codec returned no frame. `NoCodec` is separate for RAW: the decoder comes from a
/// Microsoft Store extension, so its absence is fixable by the user, not a broken file.
pub enum DecodeError {
    NoCodec,
    /// A side exceeds [`MAX_IMAGE_DIMENSIONS`] under [`FrameSize::Native`].
    TooLarge {
        width: u32,
        height: u32,
    },
    Failed(String),
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoCodec => write!(f, "No system codec for this file"),
            Self::TooLarge { width, height } => write!(
                f,
                "Image dimensions {width}x{height} exceed maximum {MAX_IMAGE_DIMENSIONS}"
            ),
            Self::Failed(message) => write!(f, "{message}"),
        }
    }
}

/// Frame size the caller needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameSize {
    /// Unscaled; a side over [`MAX_IMAGE_DIMENSIONS`] fails with [`DecodeError::TooLarge`] before
    /// any buffer is allocated.
    Native,
    /// Reduced to [`fit`] the given side, the size [`frame_dimensions_within`] tells.
    Within(u32),
    /// The scaling step of the codec closest to [`Self::Within`], which may exceed it.
    Closest(u32),
}

impl From<String> for DecodeError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

/// The size a `w`×`h` frame is reduced to so that no side exceeds `max`.
pub(crate) fn fit(w: u32, h: u32, max: u32) -> (u32, u32) {
    if w <= max && h <= max {
        return (w, h);
    }
    let s = (max as f64 / w as f64).min(max as f64 / h as f64);
    (
        ((w as f64 * s).round() as u32).max(1),
        ((h as f64 * s).round() as u32).max(1),
    )
}

/// Opens the system decoder for a file. The caller classifies the error, as RAW development,
/// frame counting and profile reading use different error types.
///
/// # Safety
///
/// COM must be initialized on this thread; [`wic_factory`], the only source of `factory`,
/// guarantees it.
///
/// [`wic_factory`]: crate::windows_thumbnail::wic_factory
unsafe fn create_decoder(
    factory: &IWICImagingFactory,
    path: &str,
) -> windows::core::Result<IWICBitmapDecoder> {
    let wide = crate::utils::wide_null(path);
    // SAFETY: `wide` is NUL-terminated and alive until the call ends, COM is initialized by the
    // function's contract, and `windows-rs` counts references of the result.
    unsafe {
        factory.CreateDecoderFromFilename(
            PCWSTR(wide.as_ptr()),
            None,
            GENERIC_READ,
            WICDecodeMetadataCacheOnDemand,
        )
    }
}

/// The factory and requested frame of a file, for [`decode_frame_detailed`], [`frame_dimensions`]
/// and [`color_profile`].
fn open_frame(
    path: &str,
    index: u32,
) -> Result<(IWICImagingFactory, IWICBitmapFrameDecode), DecodeError> {
    let factory = crate::windows_thumbnail::wic_factory()?;

    // SAFETY: the factory was obtained above, so COM is initialized on this thread; the rest goes
    // through `windows-rs` wrappers, which also count COM references.
    unsafe {
        let decoder = create_decoder(&factory, path).map_err(|e| {
            if e.code() == WINCODEC_ERR_COMPONENTNOTFOUND {
                DecodeError::NoCodec
            } else {
                DecodeError::Failed(format!("WIC decoder: {e}"))
            }
        })?;
        let frame = decoder
            .GetFrame(index)
            .map_err(|e| DecodeError::Failed(format!("WIC frame {index}: {e}")))?;
        Ok((factory, frame))
    }
}

/// Decodes with downscaling: JPEG scales in the DCT domain (1/2^n), about 2x faster; other codecs
/// use a full decode and a Fant scaler. A side is >= `target`; the caller does the exact fit.
pub fn decode_scaled(path: &str, target: u32) -> Result<DynamicImage, String> {
    decode_frame_detailed(path, 0, FrameSize::Closest(target)).map_err(|e| e.to_string())
}

/// First frame at native size, for formats only the system decodes (HEIC/HEIF, AVIF). Pixels
/// are in file order, without EXIF orientation.
pub fn decode_native(path: &str) -> Result<DynamicImage, DecodeError> {
    decode_frame_detailed(path, 0, FrameSize::Native)
}

/// [`decode_scaled`] with EXIF orientation applied. WIC does not apply it, and re-encoded copies
/// (thumbnails, oversized frames, perceptual hash sources) carry no EXIF for the WebView to use.
pub fn decode_scaled_oriented(path: &str, target: u32) -> Result<DynamicImage, String> {
    let mut img = decode_scaled(path, target)?;
    if let Some(orientation) = exif_orientation(path) {
        img.apply_orientation(orientation);
    }
    Ok(img)
}

/// EXIF orientation, for frames sent to the WebView as re-encoded copies without EXIF.
pub fn exif_orientation(path: &str) -> Option<image::metadata::Orientation> {
    let file = std::fs::File::open(path).ok()?;
    let exif = crate::commands::exif::exif_of(file).ok()?;
    let value = exif
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)?
        .value
        .get_uint(0)?;
    image::metadata::Orientation::from_exif(value as u8)
}

/// First frame [`FrameSize::Within`] `target`, with the failure reason: RAW development shows
/// different messages for a missing codec and a failed one.
pub fn decode_scaled_detailed(path: &str, target: u32) -> Result<DynamicImage, DecodeError> {
    decode_frame_detailed(path, 0, FrameSize::Within(target))
}

/// Frame count by the system codec, for multi-page TIFF: the `image` crate opens only the first
/// directory and misses variants such as one-bit fax and JPEG-packed files.
pub fn frame_count(path: &str) -> Result<u32, String> {
    let factory = crate::windows_thumbnail::wic_factory()?;

    // SAFETY: the factory was obtained above, so COM is initialized on this thread; the rest
    // goes through `windows-rs` wrappers.
    unsafe {
        let decoder = create_decoder(&factory, path).map_err(|e| format!("WIC decoder: {e}"))?;
        decoder
            .GetFrameCount()
            .map_err(|e| format!("WIC frame count: {e}"))
    }
}

/// Frame `index` [`FrameSize::Within`] `target`. Multi-page TIFF scans can exceed the size limit
/// and must be downscaled like a single image.
pub fn decode_frame(path: &str, index: u32, target: u32) -> Result<DynamicImage, String> {
    decode_frame_detailed(path, index, FrameSize::Within(target)).map_err(|e| e.to_string())
}

/// Frame `index` at `size`, reporting a missing codec apart.
pub fn decode_frame_detailed(
    path: &str,
    index: u32,
    size: FrameSize,
) -> Result<DynamicImage, DecodeError> {
    let (factory, frame) = open_frame(path, index)?;
    let (ow, oh) = frame_size(&frame)?;

    // SAFETY: the factory and frame come from `open_frame`, so COM is initialized on this thread;
    // `windows-rs` wrappers count references, and the pixel buffer is sized from the frame
    // dimensions and passed together with its stride.
    unsafe {
        let target = match size {
            FrameSize::Within(target) | FrameSize::Closest(target) => target,
            FrameSize::Native => {
                if ow > MAX_IMAGE_DIMENSIONS || oh > MAX_IMAGE_DIMENSIONS {
                    return Err(DecodeError::TooLarge {
                        width: ow,
                        height: oh,
                    });
                }
                let converted = WICConvertBitmapSource(&GUID_WICPixelFormat32bppRGBA, &frame)
                    .map_err(|e| format!("WIC convert: {e}"))?;
                let stride = ow * 4;
                let mut buf = vec![0u8; stride as usize * oh as usize];
                converted
                    .CopyPixels(std::ptr::null(), stride, &mut buf)
                    .map_err(|e| format!("WIC CopyPixels: {e}"))?;
                let img = image::RgbaImage::from_raw(ow, oh, buf)
                    .ok_or_else(|| "Failed to create image from WIC pixels".to_string())?;
                return Ok(DynamicImage::ImageRgba8(img));
            }
        };
        let (tw, th) = fit(ow, oh, target);
        let exact = matches!(size, FrameSize::Within(_));

        if let Ok(transform) = frame.cast::<IWICBitmapSourceTransform>() {
            let (mut cw, mut ch) = (tw, th);
            if transform.GetClosestSize(&mut cw, &mut ch).is_ok()
                && cw >= 1
                && ch >= 1
                && (cw < ow || ch < oh)
                && (!exact || (cw >= tw && ch >= th))
                // Codecs scale in steps, so the closest size can exceed the requested one.
                && crate::utils::fits_decode_budget(cw, ch)
            {
                // The buffer length is computed in usize; a u32 product overflows on huge frames.
                let stride = cw * 4;
                let mut buf = vec![0u8; stride as usize * ch as usize];
                if transform
                    .CopyPixels(
                        std::ptr::null(),
                        cw,
                        ch,
                        &GUID_WICPixelFormat32bppBGRA,
                        WICBitmapTransformRotate0,
                        stride,
                        &mut buf,
                    )
                    .is_ok()
                {
                    let step = bgra_to_image(cw, ch, buf)?;
                    if !exact || (cw, ch) == (tw, th) {
                        return Ok(step);
                    }
                    return crate::commands::thumbnail::resize_to(step, (tw, th), false)
                        .map_err(|e| DecodeError::Failed(e.to_string()));
                }
            }
        }

        if !crate::utils::fits_decode_budget(tw, th) {
            return Err(DecodeError::Failed(format!(
                "WIC scaled decode of {tw}x{th} exceeds the memory budget"
            )));
        }

        let converted = WICConvertBitmapSource(&GUID_WICPixelFormat32bppBGRA, &frame)
            .map_err(|e| format!("WIC convert: {e}"))?;
        let scaler = factory
            .CreateBitmapScaler()
            .map_err(|e| format!("WIC scaler: {e}"))?;
        scaler
            .Initialize(&converted, tw, th, WICBitmapInterpolationModeFant)
            .map_err(|e| format!("WIC scaler init: {e}"))?;
        let stride = tw * 4;
        let mut buf = vec![0u8; stride as usize * th as usize];
        scaler
            .CopyPixels(std::ptr::null(), stride, &mut buf)
            .map_err(|e| format!("WIC CopyPixels: {e}"))?;
        bgra_to_image(tw, th, buf).map_err(DecodeError::from)
    }
}

/// Frame dimensions without decoding pixels; the fallback for formats whose header the `image`
/// crate cannot parse (HEIC/HEIF and other system codecs).
pub fn frame_dimensions(path: &str) -> Result<(u32, u32), String> {
    let (_factory, frame) = open_frame(path, 0).map_err(|e| e.to_string())?;
    frame_size(&frame)
}

/// Dimensions of [`decode_frame`] at `target`, without decoding pixels.
pub fn frame_dimensions_within(path: &str, index: u32, target: u32) -> Result<(u32, u32), String> {
    let (_factory, frame) = open_frame(path, index).map_err(|e| e.to_string())?;
    let (width, height) = frame_size(&frame)?;
    Ok(fit(width, height, target))
}

/// Frame dimensions as the codec reports them, without EXIF rotation.
fn frame_size(frame: &IWICBitmapFrameDecode) -> Result<(u32, u32), String> {
    let (mut width, mut height) = (0u32, 0u32);
    // SAFETY: the frame comes from `open_frame`, so COM is initialized on this thread and the
    // object is alive; the output pointers refer to locals of this function.
    unsafe { frame.GetSize(&mut width, &mut height) }.map_err(|e| format!("WIC size: {e}"))?;
    Ok((width, height))
}

fn bgra_to_image(w: u32, h: u32, mut bgra: Vec<u8>) -> Result<DynamicImage, String> {
    for chunk in bgra.as_chunks_mut::<4>().0 {
        chunk.swap(0, 2);
    }
    let img = image::RgbaImage::from_raw(w, h, bgra)
        .ok_or_else(|| "Failed to create image from WIC pixels".to_string())?;
    Ok(DynamicImage::ImageRgba8(img))
}

/// Color contexts requested per frame. `windows-rs` cannot query the count with a null pointer,
/// so the request over-asks; usually there is one context.
const COLOR_CONTEXTS: usize = 4;

/// Profile buffer sizes: photo profiles fit the first, the second covers profiles with lookup
/// tables (ProPhoto, CMYK).
const COLOR_PROFILE_STEPS: [usize; 2] = [64 * 1024, 4 * 1024 * 1024];

/// ICC profile of the file's first frame, if any. Needed where the frame is re-encoded:
/// `IWICFormatConverter` drops the profile, so a Display P3 HEIC would look like muted sRGB.
pub fn color_profile(path: &str) -> Option<Vec<u8>> {
    let (factory, frame) = open_frame(path, 0).ok()?;

    // SAFETY: the factory and frame come from `open_frame`, so COM is initialized on this thread.
    // `GetColorContexts` dereferences every array element, so it is not called if any
    // `CreateColorContext` failed. `actual` is a valid stack pointer; `windows-rs` counts
    // references.
    unsafe {
        let mut contexts: [Option<IWICColorContext>; COLOR_CONTEXTS] =
            std::array::from_fn(|_| factory.CreateColorContext().ok());
        if contexts.iter().any(Option::is_none) {
            return None;
        }

        let mut actual = 0u32;
        frame.GetColorContexts(&mut contexts, &mut actual).ok()?;

        contexts
            .iter()
            .take(actual as usize)
            .flatten()
            .filter(
                |context| matches!(context.GetType(), Ok(kind) if kind == WICColorContextProfile),
            )
            .find_map(|context| profile_bytes(context))
    }
}

/// Profile bytes from a context whose type is already checked.
///
/// # Safety
///
/// COM must be initialized on the calling thread and `context` must stay alive for the call.
unsafe fn profile_bytes(context: &IWICColorContext) -> Option<Vec<u8>> {
    for size in COLOR_PROFILE_STEPS {
        let mut buffer = vec![0u8; size];
        let mut actual = 0u32;
        // SAFETY: the buffer outlives the call and its length is passed with it; `actual` is a
        // valid stack pointer. WIC reports a too-small buffer as an error, not an overflow, and
        // the second loop step relies on that.
        if unsafe { context.GetProfileBytes(&mut buffer, &mut actual) }.is_ok() {
            buffer.truncate(actual as usize);
            return (!buffer.is_empty()).then_some(buffer);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// JPEG scales only by powers of two, so none of these sides is a step of the codec.
    #[test]
    fn a_frame_within_a_side_has_the_announced_size() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("photo.jpg");
        image::RgbImage::from_pixel(800, 600, image::Rgb([200, 100, 50]))
            .save(&path)
            .expect("write jpeg");
        let path = path.to_str().expect("path to str");

        for side in [700, 333, 150] {
            let frame = decode_frame(path, 0, side).expect("decode frame");
            assert_eq!(
                Ok((frame.width(), frame.height())),
                frame_dimensions_within(path, 0, side),
                "side {side}"
            );
        }
    }

    #[test]
    fn a_native_frame_keeps_its_size_and_channels() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let small = dir.path().join("small.png");
        image::RgbaImage::from_pixel(5, 3, image::Rgba([10, 20, 30, 40]))
            .save(&small)
            .expect("write png");
        let wide = dir.path().join("wide.png");
        image::GrayImage::new(MAX_IMAGE_DIMENSIONS + 1, 1)
            .save(&wide)
            .expect("write png");

        let frame = decode_native(small.to_str().expect("path to str"))
            .unwrap_or_else(|error| panic!("decode: {error}"))
            .to_rgba8();
        assert_eq!(frame.dimensions(), (5, 3));
        assert_eq!(frame.get_pixel(4, 2).0, [10, 20, 30, 40]);

        assert!(matches!(
            decode_native(wide.to_str().expect("path to str")),
            Err(DecodeError::TooLarge { width, height: 1 }) if width == MAX_IMAGE_DIMENSIONS + 1
        ));
    }
}
