use crate::atomic_write::Durability;
use crate::commands::cancel::StopToken;
use crate::commands::file_ops::ReservedPath;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::FileRevision;
use crate::frame_geometry::{header_dimensions, oriented_dimensions};
use crate::models::ImageData;
use crate::utils::{
    MAX_IMAGE_DIMENSIONS, container_ext, dimensions_too_large, exceeds_max_dimensions, ext_of,
    is_raw_format, output_format, sniffed_reader,
};
use image::ImageReader;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

/// A decoded frame, speeding up repeated pixel color queries.
struct DecodedFrame {
    path: String,
    /// Number of the displayed frame or page: for a multi-page file the eyedropper must see the
    /// same page as the user.
    frame: u32,
    signature: String,
    image: Arc<DynamicImage>,
    /// [`sweep_idle_caches`] evicts by this.
    last_used: std::time::Instant,
}

/// Eyedropper frames, freshest last. They do not take a [`VIEWER_MEMORY`] share: holding one
/// would stall the next file.
struct SamplingFrames {
    entries: Vec<DecodedFrame>,
    budget_bytes: u64,
    /// Counts releases, so a decode that outlives its eyedropper session is not kept.
    session: u64,
}

static DECODED_FRAMES: std::sync::Mutex<SamplingFrames> =
    std::sync::Mutex::new(SamplingFrames::new(MAX_CACHED_BYTES));

/// Serializes eyedropper decodes: cursor requests outpace a large decode.
static SAMPLING_DECODE: LazyLock<std::sync::Mutex<()>> =
    LazyLock::new(|| std::sync::Mutex::new(()));

static RENDERED_CACHE_DIR: LazyLock<PathBuf> = LazyLock::new(|| {
    let dir = std::env::temp_dir().join("rinva-rendered");
    let _ = std::fs::create_dir_all(&dir);
    dir
});

/// Shared limit on background decodes (prefetch, thumbnails): half the cores, so the current
/// image (`load_image`) always gets free cores and disk.
pub(crate) static BACKGROUND_DECODE_SLOTS: LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
    LazyLock::new(|| {
        std::sync::Arc::new(tokio::sync::Semaphore::new(crate::utils::half_of_cores()))
    });

static CACHE_CLEANUP_LAST: LazyLock<std::sync::Mutex<std::time::Instant>> =
    LazyLock::new(|| std::sync::Mutex::new(std::time::Instant::now()));

static CACHE_CLEANUP_RUNNING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

const CACHE_MAX_SIZE_BYTES: u64 = 512 * 1024 * 1024;
const CACHE_TTL_SECS: u64 = 3600;
const CACHE_CLEANUP_INTERVAL_SECS: u64 = 300;

fn maybe_cleanup_rendered_cache() {
    let now = std::time::Instant::now();
    {
        let mut last = CACHE_CLEANUP_LAST.lock().unwrap_or_else(|e| e.into_inner());
        if now.duration_since(*last).as_secs() < CACHE_CLEANUP_INTERVAL_SECS {
            return;
        }
        *last = now;
    }

    if CACHE_CLEANUP_RUNNING
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Relaxed,
        )
        .is_err()
    {
        return;
    }

    std::thread::spawn(|| {
        let _guard = CleanupGuard;
        let _ = cleanup_rendered_cache();
    });
}

/// Clears the "cleanup running" flag on every exit, including panic unwinding.
struct CleanupGuard;

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        CACHE_CLEANUP_RUNNING.store(false, std::sync::atomic::Ordering::Release);
    }
}

/// Frames and descriptors are removed as pairs, descriptor first. Age counts from last reuse.
/// Only published names count: temporary siblings of writes belong to `atomic_write`.
fn cleanup_rendered_cache() -> std::io::Result<()> {
    let dir = &*RENDERED_CACHE_DIR;
    crate::atomic_write::sweep_abandoned_temp_siblings(dir);
    let now = std::time::SystemTime::now();
    let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut descriptors: Vec<PathBuf> = Vec::new();
    let mut total_size: u64 = 0;

    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if !is_rendered_cache_name(&path) {
            continue;
        }
        if path.extension().is_some_and(|ext| ext == DESCRIPTOR_EXT) {
            descriptors.push(path);
            continue;
        }
        if let Ok(meta) = entry.metadata()
            && meta.is_file()
        {
            let modified = meta.modified().unwrap_or(now);
            let size = meta.len();
            total_size += size;
            entries.push((path, size, modified));
        }
    }

    let remove = |path: &Path| {
        let _ = std::fs::remove_file(path.with_extension(DESCRIPTOR_EXT));
        std::fs::remove_file(path).is_ok()
    };

    entries.sort_by_key(|(_, _, modified)| *modified);
    let mut kept = std::collections::HashSet::with_capacity(entries.len());
    for (path, size, modified) in entries {
        let expired = now
            .duration_since(modified)
            .is_ok_and(|age| age.as_secs() > CACHE_TTL_SECS);
        let over_limit = total_size > CACHE_MAX_SIZE_BYTES;
        if (expired || over_limit) && remove(&path) {
            total_size -= size;
        } else {
            kept.insert(path.with_extension(""));
        }
    }

    for descriptor in descriptors {
        if !kept.contains(&descriptor.with_extension("")) {
            let _ = std::fs::remove_file(descriptor);
        }
    }

    Ok(())
}

pub(crate) fn asset_marker(path: &Path) -> String {
    format!("asset:{}", path.to_string_lossy())
}

fn rendered_cache_path(cache_key: u64, ext: &str) -> PathBuf {
    RENDERED_CACHE_DIR.join(format!("{:016x}.{}", cache_key, ext))
}

/// Whether the name is one [`rendered_cache_path`] gives.
fn is_rendered_cache_name(path: &Path) -> bool {
    let stem = path.file_stem().and_then(|stem| stem.to_str());
    stem.is_some_and(|stem| stem.len() == 16 && stem.bytes().all(|b| b.is_ascii_hexdigit()))
        && path.extension().is_some()
}

/// Puts ready bytes into the render cache and returns a link for the WebView. The only write
/// path into this cache from outside the module: atomic, with cleanup by limit.
pub(crate) fn save_bytes_to_cache(
    bytes: &[u8],
    cache_key: u64,
    ext: &str,
) -> CommandResult<String> {
    let path = rendered_cache_path(cache_key, ext);
    crate::atomic_write::write_file_atomic(&path, Durability::Buffered, |writer| {
        writer
            .write_all(bytes)
            .map_err(|e| CommandError::from(e).context("Failed to write rendered cache"))
    })?;
    maybe_cleanup_rendered_cache();
    Ok(asset_marker(&path))
}

/// PNG for alpha and 16-bit frames, JPEG otherwise: a 24 MP PNG takes seconds to encode.
/// `icc` is embedded as is; the WebView converts colors.
fn write_frame_file(
    img: &DynamicImage,
    icc: Option<Vec<u8>>,
    cache_key: u64,
) -> CommandResult<PathBuf> {
    use image::ColorType;

    // Neither encoder below accepts floating-point channels.
    let reduced;
    let img = if matches!(img.color(), ColorType::Rgb32F | ColorType::Rgba32F) {
        reduced = DynamicImage::ImageRgba16(img.to_rgba16());
        &reduced
    } else {
        img
    };

    let lossless = img.color().has_alpha()
        || matches!(
            img.color(),
            ColorType::L16 | ColorType::La16 | ColorType::Rgb16 | ColorType::Rgba16
        );

    let path = rendered_cache_path(cache_key, if lossless { "png" } else { "jpg" });
    crate::atomic_write::write_file_atomic(&path, Durability::Buffered, |writer| {
        if lossless {
            let mut encoder = crate::pixel_source::transient_png_encoder(writer);
            embed_icc(&mut encoder, icc);
            img.write_with_encoder(encoder)
        } else {
            let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(writer, 95);
            embed_icc(&mut encoder, icc);
            img.write_with_encoder(encoder)
        }
        .map_err(|e| CommandError::from(e).context("Failed to encode image"))
    })?;
    Ok(path)
}

const DESCRIPTOR_EXT: &str = "ready";

/// Written next to a render cache frame once the frame is complete.
#[derive(serde::Serialize, serde::Deserialize)]
struct RenderDescriptor {
    identity: String,
    /// `png` or `jpg`, chosen by the frame itself.
    extension: String,
    length: u64,
    width: u32,
    height: u32,
    format: String,
    #[serde(default)]
    downscaled: bool,
}

/// Source with version signature, frame, rotation and profile policy. Its hash names the file and
/// the text is stored in the descriptor to catch collisions. Unversioned sources are never ready.
struct RenderIdentity {
    text: String,
    versioned: bool,
}

/// A decoded frame before publication. The memory budget share is held until the frame is
/// encoded into the cache.
struct Rendered {
    image: DynamicImage,
    icc: Option<Vec<u8>>,
    memory: Option<tokio::sync::OwnedSemaphorePermit>,
    downscaled: bool,
}

/// Renders of one key run in turn, so prefetch and display do not decode a file twice.
static RENDERS_IN_FLIGHT: LazyLock<
    parking_lot::Mutex<std::collections::HashMap<u64, Arc<parking_lot::Mutex<()>>>>,
> = LazyLock::new(Default::default);

/// Part of every [`RenderIdentity`]: raising it retires renders of pixels the code now produces
/// differently, such as a changed orientation rule.
const RENDER_GENERATION: u32 = 5;

impl RenderIdentity {
    fn new(kind: &str, path: &str, details: std::fmt::Arguments<'_>) -> Self {
        let signature = file_signature(path);
        Self {
            versioned: !signature.is_empty(),
            text: format!("{kind}@{RENDER_GENERATION}:{path}:{signature}:{details}"),
        }
    }

    fn frame(path: &str, frame: u32, policy: ProfilePolicy) -> Self {
        Self::new("frame", path, format_args!("{frame}:{policy:?}"))
    }

    /// The first frame of an animation held still, apart from [`RenderIdentity::frame`] of the
    /// file, which the WebView plays.
    fn held_first_frame(path: &str, policy: ProfilePolicy) -> Self {
        Self::new("still", path, format_args!("{policy:?}"))
    }

    fn transform(path: &str, transform: &ViewTransform, frame: u32, policy: ProfilePolicy) -> Self {
        let ViewTransform {
            rotation,
            flip_horizontal,
            flip_vertical,
            invert,
            straighten_degrees: _,
        } = transform;
        Self::new(
            "transform",
            path,
            format_args!(
                "{frame}:{rotation}:{flip_horizontal}:{flip_vertical}:{invert}:{policy:?}"
            ),
        )
    }

    fn key(&self) -> u64 {
        hash_key(&self.text)
    }

    /// The ready frame, if the descriptor describes exactly this source and the frame file is
    /// present with the same length.
    fn ready(&self) -> Option<ImageData> {
        if !self.versioned {
            return None;
        }
        let key = self.key();
        let bytes = std::fs::read(rendered_cache_path(key, DESCRIPTOR_EXT)).ok()?;
        let descriptor: RenderDescriptor = serde_json::from_slice(&bytes).ok()?;
        if descriptor.identity != self.text
            || !matches!(descriptor.extension.as_str(), "png" | "jpg")
        {
            return None;
        }
        let path = rendered_cache_path(key, &descriptor.extension);
        if std::fs::metadata(&path).ok()?.len() != descriptor.length {
            return None;
        }
        if let Err(error) = std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|file| file.set_modified(std::time::SystemTime::now()))
        {
            tracing::debug!("reuse time for {} not recorded: {error}", path.display());
        }
        Some(ImageData {
            data: asset_marker(&path),
            width: descriptor.width,
            height: descriptor.height,
            format: descriptor.format,
            vector: false,
            revision: None,
            downscaled: descriptor.downscaled,
        })
    }

    /// The ready frame or a new render from `render`, at most one per key at a time. A
    /// ticket with [`DecodeTicket::rebuild`] always renders.
    fn ready_or_render(
        &self,
        ticket: &DecodeTicket,
        format: String,
        render: impl FnOnce() -> CommandResult<Rendered>,
    ) -> CommandResult<ImageData> {
        let key = self.key();
        let turn = Arc::clone(RENDERS_IN_FLIGHT.lock().entry(key).or_default());
        let result = {
            let _turn = turn.lock();
            match ticket.reusable(self) {
                Some(ready) => Ok(ready),
                None => render().and_then(|rendered| {
                    let Rendered {
                        image,
                        icc,
                        memory,
                        downscaled,
                    } = rendered;
                    let published = self.publish(&image, icc, format, downscaled);
                    drop(memory);
                    published
                }),
            }
        };
        let mut in_flight = RENDERS_IN_FLIGHT.lock();
        if Arc::strong_count(&turn) == 2 {
            in_flight.remove(&key);
        }
        result
    }

    /// The descriptor is written after the frame: a found descriptor means the frame is already
    /// fully published.
    fn publish(
        &self,
        img: &DynamicImage,
        icc: Option<Vec<u8>>,
        format: String,
        downscaled: bool,
    ) -> CommandResult<ImageData> {
        let path = write_frame_file(img, icc, self.key())?;
        Ok(self.describe(&path, img.width(), img.height(), format, downscaled))
    }

    /// Records the descriptor of a frame file already written at `path`, which publishes it.
    fn describe(
        &self,
        path: &Path,
        width: u32,
        height: u32,
        format: String,
        downscaled: bool,
    ) -> ImageData {
        let key = self.key();
        let data = ImageData {
            data: asset_marker(path),
            width,
            height,
            format,
            vector: false,
            revision: None,
            downscaled,
        };
        let descriptor = std::fs::metadata(path).map(|metadata| RenderDescriptor {
            identity: self.text.clone(),
            extension: path
                .extension()
                .map(|ext| ext.to_string_lossy().into_owned())
                .unwrap_or_default(),
            length: metadata.len(),
            width: data.width,
            height: data.height,
            format: data.format.clone(),
            downscaled,
        });
        let written = descriptor
            .map_err(CommandError::from)
            .and_then(|descriptor| {
                crate::atomic_write::write_file_atomic(
                    rendered_cache_path(key, DESCRIPTOR_EXT),
                    Durability::Buffered,
                    |writer| {
                        serde_json::to_writer(writer, &descriptor)
                            .map_err(|e| CommandError::from(e.to_string()))
                    },
                )
            });
        if let Err(error) = written {
            tracing::warn!(
                "render descriptor for {} not recorded: {error}",
                path.display()
            );
        }
        maybe_cleanup_rendered_cache();
        data
    }
}

/// Embeds the profile into the encoder, or logs when the format rejects it. A rejection does not
/// stop the image from being shown: without a profile it is read as sRGB.
fn embed_icc<E: image::ImageEncoder>(encoder: &mut E, icc: Option<Vec<u8>>) {
    if let Some(profile) = icc
        && let Err(error) = encoder.set_icc_profile(profile)
    {
        tracing::warn!("failed to embed the ICC profile into the intermediate frame: {error}");
    }
}

/// Read in a header pass without decoder limits, since [`oversized_frame`] needs it too. RAW
/// returns `None`: `image` would report the first TIFF directory's profile.
fn source_icc_profile(path: &str, ext: &str) -> Option<Vec<u8>> {
    if ext == "jxl" {
        let file = std::fs::File::open(path).ok()?;
        let mut decoder = jxl_oxide::integration::JxlDecoder::new(file).ok()?;
        return decoder.icc_profile().ok().flatten();
    }

    if is_raw_format(ext) {
        return None;
    }

    #[cfg(target_os = "windows")]
    if matches!(ext, "heic" | "heif" | "avif") {
        return crate::windows_wic::color_profile(path);
    }

    let reader = ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let read_profile = |decoder: &mut dyn ImageDecoder| decoder.icc_profile().ok().flatten();
    crate::utils::decoder_with_tags(reader, image::Limits::default(), read_profile)
        .ok()?
        .1
}

pub(crate) fn embedded_profile(path: &str) -> Option<Vec<u8>> {
    source_icc_profile(path, &container_ext(path))
}

/// Whether to apply the embedded profile to the displayed frame. `Ignore` means the "Apply
/// embedded profile" toggle is off: the frame is shown as if its values were already sRGB.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProfilePolicy {
    Apply,
    Ignore,
}

impl ProfilePolicy {
    fn from_flag(apply_profile: Option<bool>) -> Self {
        if apply_profile.unwrap_or(true) {
            Self::Apply
        } else {
            Self::Ignore
        }
    }

    /// A TIFF page has its own profile.
    fn profile(self, path: &str, ext: &str, frame: u32) -> Option<Vec<u8>> {
        match self {
            Self::Apply if frame > 0 && matches!(ext, "tif" | "tiff") => {
                crate::frame_rewrite::tiff_page_metadata(path, frame)
                    .ok()?
                    .icc
            }
            Self::Apply => source_icc_profile(path, ext),
            Self::Ignore => None,
        }
    }
}

/// The embedded profile of the displayed frame, for file details.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorProfileInfo {
    /// Name from the `desc` tag; `None` for a profile without one.
    pub description: Option<String>,
    /// Whether the frame can be shown without the profile. The WebView shows WebP and AVIF
    /// itself, and the profile cannot be removed from them without re-encoding.
    pub switchable: bool,
}

/// The frame's profile, if present and applied when displaying.
#[tauri::command]
pub async fn get_color_profile(path: String) -> CommandResult<Option<ColorProfileInfo>> {
    crate::archive::ensure_ready(&path).await?;
    crate::blocking::spawn(move || {
        let ext = container_ext(&path);
        if ext == "svg" {
            return None;
        }
        let profile = source_icc_profile(&path, &ext)?;
        let codec = || {
            sniffed_reader(&path)
                .ok()
                .and_then(|(reader, _)| reader.format())
        };
        Some(ColorProfileInfo {
            description: crate::icc::description(&profile),
            switchable: (!is_browser_native(&ext) && ext != "avif")
                || profile_stripper(codec()).is_some(),
        })
    })
    .await
    .context("Task join error")
}

/// Finds the byte ranges of the embedded profile, which can be dropped without re-encoding.
type ProfileRanges = fn(&mut std::io::BufReader<std::fs::File>) -> Vec<std::ops::Range<u64>>;

/// The profile lookup for files of `codec` and the extension of the copy without it. `None` for
/// codecs without such a removal.
fn profile_stripper(codec: Option<ImageFormat>) -> Option<(ProfileRanges, &'static str)> {
    match codec? {
        ImageFormat::Jpeg => Some((crate::icc::jpeg_profile_ranges, "jpg")),
        ImageFormat::Png => Some((crate::icc::png_profile_ranges, "png")),
        _ => None,
    }
}

/// The shown file with its profile stripped, reused while the file version holds. `None` if
/// there is nothing to strip.
fn browser_native_without_profile(
    path: &str,
    codec: Option<ImageFormat>,
    (width, height): (u32, u32),
    format: &str,
) -> CommandResult<Option<ImageData>> {
    let Some((find, ext)) = profile_stripper(codec) else {
        return Ok(None);
    };
    let identity = RenderIdentity::new("without-profile", path, format_args!(""));
    if let Some(ready) = identity.ready() {
        return Ok(Some(ready));
    }
    let mut source =
        std::io::BufReader::new(std::fs::File::open(path).context("Failed to read image")?);
    let ranges = find(&mut source);
    if ranges.is_empty() {
        return Ok(None);
    }
    let copy = rendered_cache_path(identity.key(), ext);
    crate::atomic_write::write_file_atomic(&copy, Durability::Buffered, |writer| {
        crate::icc::copy_without(&mut source, &ranges, writer)
            .map(drop)
            .map_err(|e| CommandError::from(e).context("Failed to copy image without profile"))
    })?;
    Ok(Some(identity.describe(
        &copy,
        width,
        height,
        format.to_string(),
        false,
    )))
}

fn hash_key(input: &str) -> u64 {
    xxhash_rust::xxh3::xxh3_64(input.as_bytes())
}

/// File version and content epoch, which tells apart edits in place that keep size and time. An
/// empty string means the file was unreadable.
fn file_signature(path: &str) -> String {
    FileRevision::of(Path::new(path)).map_or_else(
        |_| String::new(),
        |revision| {
            let epoch = crate::content_epochs::current(Path::new(path));
            format!("{}:{epoch}", String::from(revision))
        },
    )
}

fn sample_pixel(img: &DynamicImage, x: u32, y: u32) -> CommandResult<[u8; 4]> {
    use image::GenericImageView;
    if x >= img.width() || y >= img.height() {
        return Err(CommandError::new(
            ErrorCode::RegionOutOfBounds,
            "Coordinates out of bounds",
        ));
    }
    let p = img.get_pixel(x, y);
    Ok([p[0], p[1], p[2], p[3]])
}

/// Eyedropper frame budget. The last frame stays even above it, up to
/// [`crate::utils::MAX_DECODE_ALLOC`], until [`release_pixel_sampling`].
const MAX_CACHED_BYTES: u64 = 256 * 1024 * 1024;

/// Bytes a frame actually occupies: a 16-bit or floating-point frame of the same area weighs two
/// to four times an RGBA8 one.
fn frame_bytes(img: &DynamicImage) -> u64 {
    img.as_bytes().len() as u64
}

impl SamplingFrames {
    const fn new(budget_bytes: u64) -> Self {
        Self {
            entries: Vec::new(),
            budget_bytes,
            session: 0,
        }
    }

    /// Matches by signature too, since an overwrite keeps the path.
    fn get(&mut self, path: &str, frame: u32, signature: &str) -> Option<Arc<DynamicImage>> {
        let at = self.entries.iter().position(|entry| {
            entry.path == path && entry.frame == frame && entry.signature == signature
        })?;
        let mut entry = self.entries.remove(at);
        entry.last_used = std::time::Instant::now();
        let image = Arc::clone(&entry.image);
        self.entries.push(entry);
        Some(image)
    }

    /// [`Self::store`] unless the frames were released since `session` was read.
    fn store_in_session(
        &mut self,
        session: u64,
        path: &str,
        frame: u32,
        signature: String,
        image: Arc<DynamicImage>,
    ) {
        if session == self.session {
            self.store(path, frame, signature, image);
        }
    }

    fn store(&mut self, path: &str, frame: u32, signature: String, image: Arc<DynamicImage>) {
        if frame_bytes(&image) > crate::utils::MAX_DECODE_ALLOC {
            return;
        }

        self.entries
            .retain(|entry| entry.path != path || entry.frame != frame);
        self.entries.push(DecodedFrame {
            path: path.to_string(),
            frame,
            signature,
            image,
            last_used: std::time::Instant::now(),
        });

        let mut total: u64 = self
            .entries
            .iter()
            .map(|entry| frame_bytes(&entry.image))
            .sum();
        while total > self.budget_bytes && self.entries.len() > 1 {
            let evicted = self.entries.remove(0);
            total -= frame_bytes(&evicted.image);
        }
    }

    fn sweep(&mut self, now: std::time::Instant) {
        self.entries
            .retain(|entry| now.duration_since(entry.last_used) < FRAME_CACHE_TTL);
    }

    fn release(&mut self) {
        self.entries.clear();
        self.session += 1;
    }
}

fn sampling_frames() -> std::sync::MutexGuard<'static, SamplingFrames> {
    DECODED_FRAMES.lock().unwrap_or_else(|e| e.into_inner())
}

/// Idle time before an eyedropper frame is dropped.
const FRAME_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(300);

/// Periodic cleanup of eyedropper frames and the `%TEMP%\rinva-rendered` copies.
pub fn sweep_idle_caches() {
    sampling_frames().sweep(std::time::Instant::now());
    let _ = cleanup_rendered_cache();
}

/// The eyedropper is closed: its frames are no longer needed, and the last may weigh up to
/// [`crate::utils::MAX_DECODE_ALLOC`].
#[tauri::command]
pub async fn release_pixel_sampling() {
    sampling_frames().release();
}

/// Cached or decoded, one decode at a time. A cancelled request never starts a decode.
fn sampling_frame(
    path: &str,
    frame: u32,
    ticket: &DecodeTicket,
) -> CommandResult<Arc<DynamicImage>> {
    let session = sampling_frames().session;
    let signature = file_signature(path);
    if let Some(image) = sampling_frames().get(path, frame, &signature) {
        return Ok(image);
    }

    let _guard = SAMPLING_DECODE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(image) = sampling_frames().get(path, frame, &signature) {
        return Ok(image);
    }

    let memory = ticket.admit(path, frame)?;
    let image = Arc::new(viewer_frame(path, frame, ticket.stop_token().as_ref())?);
    drop(memory);
    let mut frames = sampling_frames();
    if ticket.interrupted().is_ok() {
        frames.store_in_session(session, path, frame, signature, Arc::clone(&image));
    }
    Ok(image)
}

/// The frame turned upright.
fn editable_frame(path: &str, frame: u32, stop: Option<&StopToken>) -> CommandResult<DynamicImage> {
    if frame > 0 {
        return page_frame(path, frame, stop);
    }
    decode_oriented(path)
}

/// Frames of one file are requested in sequence and share a sequential decode session.
fn page_frame(path: &str, frame: u32, stop: Option<&StopToken>) -> CommandResult<DynamicImage> {
    crate::frames::sequential_frame(path, &file_signature(path), frame, stop)
}

pub(crate) fn decode_oriented(path: &str) -> CommandResult<DynamicImage> {
    crate::pixel_source::read_pixels(path)
}

/// An SVG tree and the dimensions the viewer shows it at: the logical size reduced to
/// [`MAX_IMAGE_DIMENSIONS`].
struct ViewerSvg {
    tree: resvg::usvg::Tree,
    width: u32,
    height: u32,
    scale: f32,
}

impl ViewerSvg {
    fn read(path: &str) -> CommandResult<Self> {
        let tree = crate::utils::read_svg_tree(path)?;
        let size = tree.size();
        let (width, height) = (size.width() as u32, size.height() as u32);
        let max = MAX_IMAGE_DIMENSIONS;
        let scale = if width > max || height > max {
            (max as f32 / width.max(1) as f32).min(max as f32 / height.max(1) as f32)
        } else {
            1.0
        };
        Ok(Self {
            width: ((width as f32 * scale) as u32).clamp(1, max),
            height: ((height as f32 * scale) as u32).clamp(1, max),
            scale,
            tree,
        })
    }

    fn render(&self) -> CommandResult<resvg::tiny_skia::Pixmap> {
        crate::utils::render_svg(
            &self.tree,
            self.width,
            self.height,
            resvg::tiny_skia::Transform::from_scale(self.scale, self.scale),
        )
    }
}

/// Preheating of an image opened via file association: decoding starts with the process, in
/// parallel with WebView2 initialization.
#[derive(Default)]
pub struct PreheatState(parking_lot::Mutex<Option<(String, PreheatHandle)>>);

/// `revision` is that of the file the preheat read, `None` if it could not be opened.
struct Preheated {
    revision: Option<FileRevision>,
    result: CommandResult<ImageData>,
}

impl Preheated {
    fn load(path: &str) -> Self {
        Self {
            revision: FileRevision::of(Path::new(path)).ok(),
            result: load_image_sync(path),
        }
    }
}

impl PreheatState {
    pub fn start(&self, path: String) {
        let task_path = path.clone();
        let handle = tauri::async_runtime::spawn_blocking(move || Preheated::load(&task_path));
        self.0.lock().replace((path, handle));
    }
}

/// The preheat's result if the file is still the one it read.
async fn preheated_result(path: &str, handle: PreheatHandle) -> Option<CommandResult<ImageData>> {
    let Preheated { revision, result } = handle.await.ok()?;
    let path = path.to_string();
    let current = crate::blocking::spawn(move || FileRevision::of(Path::new(&path)).ok())
        .await
        .ok()??;
    (revision == Some(current)).then_some(result)
}

/// `rebuild` renders the frame anew, for a render cache file the WebView failed to show.
#[tauri::command]
pub async fn load_image(
    path: String,
    request_id: Option<u64>,
    rebuild: Option<bool>,
    preheat: tauri::State<'_, PreheatState>,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
) -> CommandResult<ImageData> {
    let guard = request_id.map(|id| cancel.begin(id));
    let stop = guard
        .as_ref()
        .map(crate::commands::cancel::CancelGuard::signal);
    let rebuild = rebuild.unwrap_or(false);
    let ticket = DecodeTicket {
        rebuild,
        ..DecodeTicket::viewer(stop)
    };
    let preheated = take_preheated(&preheat, &path).filter(|_| !rebuild);
    load_shown_image(path, preheated, ticket, LOAD_IMAGE_TIMEOUT).await
}

/// Covers the whole load: archive unpack, a preheat started at launch and the decode.
const LOAD_IMAGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

type PreheatHandle = tauri::async_runtime::JoinHandle<Preheated>;

/// [`load_image`] after its registration: the ticket's cancellation and `timeout` bound every
/// step, and the timeout cancels the blocking work still running.
async fn load_shown_image(
    path: String,
    preheated: Option<PreheatHandle>,
    mut ticket: DecodeTicket,
    timeout: std::time::Duration,
) -> CommandResult<ImageData> {
    let stop = ticket.stop.get_or_insert_default().clone();
    let shown = async {
        crate::archive::ensure_ready_cancellable(&path, Some(&stop)).await?;
        if let Some(handle) = preheated
            && let Some(result) = preheated_result(&path, handle).await
        {
            return result;
        }
        let path = path.clone();
        crate::blocking::spawn(move || load_image_with(&path, 0, ProfilePolicy::Apply, &ticket))
            .await
            .context("Task join error")?
    };
    let until_cancelled = async {
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(crate::commands::cancel::cancelled_error()),
            result = shown => result,
        }
    };
    match tokio::time::timeout(timeout, until_cancelled).await {
        Ok(result) => result,
        Err(_) => {
            stop.cancel();
            Err(CommandError::new(
                ErrorCode::ImageLoadTimeout,
                "Image loading timed out",
            ))
        }
    }
}

/// The preheat of `path`, if one runs. A preheat of another file was never requested and is
/// aborted so its frame is not held.
fn take_preheated(preheat: &PreheatState, path: &str) -> Option<PreheatHandle> {
    let (preheated, handle) = preheat.0.lock().take()?;
    if preheated == path {
        return Some(handle);
    }
    handle.abort();
    None
}

/// A page or animation frame. With `still`, the first frame of an animation is rendered too,
/// where otherwise the WebView would play the file. `request_id` is as in [`load_image`].
#[tauri::command]
pub async fn load_image_frame(
    path: String,
    frame_index: u32,
    apply_profile: Option<bool>,
    still: Option<bool>,
    request_id: Option<u64>,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
) -> CommandResult<ImageData> {
    let guard = request_id.map(|id| cancel.begin(id));
    load_image_frame_cancellable(
        path,
        frame_index,
        apply_profile,
        still,
        guard
            .as_ref()
            .map(crate::commands::cancel::CancelGuard::signal),
    )
    .await
}

/// [`load_image_frame`] with cancellation by `stop`; `None` means not cancellable.
pub async fn load_image_frame_cancellable(
    path: String,
    frame_index: u32,
    apply_profile: Option<bool>,
    still: Option<bool>,
    stop: Option<crate::commands::cancel::CancelSignal>,
) -> CommandResult<ImageData> {
    crate::archive::ensure_ready_cancellable(&path, stop.as_ref()).await?;
    let policy = ProfilePolicy::from_flag(apply_profile);
    let ticket = DecodeTicket::viewer(stop);
    crate::blocking::spawn(move || {
        let route = match still {
            Some(true) => Some(FrameRoute::still(&path, frame_index)?),
            _ => None,
        };
        load_image_routed(&path, frame_index, policy, &ticket, route)
    })
    .await
    .context("Task join error")?
}

/// Extensions the WebView renders itself, applying EXIF orientation. Shared with [`viewer_frame`]
/// to keep eyedropper coordinates on screen.
const BROWSER_NATIVE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "bmp", "ico"];

fn is_browser_native(ext: &str) -> bool {
    BROWSER_NATIVE_EXTENSIONS.contains(&ext)
}

/// Load of the startup preheat, which takes no memory share.
fn load_image_sync(path: &str) -> CommandResult<ImageData> {
    load_image_with(path, 0, ProfilePolicy::Apply, &DecodeTicket::prepaid())
}

/// How a frame reaches the screen, shared by display ([`load_image_with`]) and pixel operations
/// ([`viewer_frame`]) so the eyedropper and pHash see what the user sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FrameRoute {
    /// An animation frame or document page other than the first, or the first animation frame
    /// held still ([`FrameRoute::still`]).
    Page(u32),
    Svg,
    Jxl,
    /// The embedded preview, not a sensor development.
    Raw,
    /// Decoded by the system codec: HEIC, HEIF and the first image of an AVIF collection.
    #[cfg(target_os = "windows")]
    Heif,
    /// Shown by the WebView, with dimensions and pixels from the system codec: the `image` crate
    /// is built without AVIF and cannot open even the header.
    #[cfg(target_os = "windows")]
    Avif,
    /// The WebView shows the file itself and applies EXIF orientation itself, so the dimensions
    /// are already rotated, like a browser's `naturalWidth`/`naturalHeight`.
    Browser {
        width: u32,
        height: u32,
        /// The codec by signature, which may disagree with the extension.
        codec: Option<ImageFormat>,
    },
    /// A side above [`MAX_IMAGE_DIMENSIONS`]: the frame is shown downscaled.
    Oversized {
        width: u32,
        height: u32,
    },
    /// A re-encoded copy, turned upright, as it carries no EXIF. Dimensions come from the header if
    /// it was readable, before the turn.
    Recoded {
        dimensions: Option<(u32, u32)>,
    },
}

impl FrameRoute {
    /// `ext` is the file's [`container_ext`].
    fn select(path: &str, ext: &str, frame: u32) -> CommandResult<Self> {
        if frame > 0 {
            return Ok(Self::Page(frame));
        }
        match ext {
            "svg" => return Ok(Self::Svg),
            "jxl" => return Ok(Self::Jxl),
            _ if is_raw_format(ext) => return Ok(Self::Raw),
            #[cfg(target_os = "windows")]
            "heic" | "heif" => return Ok(Self::Heif),
            // The WebView shows the primary item, which need not be the codec's frame 0.
            #[cfg(target_os = "windows")]
            "avif" if crate::frames::frame_info(path)?.kind == crate::frames::FrameKind::Frames => {
                return Ok(Self::Heif);
            }
            #[cfg(target_os = "windows")]
            "avif" => return Ok(Self::Avif),
            _ if is_browser_native(ext) => return Self::browser(path),
            _ => {}
        }
        Ok(match header_dimensions(path) {
            Some((width, height)) if exceeds_max_dimensions(width, height) => {
                Self::Oversized { width, height }
            }
            dimensions => Self::Recoded { dimensions },
        })
    }

    /// The route of `frame` held motionless: an animation the WebView would play from the file is
    /// rendered as a page.
    fn still(path: &str, frame: u32) -> CommandResult<Self> {
        Ok(match Self::select(path, &container_ext(path), frame)? {
            Self::Browser { .. }
                if crate::frames::frame_info(path)?.kind == crate::frames::FrameKind::Animation =>
            {
                Self::Page(frame)
            }
            route => route,
        })
    }

    /// Prefetch weight ([`frame_footprint_mib`]). Browser frames cost 1, as Rust does not decode
    /// them; SVG is weighed by file size.
    fn footprint_mib(self, path: &str) -> u32 {
        let dimensions = match self {
            Self::Browser { .. } => return 1,
            Self::Svg => None,
            Self::Oversized { width, height } => Some((width, height)),
            Self::Recoded { dimensions } => dimensions.or_else(|| decoded_dimensions(path, 0)),
            Self::Page(index) => decoded_dimensions(path, index),
            Self::Jxl | Self::Raw => decoded_dimensions(path, 0),
            #[cfg(target_os = "windows")]
            Self::Heif | Self::Avif => decoded_dimensions(path, 0),
        };
        frame_footprint_mib(path, dimensions)
    }

    /// Sniffs the signature, so a JPEG named `.png` still opens.
    fn browser(path: &str) -> CommandResult<Self> {
        let (reader, _) = sniffed_reader(path).context("Failed to open file")?;
        let codec = reader.format();
        let mut decoder = reader.into_decoder().context("Failed to read image")?;
        let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
        let (width, height) = decoder.dimensions();
        if exceeds_max_dimensions(width, height) {
            return Ok(Self::Oversized { width, height });
        }
        let (width, height) = oriented_dimensions(orientation, width, height);
        Ok(Self::Browser {
            width,
            height,
            codec,
        })
    }

    /// Frame pixels as displayed. `stop` interrupts the pass to a later animation frame.
    fn decode(
        self,
        path: &str,
        ext: &str,
        stop: Option<&StopToken>,
    ) -> CommandResult<DynamicImage> {
        match self {
            Self::Page(index) => page_frame(path, index, stop),
            Self::Svg => svg_frame(path),
            Self::Jxl => jxl_frame(path),
            Self::Raw => crate::pixel_source::raw_frame(path),
            #[cfg(target_os = "windows")]
            Self::Heif | Self::Avif => wic_frame(path, ext),
            Self::Browser { .. } | Self::Recoded { .. } => decode_oriented(path),
            Self::Oversized { width, height } => oversized_frame(path, width, height),
        }
    }
}

/// Whether the WebView can get the file itself. For the rest, a ready render is looked up before
/// the header is read, as an extra head seek on an HDD.
fn may_show_source(ext: &str) -> bool {
    ext == "svg" || is_browser_native(ext) || (cfg!(target_os = "windows") && ext == "avif")
}

fn load_image_with(
    path: &str,
    frame: u32,
    policy: ProfilePolicy,
    ticket: &DecodeTicket,
) -> CommandResult<ImageData> {
    load_image_routed(path, frame, policy, ticket, None)
}

/// `route` is the route of `frame` already chosen by the caller; `None` chooses it here.
fn load_image_routed(
    path: &str,
    frame: u32,
    policy: ProfilePolicy,
    ticket: &DecodeTicket,
    route: Option<FrameRoute>,
) -> CommandResult<ImageData> {
    versioned(path, || routed_image(path, frame, policy, ticket, route))
}

/// The version is taken before the pixels, so a file replaced in between counts as changed.
fn versioned(
    path: &str,
    load: impl FnOnce() -> CommandResult<ImageData>,
) -> CommandResult<ImageData> {
    let revision = FileRevision::of(Path::new(path)).ok();
    Ok(ImageData {
        revision,
        ..load()?
    })
}

fn routed_image(
    path: &str,
    frame: u32,
    policy: ProfilePolicy,
    ticket: &DecodeTicket,
    route: Option<FrameRoute>,
) -> CommandResult<ImageData> {
    ticket.interrupted()?;
    let named = ext_of(path);
    let identity = || {
        if route == Some(FrameRoute::Page(0)) {
            RenderIdentity::held_first_frame(path, policy)
        } else {
            RenderIdentity::frame(path, frame, policy)
        }
    };
    let early = (frame > 0 || !may_show_source(&named)).then(identity);
    if let Some(ready) = early
        .as_ref()
        .and_then(|identity| ticket.reusable(identity))
    {
        return Ok(ready);
    }
    let ext = container_ext(path);
    let route = match route {
        Some(route) => route,
        None => FrameRoute::select(path, &ext, frame)?,
    };
    let format = match route {
        FrameRoute::Svg => return load_svg_sync(path, ticket),
        #[cfg(target_os = "windows")]
        FrameRoute::Avif => return load_avif_sync(path),
        FrameRoute::Browser {
            width,
            height,
            codec,
        } => {
            let stripped = match policy {
                ProfilePolicy::Apply => None,
                ProfilePolicy::Ignore => {
                    browser_native_without_profile(path, codec, (width, height), &named)?
                }
            };
            return Ok(stripped.unwrap_or_else(|| ImageData {
                data: format!("asset:{path}"),
                width,
                height,
                format: named,
                vector: false,
                revision: None,
                downscaled: false,
            }));
        }
        FrameRoute::Raw => "raw".to_string(),
        #[cfg(target_os = "windows")]
        FrameRoute::Heif => "heif".to_string(),
        FrameRoute::Page(_)
        | FrameRoute::Jxl
        | FrameRoute::Oversized { .. }
        | FrameRoute::Recoded { .. } => named,
    };

    early
        .unwrap_or_else(identity)
        .ready_or_render(ticket, format, || {
            let memory = ticket.admit(path, frame)?;
            let image = route.decode(path, &ext, ticket.stop_token().as_ref())?;
            ticket.interrupted()?;
            Ok(Rendered {
                image,
                icc: policy.profile(path, &ext, frame),
                memory,
                downscaled: matches!(route, FrameRoute::Oversized { .. }),
            })
        })
}

/// Needs [`crate::windows_wic::decode_scaled`]; codecs without `IWICBitmapSourceTransform` (PNG)
/// are refused.
fn oversized_frame(path: &str, raw_w: u32, raw_h: u32) -> CommandResult<DynamicImage> {
    #[cfg(windows)]
    match crate::windows_wic::decode_scaled_oriented(path, MAX_IMAGE_DIMENSIONS) {
        // Codecs scale in steps, and the closest step may still exceed the limit.
        Ok(img) => {
            return crate::commands::thumbnail::fast_resize(
                img,
                MAX_IMAGE_DIMENSIONS,
                MAX_IMAGE_DIMENSIONS,
                false,
            );
        }
        Err(e) => {
            tracing::warn!("downscaling decode of {path} ({raw_w}x{raw_h}) failed: {e}");
        }
    }

    Err(dimensions_too_large(raw_w, raw_h))
}

/// The frame in exactly the coordinate system in which the frontend got its dimensions from
/// [`load_image`] or [`load_image_frame`].
pub(crate) fn viewer_frame(
    path: &str,
    frame: u32,
    stop: Option<&StopToken>,
) -> CommandResult<DynamicImage> {
    let ext = container_ext(path);
    FrameRoute::select(path, &ext, frame)?.decode(path, &ext, stop)
}

/// The frame of a format the `image` crate cannot open, decoded as the viewer shows it, for
/// [`crate::pixel_source::read`]. `None` leaves the file to `image`.
pub(crate) fn foreign_codec_frame(path: &str, ext: &str) -> Option<CommandResult<DynamicImage>> {
    match ext {
        "svg" => Some(svg_frame(path)),
        #[cfg(target_os = "windows")]
        "heic" | "heif" | "avif" => Some(wic_frame(path, ext)),
        _ => None,
    }
}

/// The SVG raster at the dimensions [`load_svg_sync`] reported to the frontend.
fn svg_frame(path: &str) -> CommandResult<DynamicImage> {
    crate::utils::svg_pixmap_to_image(ViewerSvg::read(path)?.render()?)
}

pub(crate) fn jxl_frame(path: &str) -> CommandResult<DynamicImage> {
    jxl_keyframe(path, 0)
}

/// Animation frame `index`, composed on the canvas and turned by the image's orientation, as the
/// first frame is.
pub(crate) fn jxl_keyframe(path: &str, index: u32) -> CommandResult<DynamicImage> {
    let file = std::fs::File::open(path).context("Failed to open JXL file")?;
    DynamicImage::from_decoder(jxl_decoder(file, index)?).context("Failed to convert JXL to image")
}

/// [`jxl_frame`] of the stream and the decoder, which can still read the container's metadata.
pub(crate) fn jxl_frame_and_decoder<R: std::io::Read>(
    reader: R,
) -> CommandResult<(DynamicImage, jxl_oxide::integration::JxlDecoder<R>)> {
    let mut decoder = jxl_decoder(reader, 0)?;
    let image = DynamicImage::from_decoder(RenderedInPlace(&mut decoder))
        .context("Failed to convert JXL to image")?;
    Ok((image, decoder))
}

fn jxl_decoder<R: std::io::Read>(
    reader: R,
    index: u32,
) -> CommandResult<jxl_oxide::integration::JxlDecoder<R>> {
    let mut decoder =
        jxl_oxide::integration::JxlDecoder::new(reader).context("Failed to decode JXL")?;
    // Without limits an allocation failure on a huge frame aborts the whole process.
    decoder
        .set_limits(crate::utils::decode_limits())
        .context("JXL image is too large")?;
    if index > 0 {
        decoder
            .select_keyframe(index as usize)
            .context("Failed to read JXL frame")?;
    }
    Ok(decoder)
}

/// Renders through [`image::ImageDecoderRect`], which leaves the decoder to its owner.
struct RenderedInPlace<'a, R>(&'a mut jxl_oxide::integration::JxlDecoder<R>);

impl<R: std::io::Read> ImageDecoder for RenderedInPlace<'_, R> {
    fn dimensions(&self) -> (u32, u32) {
        self.0.dimensions()
    }

    fn color_type(&self) -> image::ColorType {
        self.0.color_type()
    }

    fn read_image(self, buf: &mut [u8]) -> image::ImageResult<()> {
        use image::ImageDecoderRect;

        let (width, height) = self.0.dimensions();
        let row_pitch = buf.len() / usize::try_from(height.max(1)).unwrap_or(usize::MAX);
        self.0.read_rect(0, 0, width, height, buf, row_pitch)
    }

    fn read_image_boxed(self: Box<Self>, buf: &mut [u8]) -> image::ImageResult<()> {
        (*self).read_image(buf)
    }
}

/// The WebView renders AVIF itself: the `image` crate is built without the `avif` feature. The
/// system codec supplies the dimensions for fitting, zoom and the eyedropper.
#[cfg(target_os = "windows")]
fn load_avif_sync(path: &str) -> CommandResult<ImageData> {
    let (width, height) = crate::windows_wic::frame_dimensions(path)?;

    if exceeds_max_dimensions(width, height) {
        return Err(dimensions_too_large(width, height));
    }

    Ok(ImageData {
        data: format!("asset:{}", path),
        width,
        height,
        format: "avif".to_string(),
        vector: false,
        revision: None,
        downscaled: false,
    })
}

fn load_svg_sync(path: &str, ticket: &DecodeTicket) -> CommandResult<ImageData> {
    let file_size = std::fs::metadata(path)
        .context("Failed to read SVG metadata")?
        .len();
    // Chromium re-rasterizes complex SVGs on the main thread, which hangs zoom.
    const VECTOR_MAX_BYTES: u64 = 3 * 1024 * 1024;

    if file_size > VECTOR_MAX_BYTES {
        return RenderIdentity::new("svg", path, format_args!("")).ready_or_render(
            ticket,
            "svg".to_string(),
            || {
                let svg = ViewerSvg::read(path)?;
                let memory = ticket.admit_canvas((svg.width, svg.height))?;
                let image = crate::utils::svg_pixmap_to_image(svg.render()?)?;
                ticket.interrupted()?;
                Ok(Rendered {
                    image,
                    icc: None,
                    memory,
                    downscaled: false,
                })
            },
        );
    }

    let svg = ViewerSvg::read(path)?;
    Ok(ImageData {
        data: format!("asset:{}", path),
        width: svg.width,
        height: svg.height,
        format: "svg".to_string(),
        vector: true,
        revision: None,
        downscaled: false,
    })
}

/// `request_id` is as in [`load_image_frame`].
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transform_image(
    path: String,
    rotation: i32,
    flip_horizontal: bool,
    flip_vertical: bool,
    invert: bool,
    frame: Option<u32>,
    apply_profile: Option<bool>,
    request_id: Option<u64>,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
) -> CommandResult<ImageData> {
    let guard = request_id.map(|id| cancel.begin(id));
    transform_image_cancellable(
        path,
        ViewTransform {
            rotation,
            flip_horizontal,
            flip_vertical,
            invert,
            straighten_degrees: 0.0,
        },
        frame,
        apply_profile,
        guard
            .as_ref()
            .map(crate::commands::cancel::CancelGuard::signal),
    )
    .await
}

/// `None` for `stop` means not cancellable.
pub async fn transform_image_cancellable(
    path: String,
    transform: ViewTransform,
    frame: Option<u32>,
    apply_profile: Option<bool>,
    stop: Option<crate::commands::cancel::CancelSignal>,
) -> CommandResult<ImageData> {
    crate::archive::ensure_ready_cancellable(&path, stop.as_ref()).await?;

    let frame = frame.unwrap_or(0);
    let policy = ProfilePolicy::from_flag(apply_profile);
    let ticket = DecodeTicket::viewer(stop);
    crate::blocking::spawn(move || transform_image_sync(&path, transform, frame, policy, &ticket))
        .await
        .context("Task join error")?
}

fn transform_image_sync(
    path: &str,
    transform: ViewTransform,
    frame: u32,
    policy: ProfilePolicy,
    ticket: &DecodeTicket,
) -> CommandResult<ImageData> {
    ticket.interrupted()?;
    let identity = RenderIdentity::transform(path, &transform, frame, policy);
    let ViewTransform {
        rotation,
        flip_horizontal,
        flip_vertical,
        invert,
        straighten_degrees: _,
    } = transform;

    // Without the profile the rotation would change colors too.
    identity.ready_or_render(ticket, ext_of(path), || {
        let memory = ticket.admit(path, frame)?;
        let image = crate::utils::apply_view_transform(
            editable_frame(path, frame, ticket.stop_token().as_ref())?,
            rotation,
            flip_horizontal,
            flip_vertical,
            invert,
        );
        ticket.interrupted()?;
        Ok(Rendered {
            image,
            icc: policy.profile(path, &container_ext(path), frame),
            memory,
            downscaled: false,
        })
    })
}

#[tauri::command]
pub async fn get_pixel_color(
    path: String,
    x: u32,
    y: u32,
    frame: Option<u32>,
    request_id: Option<u64>,
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
) -> CommandResult<[u8; 4]> {
    let guard = request_id.map(|id| cancel.begin(id));
    let stop = guard
        .as_ref()
        .map(crate::commands::cancel::CancelGuard::signal);
    crate::archive::ensure_ready_cancellable(&path, stop.as_ref()).await?;

    let frame = frame.unwrap_or(0);
    let ticket = DecodeTicket::viewer(stop);
    crate::blocking::spawn(move || get_pixel_color_sync(&path, x, y, frame, &ticket))
        .await
        .context("Task join error")?
}

fn get_pixel_color_sync(
    path: &str,
    x: u32,
    y: u32,
    frame: u32,
    ticket: &DecodeTicket,
) -> CommandResult<[u8; 4]> {
    let image = sampling_frame(path, frame, ticket)?;
    sample_pixel(&image, x, y)
}

/// MiB for full decodes of the displayed frame, separate from background budgets. The largest
/// frame ([`crate::utils::MAX_DECODE_ALLOC`]) fits whole.
const VIEWER_MEMORY_BUDGET_MIB: u32 = 1024;

static VIEWER_MEMORY: LazyLock<Arc<tokio::sync::Semaphore>> = LazyLock::new(|| {
    Arc::new(tokio::sync::Semaphore::new(
        VIEWER_MEMORY_BUDGET_MIB as usize,
    ))
});

/// A share of the decode memory budget for synchronous code: a blocking task or a rayon thread.
/// The semaphore is fair (FIFO), so a large frame is not starved by small ones.
pub(crate) fn acquire_memory_blocking(
    budget: &Arc<tokio::sync::Semaphore>,
    permits: u32,
) -> CommandResult<tokio::sync::OwnedSemaphorePermit> {
    tauri::async_runtime::block_on(Arc::clone(budget).acquire_many_owned(permits))
        .context("Semaphore acquire failed")
}

/// Cancelling `stop` leaves the fair queue at once, so an abandoned large request cannot block
/// smaller ones.
fn acquire_memory_until_cancelled(
    budget: &Arc<tokio::sync::Semaphore>,
    permits: u32,
    stop: &crate::commands::cancel::CancelSignal,
) -> CommandResult<tokio::sync::OwnedSemaphorePermit> {
    tauri::async_runtime::block_on(async {
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(crate::commands::cancel::cancelled_error()),
            permit = Arc::clone(budget).acquire_many_owned(permits) => {
                permit.context("Semaphore acquire failed")
            }
        }
    })
}

/// What a full frame decode pays with and what can interrupt it.
struct DecodeTicket {
    budget: DecodeBudget,
    stop: Option<crate::commands::cancel::CancelSignal>,
    /// Ready renders are not reused: the caller found one broken, which its length does not tell.
    rebuild: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DecodeBudget {
    /// A [`VIEWER_MEMORY`] share is taken for the decode itself.
    Viewer,
    /// The caller holds this many MiB of [`PREFETCH_MEMORY`], estimated before the decode.
    Prefetch(u32),
    /// Nothing is taken: the startup preheat decodes a single frame.
    Prepaid,
}

impl DecodeTicket {
    fn prepaid() -> Self {
        Self {
            budget: DecodeBudget::Prepaid,
            stop: None,
            rebuild: false,
        }
    }

    fn prefetch(paid_mib: u32, stop: crate::commands::cancel::CancelSignal) -> Self {
        Self {
            budget: DecodeBudget::Prefetch(paid_mib),
            stop: Some(stop),
            rebuild: false,
        }
    }

    fn viewer(stop: Option<crate::commands::cancel::CancelSignal>) -> Self {
        Self {
            budget: DecodeBudget::Viewer,
            stop,
            rebuild: false,
        }
    }

    fn reusable(&self, identity: &RenderIdentity) -> Option<ImageData> {
        if self.rebuild {
            return None;
        }
        identity.ready()
    }

    fn interrupted(&self) -> CommandResult<()> {
        self.stop
            .as_ref()
            .map_or(Ok(()), crate::commands::cancel::CancelSignal::interrupted)
    }

    fn stop_token(&self) -> Option<StopToken> {
        self.stop.as_ref().map(|stop| StopToken::new(stop.token()))
    }

    /// Cancellation is checked before, during and after the wait.
    fn admit(
        &self,
        path: &str,
        frame: u32,
    ) -> CommandResult<Option<tokio::sync::OwnedSemaphorePermit>> {
        self.interrupted()?;
        match self.budget {
            DecodeBudget::Prefetch(_) | DecodeBudget::Prepaid => Ok(None),
            DecodeBudget::Viewer => {
                let dimensions = decoded_dimensions(path, frame);
                self.viewer_share(frame_footprint_mib(path, dimensions))
                    .map(Some)
            }
        }
    }

    /// [`Self::admit`] for a raster whose size the header does not tell. Prefetch gives the frame
    /// up if the rest of its weight is taken: waiting while holding a share could deadlock.
    fn admit_canvas(
        &self,
        (width, height): (u32, u32),
    ) -> CommandResult<Option<tokio::sync::OwnedSemaphorePermit>> {
        self.interrupted()?;
        let footprint = rgba_mib(width, height);
        match self.budget {
            DecodeBudget::Prepaid => Ok(None),
            DecodeBudget::Viewer => self.viewer_share(footprint).map(Some),
            DecodeBudget::Prefetch(paid) => {
                let missing = footprint
                    .min(PREFETCH_MEMORY_BUDGET_MIB)
                    .saturating_sub(paid);
                if missing == 0 {
                    return Ok(None);
                }
                Arc::clone(&PREFETCH_MEMORY)
                    .try_acquire_many_owned(missing)
                    .map(Some)
                    .map_err(|_| "No prefetch memory left for the canvas".into())
            }
        }
    }

    fn viewer_share(&self, footprint: u32) -> CommandResult<tokio::sync::OwnedSemaphorePermit> {
        let permits = footprint.min(VIEWER_MEMORY_BUDGET_MIB);
        let memory = match &self.stop {
            Some(stop) => acquire_memory_until_cancelled(&VIEWER_MEMORY, permits, stop)?,
            None => acquire_memory_blocking(&VIEWER_MEMORY, permits)?,
        };
        self.interrupted()?;
        Ok(memory)
    }
}

/// MiB of decoded frames prefetch holds at once.
const PREFETCH_MEMORY_BUDGET_MIB: u32 = 256;

/// One [`PREFETCH_MEMORY_BUDGET_MIB`] budget per process: overlapping batches would add up.
static PREFETCH_MEMORY: LazyLock<Arc<tokio::sync::Semaphore>> = LazyLock::new(|| {
    Arc::new(tokio::sync::Semaphore::new(
        PREFETCH_MEMORY_BUDGET_MIB as usize,
    ))
});

/// Route and prefetch weight (MiB) from one header read. File size is no weight: a 1 MB
/// compressed TIFF decodes to hundreds.
fn prefetch_plan(path: &str) -> (Option<FrameRoute>, u32) {
    match FrameRoute::select(path, &container_ext(path), 0) {
        Ok(route) => (Some(route), route.footprint_mib(path)),
        Err(_) => (None, frame_footprint_mib(path, None)),
    }
}

/// What prefetch does with a path.
enum PrefetchStep {
    /// The frame is already in the render cache: returned at once, without budget or header read.
    Ready(ImageData),
    /// See [`prefetch_plan`].
    Decode(Option<FrameRoute>, u32),
}

/// Looks up a ready render before reading the header (a head seek on an HDD), as
/// [`load_image_routed`] does. An archive entry must be unpacked.
fn prefetch_step(path: &str) -> PrefetchStep {
    if !may_show_source(&ext_of(path)) {
        let revision = FileRevision::of(Path::new(path)).ok();
        if let Some(ready) = RenderIdentity::frame(path, 0, ProfilePolicy::Apply).ready() {
            return PrefetchStep::Ready(ImageData { revision, ..ready });
        }
    }
    let (route, footprint) = prefetch_plan(path);
    PrefetchStep::Decode(route, footprint)
}

/// Dimensions of `frame` as the viewer decodes it. The gallery layout
/// ([`crate::frame_geometry::read_source_dimensions`]) differs: it follows the preview of a RAW
/// that may be developed from the sensor, and the logical size of an SVG.
pub(crate) fn decoded_dimensions(path: &str, frame: u32) -> Option<(u32, u32)> {
    if frame > 0 {
        return crate::frames::frame_dimensions(path, frame);
    }
    let ext = ext_of(path);
    if is_raw_format(&ext) {
        crate::pixel_source::raw_frame_dimensions(path)
    } else if ext == "svg" {
        let svg = ViewerSvg::read(path).ok()?;
        Some((svg.width, svg.height))
    } else {
        crate::frame_geometry::read_source_dimensions(path)
    }
}

/// MiB of a decoded frame, counted as RGBA8 like [`crate::utils::MAX_DECODE_ALLOC`]. Without
/// dimensions the estimate falls back to file size.
pub(crate) fn frame_footprint_mib(path: &str, dimensions: Option<(u32, u32)>) -> u32 {
    match dimensions {
        Some((width, height)) => rgba_mib(width, height),
        None => {
            let file_mib = std::fs::metadata(path).map_or(0, |metadata| metadata.len() / MIB);
            u32::try_from(file_mib.saturating_mul(16))
                .unwrap_or(u32::MAX)
                .max(16)
        }
    }
}

const MIB: u64 = 1024 * 1024;

fn rgba_mib(width: u32, height: u32) -> u32 {
    let bytes = u64::from(width)
        .saturating_mul(u64::from(height))
        .saturating_mul(4);
    u32::try_from(bytes.div_ceil(MIB))
        .unwrap_or(u32::MAX)
        .max(1)
}

/// Prefetch of neighboring frames, cancellable by `request_id` (see [`cancel_batches`]).
///
/// [`cancel_batches`]: crate::commands::cancel::cancel_batches
#[tauri::command]
pub async fn load_images_batch(
    cancel: tauri::State<'_, crate::commands::cancel::BatchCancelState>,
    request_id: u64,
    paths: Vec<String>,
) -> CommandResult<Vec<(String, Option<ImageData>)>> {
    use tokio::task::JoinSet;

    let guard = cancel.begin(request_id);

    let decode_slots = BACKGROUND_DECODE_SLOTS.clone();
    let mut join_set = JoinSet::new();
    let mut results = Vec::new();

    // Planning each path just before its decode keeps the nearest frame from waiting on headers.
    for path in paths {
        if guard.is_cancelled() {
            break;
        }
        // A page is weighed by its own header, so it is unpacked before any share is taken.
        if let Err(error) = crate::archive::ensure_ready_in_background(&path, &guard.signal()).await
        {
            tracing::debug!("prefetch of {path} skipped: {error}");
            results.push((path, None));
            continue;
        }
        let step = {
            let path = path.clone();
            crate::blocking::spawn(move || prefetch_step(&path))
                .await
                .context("Task failed")?
        };
        let (route, footprint) = match step {
            PrefetchStep::Ready(ready) => {
                results.push((path, Some(ready)));
                continue;
            }
            PrefetchStep::Decode(route, footprint) => (route, footprint),
        };
        let permits = footprint.min(PREFETCH_MEMORY_BUDGET_MIB);

        // Both semaphores are fair: a cancelled batch left queued would delay later batches.
        let reserved = tokio::select! {
            biased;
            () = guard.cancelled() => None,
            reserved = async {
                let permit = PREFETCH_MEMORY.clone().acquire_many_owned(permits).await?;
                let slot = decode_slots.clone().acquire_owned().await?;
                Ok::<_, tokio::sync::AcquireError>((permit, slot))
            } => Some(reserved.context("Semaphore acquire failed")?),
        };
        let Some((permit, slot)) = reserved else {
            break;
        };
        let path_key = path.clone();
        // Checked again inside the task: the prefetch window moves on while the slot is awaited.
        let ticket = DecodeTicket::prefetch(permits, guard.signal());
        join_set.spawn_blocking(move || {
            let result = load_image_routed(&path, 0, ProfilePolicy::Apply, &ticket, route).ok();
            drop(slot);
            drop(permit);
            (path_key, result)
        });
    }

    while let Some(res) = join_set.join_next().await {
        if let Ok(item) = res {
            results.push(item);
        }
    }

    Ok(results)
}

/// Returns the result path. Without `dest_path` it is a free sibling `name_crop.ext`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn crop_image(
    path: String,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    rotation: i32,
    flip_horizontal: bool,
    flip_vertical: bool,
    invert: bool,
    dest_path: Option<String>,
    frame: Option<u32>,
    straighten: Option<f64>,
) -> CommandResult<String> {
    crate::archive::ensure_ready(&path).await?;
    match dest_path.as_deref() {
        Some(destination) => crate::read_only::deny_write(destination)?,
        None => crate::read_only::deny_write(&path)?,
    }

    let frame = frame.unwrap_or(0);
    crate::blocking::spawn(move || {
        if let Some(ref dp) = dest_path {
            crate::utils::resolve_output_path(dp)?;
        }
        crop_image_sync(
            &path,
            CropRegion {
                x,
                y,
                width,
                height,
            },
            ViewTransform {
                rotation,
                flip_horizontal,
                flip_vertical,
                invert,
                straighten_degrees: straighten.unwrap_or(0.0),
            },
            dest_path,
            frame,
        )
    })
    .await
    .context("Task join error")?
}

/// Crop rectangle in coordinates of the displayed frame.
struct CropRegion {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

/// How the viewer shows a frame, both when rebuilding the display and at crop time.
pub struct ViewTransform {
    pub rotation: i32,
    pub flip_horizontal: bool,
    pub flip_vertical: bool,
    pub invert: bool,
    /// Clockwise horizon straightening, applied last ([`crate::straighten`]). Display rebuilds
    /// ignore it.
    pub straighten_degrees: f64,
}

/// Maps a box on the displayed frame onto the straightened frame; the two differ only by scale.
fn straightened_region(
    region: &CropRegion,
    (width, height): (u32, u32),
    (out_width, out_height): (u32, u32),
) -> CropRegion {
    let scale_x = f64::from(out_width) / f64::from(width.max(1));
    let scale_y = f64::from(out_height) / f64::from(height.max(1));
    let x = ((f64::from(region.x) * scale_x).round() as u32).min(out_width.saturating_sub(1));
    let y = ((f64::from(region.y) * scale_y).round() as u32).min(out_height.saturating_sub(1));
    CropRegion {
        x,
        y,
        width: ((f64::from(region.width) * scale_x).round() as u32).clamp(1, out_width - x),
        height: ((f64::from(region.height) * scale_y).round() as u32).clamp(1, out_height - y),
    }
}

/// Reserves a free name `<name>_crop.<ext>` next to the original; if taken, `_crop2`, `_crop3`
/// and so on.
fn claim_crop_sibling(source: &str) -> CommandResult<ReservedPath> {
    const MAX_ATTEMPTS: u32 = 1000;
    let path = Path::new(source);
    let parent = path
        .parent()
        .ok_or("Invalid source path: no parent directory")?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("Invalid source file name")?;
    let ext = ext_of(source);

    let candidates = (1..=MAX_ATTEMPTS).map(|attempt| {
        parent.join(if attempt == 1 {
            format!("{stem}_crop.{ext}")
        } else {
            format!("{stem}_crop{attempt}.{ext}")
        })
    });
    ReservedPath::claim_first_free(candidates, || {
        CommandError::new(
            ErrorCode::NoFreeName,
            format!("No free name for the cropped copy of {source} after {MAX_ATTEMPTS} tries"),
        )
        .with("name", source)
    })
}

/// Cuts `region` from the frame turned, flipped and inverted as the viewer shows it, then
/// straightened.
fn crop_shown(
    image: DynamicImage,
    region: &CropRegion,
    transform: &ViewTransform,
) -> CommandResult<DynamicImage> {
    let img = crate::utils::apply_view_transform(
        image,
        transform.rotation,
        transform.flip_horizontal,
        transform.flip_vertical,
        transform.invert,
    );

    let x_overflow = region
        .x
        .checked_add(region.width)
        .is_none_or(|v| v > img.width());
    let y_overflow = region
        .y
        .checked_add(region.height)
        .is_none_or(|v| v > img.height());
    if x_overflow || y_overflow {
        return Err(CommandError::new(
            ErrorCode::RegionOutOfBounds,
            "Crop region exceeds image bounds",
        ));
    }

    if transform.straighten_degrees == 0.0 {
        return Ok(img.crop_imm(region.x, region.y, region.width, region.height));
    }
    let straightened = crate::straighten::straighten(&img, transform.straighten_degrees);
    let region = straightened_region(
        region,
        (img.width(), img.height()),
        (straightened.width(), straightened.height()),
    );
    Ok(straightened.crop_imm(region.x, region.y, region.width, region.height))
}

/// The destination edit is taken before reading: a replacing crop writes into the source. Over
/// a source with several frames or pages, the box is cut from every one of them.
fn crop_image_sync(
    path: &str,
    region: CropRegion,
    transform: ViewTransform,
    dest_path: Option<String>,
    frame: u32,
) -> CommandResult<String> {
    let ext = ext_of(path);

    let straighten_degrees = transform.straighten_degrees;
    if !straighten_degrees.is_finite()
        || straighten_degrees.abs() > crate::straighten::MAX_ANGLE_DEGREES
    {
        return Err(format!("Straighten angle {straighten_degrees} is out of range").into());
    }

    let dest_edit = dest_path
        .as_deref()
        .map(|dest| crate::commands::file_ops::edit_destination(dest, Some(path)))
        .transpose()?;
    let turn = crate::utils::Orientation::from_view(
        transform.rotation,
        transform.flip_horizontal,
        transform.flip_vertical,
    );
    if let Some(edit) = &dest_edit
        && crate::frame_rewrite::replaces_frames(path, edit)?
    {
        let crop = |image| crop_shown(image, &region, &transform);
        let change = crate::frame_rewrite::FrameEdit {
            turn,
            exact: (straighten_degrees == 0.0).then_some(crate::frame_rewrite::ExactEdit {
                invert: transform.invert,
                crop: Some(crate::frame_rewrite::Rect {
                    x: region.x,
                    y: region.y,
                    width: region.width,
                    height: region.height,
                }),
            }),
            frame: &crop,
            same_size_pages: true,
        };
        crate::frame_rewrite::rewrite(path, edit, &change, Default::default(), None)?;
        return Ok(edit.path().to_string());
    }

    // The box is placed on the displayed frame, not on the file.
    let source = crate::pixel_source::read_frame(path, frame)?;
    if let Some(edit) = &dest_edit {
        source.metadata.refuse_xmp_loss(edit)?;
    }
    let cropped = crop_shown(source.image, &region, &transform)?;

    let save_ext = dest_path
        .as_deref()
        .map(ext_of)
        .filter(|dest_ext| !dest_ext.is_empty())
        .unwrap_or(ext);
    let format = output_format(&save_ext)?;

    let (edit, reserved) = match dest_edit {
        Some(edit) => (edit, None),
        None => {
            let reserved = claim_crop_sibling(path)?;
            (reserved.edit(), Some(reserved))
        }
    };
    let metadata = source.metadata.turned(turn);
    crate::commands::file_ops::save_image_with_metadata(&cropped, &edit, format, &metadata)?;
    if let Some(reserved) = reserved {
        reserved.commit();
    }

    Ok(edit.path().to_string())
}

/// HEIC/HEIF and AVIF via the system codec, a Store extension that may be missing.
#[cfg(target_os = "windows")]
fn wic_frame(path: &str, ext: &str) -> CommandResult<DynamicImage> {
    crate::windows_wic::decode_native(path).map_err(|error| wic_error(error, ext))
}

/// A system codec failure on a file with extension `ext`, telling a missing codec apart.
#[cfg(target_os = "windows")]
pub(crate) fn wic_error(error: crate::windows_wic::DecodeError, ext: &str) -> CommandError {
    use crate::windows_wic::DecodeError;

    match error {
        DecodeError::NoCodec => CommandError::from(format!(
            "Failed to decode {}. Ensure the matching Media Extensions are installed",
            ext.to_uppercase()
        )),
        DecodeError::TooLarge { width, height } => dimensions_too_large(width, height),
        DecodeError::Failed(message) => {
            CommandError::from(message).context(format!("Failed to decode {ext}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, ImageEncoder, ImageFormat, Rgba};

    #[test]
    fn asset_marker_format() {
        let path = Path::new("/tmp/test.png");
        let result = asset_marker(path);
        assert!(result.starts_with("asset:"));
        assert!(result.contains("test.png"));
    }

    #[test]
    fn oriented_dims_matches_apply_orientation() {
        for orientation in [
            Orientation::NoTransforms,
            Orientation::Rotate90,
            Orientation::Rotate180,
            Orientation::Rotate270,
            Orientation::FlipHorizontal,
            Orientation::FlipVertical,
            Orientation::Rotate90FlipH,
            Orientation::Rotate270FlipH,
        ] {
            let mut img = DynamicImage::ImageRgba8(ImageBuffer::<Rgba<u8>, _>::new(100, 200));
            img.apply_orientation(orientation);
            assert_eq!(
                (img.width(), img.height()),
                oriented_dimensions(orientation, 100, 200),
                "orientation {:?}",
                orientation
            );
        }
    }

    #[test]
    fn hash_key_deterministic() {
        let a = hash_key("hello");
        let b = hash_key("hello");
        assert_eq!(a, b);
    }

    #[test]
    fn hash_key_different_inputs() {
        let a = hash_key("hello");
        let b = hash_key("world");
        assert_ne!(a, b);
    }

    #[test]
    fn save_bytes_to_cache_creates_file() {
        let bytes = b"fake png data";
        let cache_key = hash_key("test_bytes");
        let result = save_bytes_to_cache(bytes, cache_key, "png").unwrap();
        assert!(result.starts_with("asset:"));
        let path = rendered_cache_path(cache_key, "png");
        assert!(path.exists());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn write_frame_file_creates_file() {
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(2, 2, Rgba([255, 0, 0, 255]));
        let dyn_img = DynamicImage::ImageRgba8(img);
        let cache_key = hash_key("test_image");
        let path = write_frame_file(&dyn_img, None, cache_key).unwrap();
        assert_eq!(path, rendered_cache_path(cache_key, "png"));
        assert!(path.exists());
        // The PNG is written by the encoder without filtering.
        let decoded = image::open(&path).unwrap();
        assert_eq!(decoded.to_rgba8().into_raw(), dyn_img.to_rgba8().into_raw());
        let _ = std::fs::remove_file(&path);
    }

    /// The extension matches the content because Tauri detects the content type by signature.
    #[test]
    fn opaque_frame_goes_to_jpeg() {
        let dyn_img =
            DynamicImage::ImageRgb8(ImageBuffer::from_pixel(2, 2, image::Rgb([10u8, 200, 30])));
        let cache_key = hash_key("opaque_frame");
        let path = write_frame_file(&dyn_img, None, cache_key).unwrap();
        assert_eq!(path, rendered_cache_path(cache_key, "jpg"));
        assert_eq!(
            image::ImageReader::open(&path)
                .unwrap()
                .with_guessed_format()
                .unwrap()
                .format(),
            Some(ImageFormat::Jpeg)
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn deep_frame_stays_lossless() {
        let dyn_img = DynamicImage::ImageRgb16(ImageBuffer::from_pixel(
            2,
            2,
            image::Rgb([40_000u16, 1000, 65_535]),
        ));
        let cache_key = hash_key("deep_frame");
        let path = write_frame_file(&dyn_img, None, cache_key).unwrap();
        assert_eq!(path, rendered_cache_path(cache_key, "png"));
        let decoded = image::open(&path).unwrap();
        assert_eq!(decoded.color(), image::ColorType::Rgb16);
        assert_eq!(decoded.to_rgb16().into_raw(), dyn_img.to_rgb16().into_raw());
        let _ = std::fs::remove_file(&path);
    }

    fn icc_of_cached(data: &str) -> Option<Vec<u8>> {
        let cached = data.strip_prefix("asset:").expect("asset marker");
        image::ImageReader::open(cached)
            .expect("open cached")
            .with_guessed_format()
            .expect("guess format")
            .into_decoder()
            .expect("decoder")
            .icc_profile()
            .expect("icc")
    }

    #[test]
    fn a_recoded_frame_without_profile_is_a_separate_copy() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("tagged.tiff");
        let file = std::fs::File::create(&source).expect("create tiff");
        let mut encoder = image::codecs::tiff::TiffEncoder::new(std::io::BufWriter::new(file));
        encoder
            .set_icc_profile(b"fake icc profile".to_vec())
            .expect("tiff icc");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 64, image::Rgb([1u8, 2, 3])))
            .write_with_encoder(encoder)
            .expect("write tiff");
        let source = source.to_string_lossy().to_string();

        let ticket = DecodeTicket::prepaid();
        let managed = load_image_with(&source, 0, ProfilePolicy::Apply, &ticket).expect("load");
        let plain =
            load_image_with(&source, 0, ProfilePolicy::Ignore, &ticket).expect("load plain");

        assert_ne!(managed.data, plain.data);
        assert!(icc_of_cached(&managed.data).is_some());
        assert_eq!(icc_of_cached(&plain.data), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_tiff_page_brings_its_own_profile_and_size() {
        use crate::tiff_write::{PageTags, encoder, write_page};

        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("pages.tiff");
        let pages: [((u32, u32), &[u8]); 2] =
            [((8, 8), b"cover profile"), ((2048, 1024), b"page profile")];
        let mut encoded = std::io::Cursor::new(Vec::new());
        let mut writer = encoder(&mut encoded).expect("tiff encoder");
        for ((width, height), icc) in pages {
            let page = DynamicImage::ImageRgb8(image::RgbImage::new(width, height));
            let tags = PageTags {
                icc: Some(icc),
                xmp: None,
                resolution: None,
            };
            writer = write_page(writer, &page, &tags).expect("write page");
        }
        std::fs::write(&path, encoded.into_inner()).expect("write tiff");
        let file = path.to_str().expect("path to str");

        for (index, (size, icc)) in pages.into_iter().enumerate() {
            let index = index as u32;
            let shown = load_image_with(
                file,
                index,
                ProfilePolicy::Apply,
                &DecodeTicket::viewer(None),
            )
            .expect("load page");

            assert_eq!((shown.width, shown.height), size);
            assert_eq!(decoded_dimensions(file, index), Some(size));
            assert_eq!(icc_of_cached(&shown.data).as_deref(), Some(icc));
        }
    }

    /// AVIF of `items` independent AV1 images. Only the item table the frame count reads is
    /// present, which is all the route needs.
    #[cfg(target_os = "windows")]
    fn avif_items(items: u16) -> Vec<u8> {
        fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
            let mut out = ((body.len() + 8) as u32).to_be_bytes().to_vec();
            out.extend_from_slice(kind);
            out.extend_from_slice(body);
            out
        }
        fn full(kind: &[u8; 4], version: u8, body: &[u8]) -> Vec<u8> {
            let mut payload = vec![version, 0, 0, 0];
            payload.extend_from_slice(body);
            boxed(kind, &payload)
        }

        let mut iinf = items.to_be_bytes().to_vec();
        for id in 1..=items {
            let mut infe = id.to_be_bytes().to_vec();
            infe.extend_from_slice(&0u16.to_be_bytes());
            infe.extend_from_slice(b"av01");
            iinf.extend_from_slice(&full(b"infe", 2, &infe));
        }
        let mut file = boxed(b"ftyp", b"avif\0\0\0\0mif1avif");
        file.extend_from_slice(&full(b"meta", 0, &full(b"iinf", 0, &iinf)));
        file
    }

    /// The codec numbers the images of a collection, so the first one comes from it too.
    #[cfg(target_os = "windows")]
    #[test]
    fn the_first_image_of_an_avif_collection_comes_from_the_system_codec() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let mut routes = Vec::new();
        for items in [1, 2] {
            let source = dir.path().join(format!("{items}.avif"));
            std::fs::write(&source, avif_items(items)).expect("write avif");
            routes.push(FrameRoute::select(&source.to_string_lossy(), "avif", 0).expect("route"));
        }

        assert_eq!(routes, [FrameRoute::Avif, FrameRoute::Heif]);
    }

    #[test]
    fn a_jpeg_named_png_takes_the_browser_route() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.png");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(6, 4, image::Rgb([9u8, 8, 7])))
            .save_with_format(&source, ImageFormat::Jpeg)
            .expect("write jpeg");
        let source = source.to_string_lossy().to_string();

        assert_eq!(
            FrameRoute::select(&source, "png", 0).expect("route"),
            FrameRoute::Browser {
                width: 6,
                height: 4,
                codec: Some(ImageFormat::Jpeg)
            }
        );
    }

    #[test]
    fn a_jpeg_named_png_is_shown_without_its_profile_on_request() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.png");
        let file = std::fs::File::create(&source).expect("create jpeg");
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(std::io::BufWriter::new(file));
        encoder
            .set_icc_profile(b"fake icc profile".to_vec())
            .expect("jpeg icc");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(16, 8, image::Rgb([1u8, 2, 3])))
            .write_with_encoder(encoder)
            .expect("write jpeg");
        let source = source.to_string_lossy().to_string();

        let plain = load_image_with(&source, 0, ProfilePolicy::Ignore, &DecodeTicket::prepaid())
            .expect("load plain");

        assert_ne!(plain.data, format!("asset:{source}"));
        assert_eq!(icc_of_cached(&plain.data), None);
    }

    #[test]
    fn a_browser_jpeg_loses_only_its_profile_segment() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let tagged = dir.path().join("tagged.jpg");
        let file = std::fs::File::create(&tagged).expect("create jpeg");
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(std::io::BufWriter::new(file));
        encoder
            .set_icc_profile(b"fake icc profile".to_vec())
            .expect("jpeg icc");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(16, 8, image::Rgb([1u8, 2, 3])))
            .write_with_encoder(encoder)
            .expect("write jpeg");
        let tagged = tagged.to_string_lossy().to_string();

        let ticket = DecodeTicket::prepaid();
        let plain =
            load_image_with(&tagged, 0, ProfilePolicy::Ignore, &ticket).expect("load plain");
        assert_eq!((plain.width, plain.height), (16, 8));
        assert_eq!(icc_of_cached(&plain.data), None);
        assert_eq!(
            load_image_with(&tagged, 0, ProfilePolicy::Apply, &ticket)
                .expect("load")
                .data,
            format!("asset:{tagged}")
        );

        let untagged = dir.path().join("untagged.jpg");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(16, 8, image::Rgb([1u8, 2, 3])))
            .save(&untagged)
            .expect("write jpeg");
        let untagged = untagged.to_string_lossy().to_string();
        assert_eq!(
            load_image_with(&untagged, 0, ProfilePolicy::Ignore, &ticket)
                .expect("load")
                .data,
            format!("asset:{untagged}")
        );
    }

    /// The scan tail is garbled before the second request, so an equal copy proves no reread.
    #[test]
    fn a_copy_without_profile_is_reused_until_the_content_changes() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("tagged.jpg");
        let file = std::fs::File::create(&path).expect("create jpeg");
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(std::io::BufWriter::new(file));
        encoder
            .set_icc_profile(b"fake icc profile".to_vec())
            .expect("jpeg icc");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 48, image::Rgb([90u8, 20, 30])))
            .write_with_encoder(encoder)
            .expect("write jpeg");
        let tagged = path.to_str().expect("path to str");
        let ticket = DecodeTicket::prepaid();

        let first = load_image_with(tagged, 0, ProfilePolicy::Ignore, &ticket).expect("first");
        let copied = std::fs::read(cached_path(&first.data)).expect("read copy");
        replace_keeping_size_and_time(&path, |path| {
            let mut bytes = std::fs::read(path).expect("read jpeg");
            let end = bytes.len() - 2;
            bytes[end - 8..end].fill(0);
            std::fs::write(path, bytes).expect("garble scan");
        });
        let reused = load_image_with(tagged, 0, ProfilePolicy::Ignore, &ticket).expect("reused");
        assert_eq!(reused.data, first.data);
        assert_eq!(
            (reused.width, reused.height, reused.format.as_str()),
            (64, 48, "jpg")
        );
        assert_eq!(
            std::fs::read(cached_path(&reused.data)).expect("read reused copy"),
            copied
        );

        crate::content_epochs::mark_changed([&path]);
        let changed = load_image_with(tagged, 0, ProfilePolicy::Ignore, &ticket).expect("changed");
        assert_ne!(changed.data, first.data);
    }

    /// TIFF is the only format reaching the common re-encoding path, and it most often carries a
    /// non-sRGB profile.
    #[test]
    fn intermediate_frame_carries_the_source_profile() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("tagged.tiff");

        // The profile is compared by bytes, so any non-empty sequence works.
        let profile = b"fake icc profile".to_vec();
        let img = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(
            128,
            128,
            image::Rgb([10u8, 20, 30]),
        ));
        let file = std::fs::File::create(&source).expect("create tiff");
        let mut encoder = image::codecs::tiff::TiffEncoder::new(std::io::BufWriter::new(file));
        encoder.set_icc_profile(profile.clone()).expect("tiff icc");
        img.write_with_encoder(encoder).expect("write tiff");

        let source = source.to_string_lossy().to_string();
        assert_eq!(source_icc_profile(&source, "tiff"), Some(profile.clone()));

        let loaded = load_image_sync(&source).expect("load tiff");
        let cached = loaded
            .data
            .strip_prefix("asset:")
            .expect("asset marker")
            .to_string();
        // A TIFF without alpha goes to JPEG, where the profile sits in an APP2 segment.
        let mut decoder = image::ImageReader::open(&cached)
            .expect("open cached")
            .with_guessed_format()
            .expect("guess format")
            .into_decoder()
            .expect("decoder");
        assert_eq!(decoder.icc_profile().expect("icc"), Some(profile));
        let _ = std::fs::remove_file(&cached);
    }

    fn region(x: u32, y: u32, width: u32, height: u32) -> CropRegion {
        CropRegion {
            x,
            y,
            width,
            height,
        }
    }

    /// The viewer shows the frame as is, in the same coordinate system as the file.
    fn untransformed() -> ViewTransform {
        ViewTransform {
            rotation: 0,
            flip_horizontal: false,
            flip_vertical: false,
            invert: false,
            straighten_degrees: 0.0,
        }
    }

    fn straightened(angle: f64) -> ViewTransform {
        ViewTransform {
            straighten_degrees: angle,
            ..untransformed()
        }
    }

    fn write_solid_png(dir: &Path, width: u32, height: u32) -> String {
        let source = dir.join("horizon.png");
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(
            width,
            height,
            Rgba([10u8, 20, 30, 255]),
        ))
        .save(&source)
        .expect("write source");
        source.to_str().expect("source to str").to_string()
    }

    #[test]
    fn straightening_keeps_the_inscribed_rectangle() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = write_solid_png(dir.path(), 600, 400);

        let saved = crop_image_sync(&source, region(0, 0, 600, 400), straightened(-4.2), None, 0)
            .expect("straighten");

        let result = image::open(&saved).expect("reopen");
        assert_eq!(
            (result.width(), result.height()),
            crate::straighten::straightened_size(600, 400, -4.2)
        );
    }

    #[test]
    fn a_crop_frame_scales_onto_the_straightened_frame() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = write_solid_png(dir.path(), 600, 400);
        let (width, height) = crate::straighten::straightened_size(600, 400, 10.0);

        let saved = crop_image_sync(&source, region(0, 0, 300, 400), straightened(10.0), None, 0)
            .expect("straighten");

        let result = image::open(&saved).expect("reopen");
        assert_eq!(
            (result.width(), result.height()),
            ((width as f64 / 2.0).round() as u32, height)
        );
    }

    #[test]
    fn a_straighten_angle_beyond_45_degrees_is_refused() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = write_solid_png(dir.path(), 60, 40);

        for angle in [45.5, -90.0, f64::NAN] {
            assert!(
                crop_image_sync(&source, region(0, 0, 60, 40), straightened(angle), None, 0)
                    .is_err()
            );
        }
    }

    #[test]
    fn crop_follows_the_rotation_the_viewer_shows() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("wide.png");

        // An 8×4 frame: the left half is red, the right half blue.
        let img = ImageBuffer::from_fn(8, 4, |x, _| {
            if x < 4 {
                Rgba([255u8, 0, 0, 255])
            } else {
                Rgba([0u8, 0, 255, 255])
            }
        });
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");

        // After rotation the frame is 4×8: red on top, blue below; the file itself is only 4 high.
        let saved = crop_image_sync(
            source.to_str().expect("source to str"),
            region(0, 4, 4, 4),
            ViewTransform {
                rotation: 90,
                ..untransformed()
            },
            None,
            0,
        )
        .expect("crop");

        let cropped = image::open(&saved).expect("reopen").to_rgba8();
        assert_eq!((cropped.width(), cropped.height()), (4, 4));
        assert_eq!(cropped.get_pixel(0, 0), &Rgba([0, 0, 255, 255]));
        assert_eq!(cropped.get_pixel(3, 3), &Rgba([0, 0, 255, 255]));

        assert!(
            crop_image_sync(
                source.to_str().expect("source to str"),
                region(0, 4, 4, 4),
                untransformed(),
                None,
                0,
            )
            .is_err()
        );
    }

    #[test]
    fn crop_without_rotation_takes_the_other_half() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("wide.png");
        let img = ImageBuffer::from_fn(8, 4, |x, _| {
            if x < 4 {
                Rgba([255u8, 0, 0, 255])
            } else {
                Rgba([0u8, 0, 255, 255])
            }
        });
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");

        let saved = crop_image_sync(
            source.to_str().expect("source to str"),
            region(0, 0, 4, 4),
            untransformed(),
            None,
            0,
        )
        .expect("crop");

        let cropped = image::open(&saved).expect("reopen").to_rgba8();
        assert_eq!(cropped.get_pixel(0, 0), &Rgba([255, 0, 0, 255]));
    }

    #[test]
    fn crop_without_dest_writes_a_copy_and_keeps_the_original() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.png");
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(8, 8, Rgba([10, 20, 30, 255]));
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");
        let original = std::fs::read(&source).expect("read source");

        let saved = crop_image_sync(
            source.to_str().expect("source to str"),
            region(0, 0, 4, 4),
            untransformed(),
            None,
            0,
        )
        .expect("crop");

        assert_eq!(
            std::path::Path::new(&saved),
            dir.path().join("photo_crop.png"),
            "without dest_path the result must go to a sibling, not over the original"
        );
        assert_eq!(
            std::fs::read(&source).expect("re-read source"),
            original,
            "the original must not change"
        );

        // A second crop of the same file does not overwrite the first copy.
        let second = crop_image_sync(
            source.to_str().expect("source to str"),
            region(0, 0, 2, 2),
            untransformed(),
            None,
            0,
        )
        .expect("crop again");
        assert_eq!(
            std::path::Path::new(&second),
            dir.path().join("photo_crop2.png")
        );
    }

    #[test]
    fn the_automatic_crop_name_skips_an_orphaned_sidecar() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.png");
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(8, 8, Rgba([10, 20, 30, 255]));
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");
        let orphan = dir.path().join("photo_crop.png.xmp");
        std::fs::write(&orphan, b"orphaned marks").expect("write orphaned sidecar");

        let saved = crop_image_sync(
            source.to_str().expect("source to str"),
            region(0, 0, 4, 4),
            untransformed(),
            None,
            0,
        )
        .expect("crop");

        assert_eq!(
            std::path::Path::new(&saved),
            dir.path().join("photo_crop2.png")
        );
        assert!(!dir.path().join("photo_crop.png").exists());
        assert_eq!(
            std::fs::read(&orphan).expect("re-read orphaned sidecar"),
            b"orphaned marks"
        );
    }

    #[test]
    fn concurrent_crops_write_two_copies() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.png");
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(8, 8, Rgba([10, 20, 30, 255]));
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");
        let source = source.to_str().expect("source to str");
        let start = std::sync::Barrier::new(2);

        let saved: Vec<String> = std::thread::scope(|scope| {
            let crops: Vec<_> = (0..2)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        crop_image_sync(source, region(0, 0, 4, 4), untransformed(), None, 0)
                            .expect("crop")
                    })
                })
                .collect();
            crops
                .into_iter()
                .map(|crop| crop.join().expect("crop thread"))
                .collect()
        });

        assert_ne!(saved[0], saved[1], "the crops must get different names");
        for path in &saved {
            assert!(
                image::open(path).is_ok(),
                "the copy {path} must be a whole image"
            );
        }
    }

    #[test]
    fn crop_with_dest_equal_to_source_overwrites() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("photo.png");
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(8, 8, Rgba([10, 20, 30, 255]));
        DynamicImage::ImageRgba8(img)
            .save(&source)
            .expect("write source");

        let path = source.to_str().expect("source to str").to_string();
        let saved = crop_image_sync(
            &path,
            region(0, 0, 4, 4),
            untransformed(),
            Some(path.clone()),
            0,
        )
        .expect("crop in place");

        assert_eq!(saved, path);
        let reopened = image::open(&source).expect("reopen");
        assert_eq!((reopened.width(), reopened.height()), (4, 4));
        assert!(
            !dir.path().join("photo_crop.png").exists(),
            "an explicit dest_path must not spawn copies"
        );
    }

    /// The box from the shown frame applies to the whole animation.
    #[test]
    fn a_crop_over_an_animation_crops_every_frame() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let source = dir.path().join("animated.gif");
        write_two_frame_gif(&source);
        let path = source.to_str().expect("source to str").to_string();

        crop_image_sync(
            &path,
            region(0, 0, 4, 3),
            untransformed(),
            Some(path.clone()),
            1,
        )
        .expect("crop over the animation");

        assert_eq!(
            crate::frames::frame_info(&path).expect("info").frame_count,
            2
        );
        for (index, color) in [[200u8, 0, 0, 255], [0, 0, 200, 255]]
            .into_iter()
            .enumerate()
        {
            let frame = crate::frames::extract_frame(&path, index as u32).expect("frame");
            assert_eq!((frame.width(), frame.height()), (4, 3));
            assert_eq!(frame.to_rgba8().get_pixel(3, 2).0, color);
        }
    }

    /// An uncompressed TIFF: files of the same dimensions and different colors have equal length.
    fn write_flat_tiff(path: &Path, color: [u8; 3]) -> u64 {
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 48, image::Rgb(color)))
            .save(path)
            .expect("write tiff");
        std::fs::metadata(path).expect("tiff metadata").len()
    }

    /// Replaces the content while keeping length and modification time, an edit that size and
    /// time do not reveal.
    fn replace_keeping_size_and_time(path: &Path, write: impl FnOnce(&Path)) {
        let before = std::fs::metadata(path).expect("metadata");
        write(path);
        std::fs::File::options()
            .write(true)
            .open(path)
            .and_then(|file| file.set_modified(before.modified().expect("mtime")))
            .expect("restore mtime");
        assert_eq!(
            std::fs::metadata(path).expect("metadata").len(),
            before.len()
        );
    }

    fn cached_path(data: &str) -> PathBuf {
        PathBuf::from(data.strip_prefix("asset:").expect("asset marker"))
    }

    /// The source is garbled before the second request, so a reused result proves no decode ran.
    #[test]
    fn a_published_render_is_reused_until_the_content_changes() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("scan.tiff");
        let length = write_flat_tiff(&path, [10, 20, 30]);
        let file = path.to_str().expect("path to str");

        let first = load_image_with(file, 0, ProfilePolicy::Apply, &DecodeTicket::viewer(None))
            .expect("first load");
        replace_keeping_size_and_time(&path, |path| {
            std::fs::write(path, vec![0u8; usize::try_from(length).expect("length")])
                .expect("garble");
        });
        let reused = load_image_with(file, 0, ProfilePolicy::Apply, &DecodeTicket::viewer(None))
            .expect("reused load");
        assert_eq!(reused.data, first.data);
        assert_eq!((reused.width, reused.height), (64, 48));
        assert_eq!(reused.format, "tiff");

        replace_keeping_size_and_time(&path, |path| {
            write_flat_tiff(path, [200, 100, 50]);
        });
        crate::content_epochs::mark_changed([&path]);
        let changed = load_image_with(file, 0, ProfilePolicy::Apply, &DecodeTicket::viewer(None))
            .expect("changed load");
        assert_ne!(changed.data, first.data);
        let pixel = image::open(cached_path(&changed.data))
            .expect("open render")
            .to_rgb8()
            .get_pixel(0, 0)
            .0;
        for (actual, expected) in pixel.into_iter().zip([200u8, 100, 50]) {
            assert!(actual.abs_diff(expected) <= 3, "{pixel:?}");
        }

        std::fs::remove_file(cached_path(&changed.data)).expect("drop render");
        let rendered_again =
            load_image_with(file, 0, ProfilePolicy::Apply, &DecodeTicket::viewer(None))
                .expect("render again");
        assert_eq!(rendered_again.data, changed.data);
        assert!(cached_path(&rendered_again.data).exists());
    }

    #[test]
    fn a_file_replaced_unseen_with_the_same_size_and_time_is_rendered_again() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("scan.tiff");
        write_flat_tiff(&path, [10, 20, 30]);
        let file = path.to_str().expect("path to str");
        let load = || {
            load_image_with(file, 0, ProfilePolicy::Apply, &DecodeTicket::viewer(None))
                .expect("load")
        };
        let first = load();

        replace_keeping_size_and_time(&path, |path| {
            let staged = path.with_extension("staged.tiff");
            write_flat_tiff(&staged, [200, 100, 50]);
            std::fs::rename(&staged, path).expect("replace");
        });

        assert_ne!(load().data, first.data);
    }

    #[test]
    fn a_repeated_rotation_reuses_the_published_render() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("turn.tiff");
        let length = write_flat_tiff(&path, [10, 20, 30]);
        let file = path.to_str().expect("path to str");
        let quarter = || ViewTransform {
            rotation: 90,
            flip_horizontal: false,
            flip_vertical: false,
            invert: false,
            straighten_degrees: 0.0,
        };

        let turn = || {
            transform_image_sync(
                file,
                quarter(),
                0,
                ProfilePolicy::Apply,
                &DecodeTicket::viewer(None),
            )
        };
        let first = turn().expect("first turn");
        assert_eq!((first.width, first.height), (48, 64));
        replace_keeping_size_and_time(&path, |path| {
            std::fs::write(path, vec![0u8; usize::try_from(length).expect("length")])
                .expect("garble");
        });
        let reused = turn().expect("reused turn");
        assert_eq!(reused.data, first.data);

        crate::content_epochs::mark_changed([&path]);
        assert!(
            turn().is_err(),
            "after an edit the frame must be decoded again"
        );
    }

    fn stopped_ticket() -> (crate::commands::cancel::CancelSignal, DecodeTicket) {
        let stop = crate::commands::cancel::CancelSignal::new();
        let ticket = DecodeTicket::viewer(Some(stop.clone()));
        (stop, ticket)
    }

    /// The source is unreadable, so a decode attempt would not yield `Cancelled`.
    #[test]
    fn a_cancelled_load_decodes_nothing() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("garbled.tiff");
        std::fs::write(&path, [0u8; 4096]).expect("write garbage");
        let file = path.to_str().expect("path to str").to_string();

        let (stop, ticket) = stopped_ticket();
        stop.cancel();
        let early = load_image_with(&file, 0, ProfilePolicy::Apply, &ticket);
        assert_eq!(
            early.map_err(|e| e.code()).err(),
            Some(ErrorCode::Cancelled)
        );

        let held = acquire_memory_blocking(&VIEWER_MEMORY, VIEWER_MEMORY_BUDGET_MIB)
            .expect("hold viewer budget");
        let (stop, ticket) = stopped_ticket();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = sender.send(load_image_with(&file, 0, ProfilePolicy::Apply, &ticket));
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        stop.cancel();
        let late = receiver.recv_timeout(std::time::Duration::from_secs(20));
        drop(held);
        let late = late.expect("cancelled load kept waiting for the budget");
        assert_eq!(late.map_err(|e| e.code()).err(), Some(ErrorCode::Cancelled));
    }

    /// The preheat never finishes, standing in for a decode stuck on a slow disk.
    #[test]
    fn a_stuck_preheat_is_bounded_by_the_timeout_and_the_cancellation() {
        let stuck = || Some(tauri::async_runtime::spawn(std::future::pending()));
        let path = "C:\\preheated.jpg".to_string();

        let timed_out = tauri::async_runtime::block_on(load_shown_image(
            path.clone(),
            stuck(),
            DecodeTicket::viewer(None),
            std::time::Duration::from_millis(50),
        ));
        assert_eq!(
            timed_out.map_err(|e| e.code()).err(),
            Some(ErrorCode::ImageLoadTimeout)
        );

        let stop = crate::commands::cancel::CancelSignal::new();
        stop.cancel();
        let cancelled = tauri::async_runtime::block_on(load_shown_image(
            path,
            stuck(),
            DecodeTicket::viewer(Some(stop)),
            std::time::Duration::from_secs(60),
        ));
        assert_eq!(
            cancelled.map_err(|e| e.code()).err(),
            Some(ErrorCode::Cancelled)
        );
    }

    #[test]
    fn a_rebuild_replaces_a_ready_render_with_broken_bytes() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("shown.tiff");
        write_flat_tiff(&path, [255, 255, 255]);
        let file = path.to_str().expect("path to str");
        let load = |rebuild| {
            let ticket = DecodeTicket {
                rebuild,
                ..DecodeTicket::viewer(None)
            };
            let shown =
                load_image_with(file, 0, ProfilePolicy::Apply, &ticket).expect("load frame");
            cached_path(&shown.data)
        };

        let render = load(false);
        let length = std::fs::metadata(&render).expect("render metadata").len();
        let zeros = vec![0u8; usize::try_from(length).expect("length")];
        std::fs::write(&render, zeros).expect("break render");
        assert_eq!(load(false), render);
        assert!(image::open(&render).is_err());

        assert_eq!(load(true), render);
        assert!(image::open(&render).is_ok());
    }

    #[test]
    fn a_preheat_of_a_replaced_file_is_not_shown() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("opened.tiff");
        let file = path.to_str().expect("path to str").to_string();
        let shown_color = |preheated: Preheated| {
            let shown = tauri::async_runtime::block_on(load_shown_image(
                file.clone(),
                Some(tauri::async_runtime::spawn(async { preheated })),
                DecodeTicket::viewer(None),
                LOAD_IMAGE_TIMEOUT,
            ))
            .expect("load");
            let rendered = image::open(cached_path(&shown.data)).expect("decode render");
            rendered.to_rgb8().get_pixel(0, 0).0
        };

        std::fs::write(&path, b"not finished yet").expect("write partial file");
        let failed = Preheated::load(&file);
        assert!(failed.result.is_err());
        write_flat_tiff(&path, [255, 255, 255]);
        assert_eq!(shown_color(failed), [255, 255, 255]);

        let white = Preheated::load(&file);
        write_flat_tiff(&path, [0, 0, 0]);
        crate::content_epochs::mark_changed([&path]);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|file| file.set_modified(std::time::UNIX_EPOCH))
            .expect("set mtime");
        assert_eq!(shown_color(white), [0, 0, 0]);
    }

    #[test]
    fn a_cancelled_wait_leaves_the_budget_queue() {
        let budget = Arc::new(tokio::sync::Semaphore::new(10));
        let held = acquire_memory_blocking(&budget, 6).expect("hold part of the budget");

        let stop = crate::commands::cancel::CancelSignal::new();
        let large = {
            let (budget, stop) = (Arc::clone(&budget), stop.clone());
            std::thread::spawn(move || acquire_memory_until_cancelled(&budget, 8, &stop).map(drop))
        };
        std::thread::sleep(std::time::Duration::from_millis(100));
        let (sender, receiver) = std::sync::mpsc::channel();
        {
            let budget = Arc::clone(&budget);
            std::thread::spawn(move || {
                let _ = sender.send(acquire_memory_blocking(&budget, 2).map(drop));
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
        stop.cancel();

        let small = receiver.recv_timeout(std::time::Duration::from_secs(20));
        drop(held);
        assert!(
            matches!(small, Ok(Ok(()))),
            "the small request waited behind the cancelled large one"
        );
        assert_eq!(
            large
                .join()
                .expect("join large")
                .map_err(|e| e.code())
                .err(),
            Some(ErrorCode::Cancelled)
        );
    }

    #[test]
    fn a_heavy_svg_pays_for_its_canvas() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("heavy.svg");
        let padding = " ".repeat(3 * 1024 * 1024);
        std::fs::write(
            &path,
            format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="8192" height="1024">{padding}</svg>"#
            ),
        )
        .expect("write svg");
        let file = path.to_str().expect("path to str");
        let load = |ticket: &DecodeTicket| {
            load_image_with(file, 0, ProfilePolicy::Apply, ticket).map(|data| data.width)
        };
        let prefetch =
            |paid| DecodeTicket::prefetch(paid, crate::commands::cancel::CancelSignal::new());

        let held = acquire_memory_blocking(&PREFETCH_MEMORY, PREFETCH_MEMORY_BUDGET_MIB)
            .expect("hold prefetch budget");
        assert!(
            load(&prefetch(16)).is_err(),
            "the canvas needs 32 MiB, half of which nobody paid for"
        );
        assert_eq!(load(&prefetch(32)).ok(), Some(8192));
        drop(held);
    }

    #[test]
    fn the_shown_frame_does_not_wait_for_background_decodes() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("shown.tiff");
        write_flat_tiff(&path, [40, 50, 60]);
        let file = path.to_str().expect("path to str").to_string();

        let prefetch = acquire_memory_blocking(&PREFETCH_MEMORY, PREFETCH_MEMORY_BUDGET_MIB)
            .expect("hold prefetch budget");
        let slots = acquire_memory_blocking(
            &BACKGROUND_DECODE_SLOTS,
            u32::try_from(crate::utils::half_of_cores()).expect("slot count"),
        )
        .expect("hold background slots");
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = sender.send(load_image_with(
                &file,
                0,
                ProfilePolicy::Apply,
                &DecodeTicket::viewer(None),
            ));
        });
        let shown = receiver.recv_timeout(std::time::Duration::from_secs(20));
        drop((prefetch, slots));

        let shown = shown.expect("shown frame waited for background work");
        assert_eq!(
            shown.map(|data| (data.width, data.height)).ok(),
            Some((64, 48))
        );
    }

    #[test]
    fn cleanup_never_leaves_a_descriptor_without_its_frame() {
        let orphan = rendered_cache_path(hash_key("cleanup:orphan"), DESCRIPTOR_EXT);
        std::fs::write(&orphan, b"{}").expect("write orphan");

        let expired_key = hash_key("cleanup:expired");
        let expired = rendered_cache_path(expired_key, "jpg");
        let expired_descriptor = rendered_cache_path(expired_key, DESCRIPTOR_EXT);
        std::fs::write(&expired, b"frame").expect("write frame");
        std::fs::write(&expired_descriptor, b"{}").expect("write descriptor");
        let two_hours_ago =
            std::time::SystemTime::now() - std::time::Duration::from_secs(2 * CACHE_TTL_SECS);
        std::fs::File::options()
            .write(true)
            .open(&expired)
            .and_then(|file| file.set_modified(two_hours_ago))
            .expect("age frame");

        cleanup_rendered_cache().expect("cleanup");

        assert!(!orphan.exists());
        assert!(!expired.exists());
        assert!(!expired_descriptor.exists());
    }

    /// The sibling is old, so as a frame it would count as expired.
    #[test]
    fn cleanup_leaves_a_write_in_progress_alone() {
        let frame = rendered_cache_path(hash_key("cleanup:in-progress"), "png");
        let sibling = crate::atomic_write::create_temp_sibling(
            &frame,
            crate::atomic_write::TempExtension::Service,
            crate::atomic_write::TempRole::Scratch,
        )
        .expect("create sibling");
        std::fs::File::options()
            .write(true)
            .open(&sibling)
            .and_then(|file| {
                file.set_modified(
                    std::time::SystemTime::now()
                        - std::time::Duration::from_secs(2 * CACHE_TTL_SECS),
                )
            })
            .expect("age sibling");

        cleanup_rendered_cache().expect("cleanup");

        assert!(sibling.exists(), "a write in progress must stay");
        std::fs::remove_file(&sibling).expect("remove sibling");
    }

    #[test]
    fn rendered_cache_path_format() {
        let key: u64 = 0xDEAD_BEEF;
        let path = rendered_cache_path(key, "jpg");
        let filename = path.file_name().unwrap().to_string_lossy();
        assert!(filename.ends_with(".jpg"));
        assert!(filename.contains(&format!("{:016x}", key)));
    }

    fn solid_frame(color: [u8; 4]) -> Arc<DynamicImage> {
        Arc::new(DynamicImage::ImageRgba8(ImageBuffer::from_pixel(
            2,
            2,
            Rgba(color),
        )))
    }

    #[test]
    fn frame_cache_answers_only_for_the_same_file_version() {
        let mut cache = SamplingFrames::new(MAX_CACHED_BYTES);
        let path = "test://cache/version";
        cache.store(path, 0, "size:1".to_string(), solid_frame([1, 2, 3, 255]));

        assert!(cache.get(path, 0, "size:1").is_some());
        assert!(
            cache.get(path, 0, "size:2").is_none(),
            "an overwritten file must not serve the color of the previous version"
        );

        cache.store(path, 0, "size:2".to_string(), solid_frame([4, 5, 6, 255]));
        assert!(
            cache.get(path, 0, "size:1").is_none(),
            "the stale version must be evicted, not kept alongside"
        );
    }

    #[test]
    fn frame_cache_holds_more_than_one_file() {
        let mut cache = SamplingFrames::new(MAX_CACHED_BYTES);
        let first = "test://cache/first";
        let second = "test://cache/second";
        cache.store(first, 0, "sig".to_string(), solid_frame([9, 9, 9, 255]));
        cache.store(second, 0, "sig".to_string(), solid_frame([8, 8, 8, 255]));

        assert!(
            cache.get(first, 0, "sig").is_some(),
            "paging back and forth must not decode the neighboring file again"
        );
        assert!(cache.get(second, 0, "sig").is_some());
    }

    #[test]
    fn a_decode_that_outlives_its_session_is_not_kept() {
        let mut cache = SamplingFrames::new(MAX_CACHED_BYTES);
        let path = "test://closed-eyedropper";
        let decoded = |cache: &mut SamplingFrames, session| {
            let image = solid_frame([1, 2, 3, 255]);
            cache.store_in_session(session, path, 0, "sig".to_string(), image);
            cache.get(path, 0, "sig").is_some()
        };

        let session = cache.session;
        cache.release();
        assert!(!decoded(&mut cache, session));

        let session = cache.session;
        assert!(decoded(&mut cache, session));
    }

    /// A 16-bit frame of the same area weighs twice as much and evicts a neighbor that an RGBA8
    /// frame would leave.
    #[test]
    fn frame_cache_counts_the_live_bytes_of_each_frame() {
        let mut cache = SamplingFrames::new(48);
        cache.store(
            "test://first",
            0,
            "sig".to_string(),
            solid_frame([1, 1, 1, 255]),
        );
        cache.store(
            "test://second",
            0,
            "sig".to_string(),
            solid_frame([2, 2, 2, 255]),
        );
        assert!(cache.get("test://first", 0, "sig").is_some());

        let deep = DynamicImage::ImageRgba16(ImageBuffer::from_pixel(2, 2, Rgba([3u16; 4])));
        cache.store("test://deep", 0, "sig".to_string(), Arc::new(deep));

        assert!(cache.get("test://second", 0, "sig").is_none());
        assert!(cache.get("test://first", 0, "sig").is_some());
        assert!(cache.get("test://deep", 0, "sig").is_some());
    }

    #[test]
    fn the_sampled_frame_stays_above_the_budget_until_release() {
        let mut cache = SamplingFrames::new(8);
        cache.store(
            "test://large",
            0,
            "sig".to_string(),
            solid_frame([5, 5, 5, 255]),
        );
        assert!(cache.get("test://large", 0, "sig").is_some());

        cache.store(
            "test://next",
            0,
            "sig".to_string(),
            solid_frame([6, 6, 6, 255]),
        );
        assert!(cache.get("test://large", 0, "sig").is_none());
        assert!(cache.get("test://next", 0, "sig").is_some());

        cache.release();
        assert!(cache.get("test://next", 0, "sig").is_none());
    }

    #[test]
    fn a_cancelled_sampling_request_decodes_nothing() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("garbled.tiff");
        std::fs::write(&path, [0u8; 4096]).expect("write garbage");
        let file = path.to_str().expect("path to str");

        let (stop, ticket) = stopped_ticket();
        stop.cancel();
        let sampled = get_pixel_color_sync(file, 0, 0, 0, &ticket);

        assert_eq!(
            sampled.map_err(|e| e.code()).err(),
            Some(ErrorCode::Cancelled)
        );
    }

    #[test]
    fn pixel_color_keeps_channels_under_zero_alpha() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("transparent.png");
        let mut img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::new(2, 1);
        img.put_pixel(0, 0, Rgba([74, 123, 200, 0]));
        img.put_pixel(1, 0, Rgba([10, 20, 30, 255]));
        DynamicImage::ImageRgba8(img)
            .save(&path)
            .expect("write png");

        let file = path.to_str().expect("path to str");
        // Background removal edits only alpha; the UI decides what counts as "transparent".
        assert_eq!(
            get_pixel_color_sync(file, 0, 0, 0, &DecodeTicket::viewer(None))
                .expect("sample transparent"),
            [74, 123, 200, 0]
        );
        assert_eq!(
            get_pixel_color_sync(file, 1, 0, 0, &DecodeTicket::viewer(None))
                .expect("sample opaque"),
            [10, 20, 30, 255]
        );
        assert!(
            get_pixel_color_sync(file, 2, 0, 0, &DecodeTicket::viewer(None)).is_err(),
            "the point is outside the frame"
        );
    }

    #[test]
    fn viewer_frame_matches_the_dimensions_reported_to_the_frontend() {
        // Formats on both sides of the fork: the WebView renders png, tiff and bmp arrive recoded.
        let dir = tempfile::tempdir().expect("create tempdir");
        for ext in ["png", "tiff", "bmp"] {
            let path = dir.path().join(format!("frame.{ext}"));
            let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
                ImageBuffer::from_pixel(5, 3, Rgba([12, 34, 56, 255]));
            DynamicImage::ImageRgba8(img)
                .save(&path)
                .unwrap_or_else(|e| panic!("write {ext}: {e}"));

            let file = path.to_str().expect("path to str");
            let reported = load_image_sync(file).unwrap_or_else(|e| panic!("load {ext}: {e}"));
            let frame = viewer_frame(file, 0, None).unwrap_or_else(|e| panic!("frame {ext}: {e}"));

            assert_eq!(
                (reported.width, reported.height),
                (frame.width(), frame.height()),
                "{ext}: the eyedropper frame dimensions differ from the displayed ones"
            );
        }
    }

    /// A 40×20 JPEG with orientation 6, which the WebView shows as 20×40.
    fn write_turned_jpeg(path: &Path) {
        let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        exif.extend_from_slice(&1u16.to_le_bytes());
        exif.extend_from_slice(&0x0112u16.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&[6, 0, 0, 0]);
        exif.extend_from_slice(&0u32.to_le_bytes());
        let file = std::fs::File::create(path).expect("create jpeg");
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(file, 95);
        encoder.set_exif_metadata(exif).expect("set exif");
        let frame = image::RgbImage::from_pixel(40, 20, image::Rgb([1, 2, 3]));
        encoder
            .write_image(frame.as_raw(), 40, 20, image::ExtendedColorType::Rgb8)
            .expect("encode jpeg");
    }

    /// An uncompressed 40×20 gray TIFF with orientation 6, shown as 20×40. The left half of the
    /// file is 10 and the right half 200, so the shown frame is 10 on top and 200 below.
    fn write_turned_tiff(path: &Path) {
        const WIDTH: u32 = 40;
        const HEIGHT: u32 = 20;
        let entries: [(u16, u16, u32); 10] = [
            (256, 3, WIDTH),
            (257, 3, HEIGHT),
            (258, 3, 8),
            (259, 3, 1),
            (262, 3, 1),
            (273, 4, 8 + 2 + 10 * 12 + 4),
            (274, 3, 6),
            (277, 3, 1),
            (278, 3, HEIGHT),
            (279, 4, WIDTH * HEIGHT),
        ];
        let mut bytes = b"II*\0".to_vec();
        bytes.extend_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&10u16.to_le_bytes());
        for (tag, kind, value) in entries {
            bytes.extend_from_slice(&tag.to_le_bytes());
            bytes.extend_from_slice(&kind.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        for _ in 0..HEIGHT {
            bytes.extend((0..WIDTH).map(|x| if x < WIDTH / 2 { 10u8 } else { 200 }));
        }
        std::fs::write(path, bytes).expect("write tiff");
    }

    #[test]
    fn a_turned_tiff_is_cropped_in_the_geometry_it_is_shown_in() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("turned.tiff");
        write_turned_tiff(&path);
        let file = path.to_str().expect("path to str");

        let shown = load_image_sync(file).expect("load");
        assert_eq!((shown.width, shown.height), (20, 40));

        let saved =
            crop_image_sync(file, region(0, 20, 20, 20), untransformed(), None, 0).expect("crop");

        let cropped = image::open(&saved).expect("reopen").to_luma8();
        assert_eq!(cropped.dimensions(), (20, 20));
        assert!(cropped.pixels().all(|pixel| pixel.0 == [200]));
    }

    /// A TIFF directory with one `JpegInterchangeFormat` pair and no sensor data. The 1200×800
    /// preview is shown as is.
    fn write_preview_raw(path: &Path) {
        write_raw_with_preview(path, 1200, 800);
    }

    fn write_raw_with_preview(path: &Path, width: u32, height: u32) {
        let mut preview = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            width,
            height,
            image::Rgb([9, 8, 7]),
        ))
        .write_to(&mut std::io::Cursor::new(&mut preview), ImageFormat::Jpeg)
        .expect("encode preview");
        let offset: u32 = 8 + 2 + 2 * 12 + 4;
        let mut bytes = b"II*\0".to_vec();
        bytes.extend_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        let length = u32::try_from(preview.len()).expect("preview length");
        for (tag, value) in [(0x0201u16, offset), (0x0202, length)] {
            bytes.extend_from_slice(&tag.to_le_bytes());
            bytes.extend_from_slice(&4u16.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&preview);
        std::fs::write(path, bytes).expect("write raw");
    }

    #[test]
    fn the_first_animation_frame_held_still_is_rendered() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let gif = dir.path().join("animated.gif");
        write_two_frame_gif(&gif);
        let file = gif.to_str().expect("path to str");
        let ticket = DecodeTicket::prepaid();

        let playing = load_image_with(file, 0, ProfilePolicy::Apply, &ticket).expect("play");
        let route = FrameRoute::still(file, 0).expect("still route");
        let still = load_image_routed(file, 0, ProfilePolicy::Apply, &ticket, Some(route))
            .expect("still frame");

        assert_eq!(playing.data, format!("asset:{file}"));
        assert_eq!(route, FrameRoute::Page(0));
        let rendered = image::open(cached_path(&still.data)).expect("decode still");
        assert_eq!(rendered.to_rgba8().get_pixel(0, 0).0, [200, 0, 0, 255]);
    }

    #[test]
    fn an_animation_under_a_foreign_name_plays_again_after_its_first_frame_was_held() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("animated.tif");
        write_two_frame_gif(&path);
        let file = path.to_str().expect("path to str");
        let ticket = DecodeTicket::prepaid();

        let route = FrameRoute::still(file, 0).expect("still route");
        let still = load_image_routed(file, 0, ProfilePolicy::Apply, &ticket, Some(route))
            .expect("still frame");
        let held_again = load_image_routed(file, 0, ProfilePolicy::Apply, &ticket, Some(route))
            .expect("still frame again");
        let playing = load_image_with(file, 0, ProfilePolicy::Apply, &ticket).expect("play");

        assert_eq!(held_again.data, still.data);
        assert_eq!(playing.data, format!("asset:{file}"));
        assert!(matches!(prefetch_step(file), PrefetchStep::Decode(..)));
    }

    /// A preview below the usable side is not shown, so its size must not set the decode budget.
    #[test]
    fn the_decode_budget_of_a_raw_follows_the_frame_it_shows() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let usable = dir.path().join("usable.nef");
        write_preview_raw(&usable);
        let small = dir.path().join("small.nef");
        write_raw_with_preview(&small, 300, 200);

        assert_eq!(
            decoded_dimensions(usable.to_str().expect("path to str"), 0),
            Some((1200, 800))
        );
        assert_ne!(
            decoded_dimensions(small.to_str().expect("path to str"), 0),
            Some((300, 200))
        );
    }

    /// A GIF of two 6×4 frames of different colors.
    fn write_two_frame_gif(path: &Path) {
        let frames = [[200u8, 0, 0, 255], [0, 0, 200, 255]]
            .map(|color| image::Frame::new(ImageBuffer::from_pixel(6, 4, Rgba(color))));
        let file = std::fs::File::create(path).expect("create gif");
        image::codecs::gif::GifEncoder::new(file)
            .encode_frames(frames)
            .expect("write gif");
    }

    #[test]
    fn viewer_frame_follows_every_shown_route() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let turned = dir.path().join("turned.jpg");
        write_turned_jpeg(&turned);
        let turned_tiff = dir.path().join("turned.tiff");
        write_turned_tiff(&turned_tiff);
        let raw = dir.path().join("preview.nef");
        write_preview_raw(&raw);
        let gif = dir.path().join("animated.gif");
        write_two_frame_gif(&gif);

        for (file, frame, expected) in [
            (&turned, 0, (20, 40)),
            (&turned_tiff, 0, (20, 40)),
            (&raw, 0, (1200, 800)),
            (&gif, 1, (6, 4)),
        ] {
            let name = file.display();
            let file = file.to_str().expect("path to str");
            let reported =
                load_image_with(file, frame, ProfilePolicy::Apply, &DecodeTicket::prepaid())
                    .unwrap_or_else(|e| panic!("load {name}: {e}"));
            let pixels =
                viewer_frame(file, frame, None).unwrap_or_else(|e| panic!("frame {name}: {e}"));

            assert_eq!((reported.width, reported.height), expected, "{name}");
            assert_eq!((pixels.width(), pixels.height()), expected, "{name}");
        }

        let second = viewer_frame(gif.to_str().expect("path to str"), 1, None)
            .expect("second frame")
            .to_rgba8();
        assert_eq!(second.get_pixel(0, 0).0, [0, 0, 200, 255]);
    }

    #[cfg(windows)]
    #[test]
    fn an_oversized_tiff_is_sampled_as_shown() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("scan.tiff");
        DynamicImage::ImageLuma8(ImageBuffer::from_pixel(
            MAX_IMAGE_DIMENSIONS + 16,
            8,
            image::Luma([90u8]),
        ))
        .save(&path)
        .expect("write tiff");

        let file = path.to_str().expect("path to str");
        let reported = load_image_sync(file).expect("load");
        let reused = load_image_sync(file).expect("reused load");
        let pixels = viewer_frame(file, 0, None).expect("frame");

        assert_eq!(reused.data, reported.data);
        assert!(reported.downscaled && reused.downscaled);
        assert_eq!(reported.width, MAX_IMAGE_DIMENSIONS);
        assert_eq!(
            (reported.width, reported.height),
            (pixels.width(), pixels.height())
        );
    }

    /// The system JPEG codec scales 40000 to 20000 at its closest step, above the side limit.
    #[cfg(windows)]
    #[test]
    fn an_oversized_jpeg_is_shown_within_the_side_limit() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("panorama.jpg");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(
            40_000,
            24,
            image::Rgb([90u8, 1, 2]),
        ))
        .save(&path)
        .expect("write jpeg");

        let reported = load_image_sync(path.to_str().expect("path to str")).expect("load");

        assert_eq!(reported.width, MAX_IMAGE_DIMENSIONS);
        assert!(reported.downscaled);
    }

    #[test]
    fn svg_viewer_frame_matches_the_dimensions_reported_to_the_frontend() {
        let dir = tempfile::tempdir().expect("create tempdir");
        for (name, width, height, expected) in [
            ("fractional", "10.6", "5.4", (10, 5)),
            ("at_limit", "16384", "2", (MAX_IMAGE_DIMENSIONS, 2)),
            ("beyond_limit", "40000", "20", (MAX_IMAGE_DIMENSIONS, 8)),
            ("below_a_pixel", "0.5", "20", (1, 20)),
        ] {
            let path = dir.path().join(format!("{name}.svg"));
            std::fs::write(
                &path,
                format!(
                    r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}"></svg>"#
                ),
            )
            .expect("write svg");

            let file = path.to_str().expect("path to str");
            let reported = load_image_sync(file).unwrap_or_else(|e| panic!("load {name}: {e}"));
            let frame = viewer_frame(file, 0, None).unwrap_or_else(|e| panic!("frame {name}: {e}"));

            assert_eq!((reported.width, reported.height), expected, "{name}");
            assert_eq!((frame.width(), frame.height()), expected, "{name}");
            assert_eq!(decoded_dimensions(file, 0), Some(expected), "{name}");
        }
    }

    /// A comment pads the file past the vector limit. The XML is garbled before the second
    /// request, so a reused raster proves it was not parsed again.
    #[test]
    fn a_heavy_svg_raster_is_reused_until_the_content_changes() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("heavy.svg");
        let padding = "x".repeat(3 * 1024 * 1024);
        std::fs::write(
            &path,
            format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><!--{padding}--><rect width="8" height="4" fill="red"/></svg>"#
            ),
        )
        .expect("write svg");
        let file = path.to_str().expect("path to str");

        let first = load_image_sync(file).expect("first load");
        assert_eq!(
            (
                first.width,
                first.height,
                first.vector,
                first.format.as_str()
            ),
            (8, 4, false, "svg")
        );
        replace_keeping_size_and_time(&path, |path| {
            let length = std::fs::metadata(path).expect("metadata").len();
            std::fs::write(path, vec![b'?'; usize::try_from(length).expect("length")])
                .expect("garble");
        });
        let reused = load_image_sync(file).expect("reused load");
        assert_eq!(reused.data, first.data);
        assert_eq!(
            (
                reused.width,
                reused.height,
                reused.vector,
                reused.format.as_str()
            ),
            (8, 4, false, "svg")
        );

        crate::content_epochs::mark_changed([&path]);
        assert!(
            load_image_sync(file).is_err(),
            "after an edit the XML must be parsed again"
        );
    }

    /// The fill color arrives as in the file, without tiny-skia's premultiplied alpha.
    #[test]
    fn svg_viewer_frame_keeps_transparency_and_colour() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("shape.svg");
        std::fs::write(
            &path,
            br##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4">
  <rect x="2" y="1" width="4" height="2" fill="#0c2238" fill-opacity="0.5"/>
</svg>"##,
        )
        .expect("write svg");

        let frame = viewer_frame(path.to_str().expect("path to str"), 0, None)
            .expect("svg frame")
            .to_rgba8();

        assert_eq!(frame.get_pixel(0, 0).0, [0, 0, 0, 0]);
        let [red, green, blue, alpha] = frame.get_pixel(3, 2).0;
        assert_eq!(alpha, 128);
        for (actual, expected) in [(red, 12), (green, 34), (blue, 56)] {
            assert!(
                actual.abs_diff(expected) <= 1,
                "{:?}",
                frame.get_pixel(3, 2)
            );
        }
    }

    #[test]
    fn pixel_rewrites_read_an_svg_as_the_viewer_shows_it() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("shape.svg");
        std::fs::write(
            &path,
            br##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4">
  <rect x="2" y="1" width="4" height="2" fill="#0c2238"/>
</svg>"##,
        )
        .expect("write svg");
        let file = path.to_str().expect("path to str");

        let rewritten = decode_oriented(file).expect("svg pixels").to_rgba8();

        assert_eq!(
            rewritten,
            viewer_frame(file, 0, None).expect("svg frame").to_rgba8()
        );
    }

    #[test]
    fn pixel_color_follows_the_frame_the_viewer_shows() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("frame.png");
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(3, 3, Rgba([7, 8, 9, 255]));
        DynamicImage::ImageRgba8(img)
            .save(&path)
            .expect("write png");

        let file = path.to_str().expect("path to str");
        let frame = viewer_frame(file, 0, None).expect("viewer frame");
        assert_eq!((frame.width(), frame.height()), (3, 3));
        assert_eq!(
            get_pixel_color_sync(file, 2, 2, 0, &DecodeTicket::viewer(None)).expect("sample"),
            [7, 8, 9, 255]
        );
    }

    #[test]
    fn prefetch_footprint_follows_the_header_not_the_file_size() {
        let dir = tempfile::tempdir().expect("create tempdir");

        let tiff = dir.path().join("flat.tiff");
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(
            4096,
            2048,
            image::Rgb([10u8, 20, 30]),
        ))
        .save(&tiff)
        .expect("write tiff");
        assert_eq!(prefetch_plan(tiff.to_str().expect("path to str")).1, 32);

        let png = dir.path().join("flat.png");
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(
            4096,
            2048,
            Rgba([10u8, 20, 30, 255]),
        ))
        .save(&png)
        .expect("write png");
        assert_eq!(
            prefetch_plan(png.to_str().expect("path to str")).1,
            1,
            "the WebView displays the PNG, Rust reads only the header"
        );
    }

    /// The garbled file keeps size and time, so only a ready-render check avoids the decode.
    #[test]
    fn prefetch_hands_out_a_ready_render_before_reading_the_header() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("ready.tiff");
        let length = write_flat_tiff(&path, [70, 80, 90]);
        let file = path.to_str().expect("path to str");

        let shown = load_image_with(file, 0, ProfilePolicy::Apply, &DecodeTicket::viewer(None))
            .expect("render frame");
        replace_keeping_size_and_time(&path, |path| {
            std::fs::write(path, vec![0u8; usize::try_from(length).expect("length")])
                .expect("garble");
        });

        match prefetch_step(file) {
            PrefetchStep::Ready(ready) => assert_eq!(ready.data, shown.data),
            PrefetchStep::Decode(..) => panic!("a ready frame went to decode"),
        }
    }
}
