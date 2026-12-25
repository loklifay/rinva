//! Duplicate search as a cascade: the costlier a stage, the fewer files reach it.
//!
//! 1. File size: a unique size is never read.
//! 2. Exact content hash, streamed.
//! 3. Perceptual hash for files outside exact groups, from a downscaled decode.
//! 4. Full decode of zero-distance candidates, separating one raster from two photos.

use crate::commands::cancel::BatchCancelState;
use crate::commands::file_ops::with_sidecar_names;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::{FileEditSet, FileRevision, OwnEdits, same_file};
use crate::models::settings::DuplicateHashMethod;
use crate::utils::{ext_of, is_raw_format, is_supported_extension};
use image::DynamicImage;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::Emitter;
use xxhash_rust::xxh3::Xxh3;

/// Side of the perceptual hash matrix: the DCT runs over 32×32 luma values and its top-left 16×16
/// corner goes into the hash, 256 bits per frame.
const HASH_SIDE: u32 = 16;

/// Decode target side; the margin over 32 keeps low frequencies equal to a full-size decode's.
const HASH_DECODE_TARGET: u32 = 512;

/// Maximum aspect ratio difference for one photo; the hash squares the frame and ignores shape.
const ASPECT_TOLERANCE: f64 = 0.1;

const PROGRESS_STRIDE: u32 = 20;

static DUPLICATE_THREAD_POOL: LazyLock<CommandResult<rayon::ThreadPool>> = LazyLock::new(|| {
    rayon::ThreadPoolBuilder::new()
        .num_threads(crate::utils::half_of_cores())
        .build()
        .context("Failed to create duplicate scan thread pool")
});

/// Side of the luma matrix the DCT runs over: twice the hash side. The high frequencies are part
/// of the transform and are discarded afterwards.
const DCT_SIDE: usize = HASH_SIDE as usize * 2;

/// DCT-II cosines: `COSINES[k * DCT_SIDE + n] = cos(pi/N * (n + 0.5) * k)`. Direct convolution on
/// 32×32 is cheap enough to skip an FFT library.
static DCT_COSINES: LazyLock<Vec<f32>> = LazyLock::new(|| {
    let n = DCT_SIDE as f32;
    let mut table = Vec::with_capacity(DCT_SIDE * DCT_SIDE);
    for k in 0..DCT_SIDE {
        for i in 0..DCT_SIDE {
            table.push((std::f32::consts::PI / n * (i as f32 + 0.5) * k as f32).cos());
        }
    }
    table
});

/// DCT-II along one axis for all rows of a `DCT_SIDE × DCT_SIDE` matrix.
fn dct_rows(input: &[f32], output: &mut [f32]) {
    let cosines = &*DCT_COSINES;
    for row in 0..DCT_SIDE {
        let source = &input[row * DCT_SIDE..(row + 1) * DCT_SIDE];
        for k in 0..DCT_SIDE {
            let basis = &cosines[k * DCT_SIDE..(k + 1) * DCT_SIDE];
            let mut sum = 0.0f32;
            for (value, cosine) in source.iter().zip(basis) {
                sum += value * cosine;
            }
            output[row * DCT_SIDE + k] = sum;
        }
    }
}

/// In-place transpose: the second DCT pass runs over columns, i.e. the rows of the transpose.
fn transpose_square(values: &mut [f32]) {
    for row in 0..DCT_SIDE {
        for column in (row + 1)..DCT_SIDE {
            values.swap(row * DCT_SIDE + column, column * DCT_SIDE + row);
        }
    }
}

/// Each coefficient of the 16×16 DCT corner is compared with the corner's median; the DC
/// component would skew a mean.
fn perceptual_hash_bits(image: &DynamicImage) -> Vec<u8> {
    let side = DCT_SIDE as u32;
    // Luma first, then downscale: the reverse order gives different low frequencies.
    let luma = DynamicImage::ImageLuma8(image.to_luma8())
        .resize_exact(side, side, image::imageops::FilterType::Lanczos3)
        .into_luma8();

    let mut values: Vec<f32> = luma.iter().map(|&pixel| f32::from(pixel)).collect();
    let mut scratch = vec![0.0f32; values.len()];

    dct_rows(&values, &mut scratch);
    transpose_square(&mut scratch);
    dct_rows(&scratch, &mut values);
    transpose_square(&mut values);

    let side_of_hash = HASH_SIDE as usize;
    let mut low: Vec<f32> = Vec::with_capacity(side_of_hash * side_of_hash);
    for row in 0..side_of_hash {
        low.extend_from_slice(&values[row * DCT_SIDE..row * DCT_SIDE + side_of_hash]);
    }

    let median = {
        let mut sorted = low.clone();
        let middle = sorted.len() / 2;
        sorted.select_nth_unstable_by(middle, |a, b| {
            a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal)
        });
        // Even length: the lower middle value is the maximum of the part left of `middle`.
        let upper = sorted[middle];
        let lower = sorted[..middle]
            .iter()
            .copied()
            .fold(f32::NEG_INFINITY, f32::max);
        (upper + lower) / 2.0
    };

    let mut bits = vec![0u8; low.len() / 8];
    for (index, value) in low.iter().enumerate() {
        if *value >= median {
            bits[index / 8] |= 1 << (index % 8);
        }
    }
    bits
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateImage {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified: u64,
    pub width: u32,
    pub height: u32,
    pub is_best: bool,
    /// Place in the group from the copy to keep (0) onwards. After a deletion the window keeps
    /// the surviving copy with the lowest rank.
    pub rank: u32,
    /// The version the scan compared, taken before reading. Deletion refuses any other.
    pub revision: FileRevision,
    /// Content generation ([`crate::content_epochs`]), which tells apart edits in place that keep
    /// size and time. A string, since it does not fit a JavaScript number.
    pub epoch: String,
    /// Deletion takes the sidecars along and refuses other versions of them too.
    pub sidecars: SidecarRevisions,
}

/// Files under both sidecar names of an image, `None` where there is none. A `<stem>.xmp` shared
/// with other images is included: it becomes the image's own once they are gone.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarRevisions {
    pub full_name: Option<FileRevision>,
    pub base_name: Option<FileRevision>,
}

impl SidecarRevisions {
    fn of(image: &str) -> CommandResult<Self> {
        let revision = |sidecar: &Path| {
            if sidecar.is_dir() {
                return Ok(None);
            }
            FileRevision::of_existing(sidecar)
        };
        Ok(Self {
            full_name: revision(&crate::xmp::sidecar_path(image))?,
            base_name: crate::xmp::base_sidecar_path(image)
                .map_or(Ok(None), |sidecar| revision(&sidecar))?,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub id: u32,
    pub images: Vec<DuplicateImage>,
    pub match_type: String,
    /// Measured similarity of the most distant pair in the group, not the settings threshold;
    /// the user decides what to delete by it.
    pub similarity: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateScan {
    pub groups: Vec<DuplicateGroup>,
    pub unread_folders: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub phase: String,
    pub current: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRequest {
    pub directory: String,
    pub include_subfolders: bool,
    pub hash_method: DuplicateHashMethod,
    pub similarity_threshold: u32,
    pub min_file_size: u64,
}

impl ScanRequest {
    fn use_exact(&self) -> bool {
        matches!(
            self.hash_method,
            DuplicateHashMethod::Exact | DuplicateHashMethod::Both
        )
    }

    fn use_perceptual(&self) -> bool {
        matches!(
            self.hash_method,
            DuplicateHashMethod::Perceptual | DuplicateHashMethod::Both
        )
    }
}

/// How the files of a group matched. Exact and pixel matches can be deleted without looking,
/// similarity cannot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MatchKind {
    /// File bytes match.
    Exact,
    /// Decoded pixels match: one raster in different containers.
    Pixels,
    /// The perceptual hash matches.
    Similar,
}

impl MatchKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Pixels => "pixels",
            Self::Similar => "similar",
        }
    }

    /// Identical content: there is no reason to keep the largest copy.
    fn prefers_smaller_file(self) -> bool {
        match self {
            Self::Exact | Self::Pixels => true,
            Self::Similar => false,
        }
    }
}

struct FileEntry {
    path: String,
    name: String,
    size: u64,
    modified: u64,
    revision: FileRevision,
    /// Taken before any content is read.
    epoch: u64,
}

impl FileEntry {
    fn is_scanned_version(&self, file: &std::fs::File) -> bool {
        FileRevision::of_file(file).is_ok_and(|current| current == self.revision)
    }

    fn is_unchanged(&self) -> bool {
        FileRevision::open(Path::new(&self.path)).is_ok_and(|file| self.is_scanned_version(&file))
    }

    /// The scanned version, held so that on Windows no process can replace or edit it meanwhile.
    /// `None` when it has changed or is open for writing elsewhere.
    fn hold(&self) -> Option<std::fs::File> {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            const FILE_SHARE_READ: u32 = 1;
            std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, FILE_SHARE_READ);
        }
        let file = options.open(&self.path).ok()?;
        self.is_scanned_version(&file).then_some(file)
    }
}

struct HashedImage {
    index: usize,
    hash: Vec<u8>,
    width: u32,
    height: u32,
}

#[tauri::command]
pub async fn scan_duplicates(
    app: tauri::AppHandle,
    cancel: tauri::State<'_, BatchCancelState>,
    request_id: u64,
    request: ScanRequest,
) -> CommandResult<DuplicateScan> {
    let guard = cancel.begin(request_id);
    let token = guard.token();

    crate::blocking::spawn(move || {
        let report = |phase: &str, current, total| emit_progress(&app, phase, current, total);
        scan_duplicates_sync(&report, &token, &request)
    })
    .await
    .context("Task failed")?
}

/// Receives the phase, the units done and their total.
type Progress<'a> = &'a (dyn Fn(&str, u32, u32) + Sync);

fn cancelled() -> CommandError {
    CommandError::new(ErrorCode::Cancelled, "Duplicate scan cancelled")
}

fn is_cancelled(token: &AtomicBool) -> bool {
    token.load(Ordering::Relaxed)
}

fn emit_progress(app: &tauri::AppHandle, phase: &str, current: u32, total: u32) {
    if let Err(e) = app.emit(
        "duplicate-progress",
        ScanProgress {
            phase: phase.to_string(),
            current,
            total,
        },
    ) {
        tracing::warn!("Failed to emit duplicate-progress: {}", e);
    }
}

fn scan_duplicates_sync(
    report: Progress<'_>,
    token: &AtomicBool,
    request: &ScanRequest,
) -> CommandResult<DuplicateScan> {
    report("scanning", 0, 0);

    let (files, unread_folders) = collect_image_files(request, token)?;
    if is_cancelled(token) {
        return Err(cancelled());
    }

    let pool = DUPLICATE_THREAD_POOL.as_ref().map_err(|e| e.clone())?;

    let mut groups = Vec::new();
    let mut grouped: HashSet<usize> = HashSet::new();

    if request.use_exact() {
        let exact = exact_groups(report, pool, token, &files)?;
        for indices in exact {
            if is_cancelled(token) {
                return Err(cancelled());
            }
            grouped.extend(indices.iter().copied());
            push_group(&mut groups, &files, &indices, MatchKind::Exact, 100);
        }
    }

    if request.use_perceptual() {
        let pending: Vec<usize> = (0..files.len()).filter(|i| !grouped.contains(i)).collect();
        let hashed = perceptual_hashes(report, pool, token, &files, &pending)?;
        if is_cancelled(token) {
            return Err(cancelled());
        }
        similar_groups(
            report,
            token,
            &files,
            &hashed,
            effective_threshold(request.similarity_threshold),
            &mut groups,
        )?;
    }

    if is_cancelled(token) {
        return Err(cancelled());
    }
    report("done", groups.len() as u32, groups.len() as u32);

    Ok(DuplicateScan {
        groups,
        unread_folders,
    })
}

/// Also returns the number of unreadable subfolders. An unreadable root is an error.
fn collect_image_files(
    request: &ScanRequest,
    token: &AtomicBool,
) -> CommandResult<(Vec<FileEntry>, u32)> {
    let mut files = Vec::new();
    let mut unread_folders = 0;

    if request.include_subfolders {
        for entry in walkdir::WalkDir::new(&request.directory) {
            if is_cancelled(token) {
                return Err(cancelled());
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) if error.depth() == 0 => {
                    return Err(std::io::Error::from(error)).context("Failed to read directory");
                }
                Err(error) => {
                    tracing::warn!("Duplicate scan skipped a folder: {error}");
                    unread_folders += 1;
                    continue;
                }
            };
            if entry.file_type().is_file()
                && let Some(file) = check_image_file(entry.path(), request.min_file_size)
            {
                files.push(file);
            }
        }
    } else {
        let entries = std::fs::read_dir(&request.directory).context("Failed to read directory")?;

        for entry in entries {
            let entry = entry.context("Failed to read directory")?;
            if is_cancelled(token) {
                return Err(cancelled());
            }
            // Not `Path::is_file`: it follows symlinks, so the target would be trashed.
            if entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
                && let Some(file) = check_image_file(&entry.path(), request.min_file_size)
            {
                files.push(file);
            }
        }
    }

    // Enumeration order is unspecified, but group representatives and membership depend on it.
    files.sort_by(|a, b| a.path.cmp(&b.path));

    crate::content_epochs::prefetch(files.iter().map(|file| Path::new(&file.path)));
    for file in &mut files {
        file.epoch = crate::content_epochs::current(Path::new(&file.path));
    }

    Ok((files, unread_folders))
}

fn check_image_file(path: &Path, min_file_size: u64) -> Option<FileEntry> {
    // All supported formats: whatever cannot be decoded simply gets no perceptual hash.
    if !is_supported_extension(&ext_of(path)) {
        return None;
    }

    let file = FileRevision::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if metadata.len() < min_file_size {
        return None;
    }

    Some(FileEntry {
        path: path.to_string_lossy().to_string(),
        name: path.file_name()?.to_str()?.to_string(),
        size: metadata.len(),
        modified: crate::utils::modified_unix_secs(&metadata),
        revision: FileRevision::of_file(&file).ok()?,
        epoch: 0,
    })
}

/// Indices of files that have at least one neighbor of the same size.
fn same_size_candidates(files: &[FileEntry]) -> Vec<usize> {
    let mut by_size: HashMap<u64, Vec<usize>> = HashMap::new();
    for (index, file) in files.iter().enumerate() {
        by_size.entry(file.size).or_default().push(index);
    }

    let mut candidates: Vec<usize> = by_size
        .into_values()
        .filter(|indices| indices.len() > 1)
        .flatten()
        .collect();
    candidates.sort_unstable();
    candidates
}

/// Runs `hash` over `indices` on `pool`; its first argument is a reusable buffer. `None` marks a
/// failed file and is logged unless the scan was cancelled.
fn hashing_stage<T: Send>(
    report: Progress<'_>,
    pool: &rayon::ThreadPool,
    token: &AtomicBool,
    files: &[FileEntry],
    indices: &[usize],
    kind: &str,
    hash: impl Fn(&mut Vec<u8>, &FileEntry) -> Option<T> + Sync,
) -> Vec<(usize, T)> {
    let total = indices.len() as u32;
    report("hashing", 0, total);

    let processed = AtomicU32::new(0);
    let failed = AtomicU32::new(0);
    let hashed = pool.install(|| {
        indices
            .par_iter()
            .map_init(Vec::new, |scratch, &index| {
                if is_cancelled(token) {
                    return None;
                }
                let done = processed.fetch_add(1, Ordering::Relaxed);
                if done.is_multiple_of(PROGRESS_STRIDE) {
                    report("hashing", done, total);
                }
                let file = &files[index];
                match hash(scratch, file) {
                    Some(value) => Some((index, value)),
                    None if is_cancelled(token) => None,
                    None => {
                        failed.fetch_add(1, Ordering::Relaxed);
                        tracing::warn!("Failed to hash {kind}: {}", file.path);
                        None
                    }
                }
            })
            .flatten()
            .collect()
    });

    let failed_count = failed.load(Ordering::Relaxed);
    if failed_count > 0 {
        tracing::info!("Duplicate scan: {failed_count}/{total} {kind}s failed to hash");
    }
    hashed
}

fn exact_groups(
    report: Progress<'_>,
    pool: &rayon::ThreadPool,
    token: &AtomicBool,
    files: &[FileEntry],
) -> CommandResult<Vec<Vec<usize>>> {
    let candidates = same_size_candidates(files);
    let hashes = hashing_stage(
        report,
        pool,
        token,
        files,
        &candidates,
        "file",
        |buffer, file| {
            buffer.resize(HASH_READ_BLOCK, 0);
            hash_file_streaming(file, buffer, token)
        },
    );

    // An incomplete hash set would produce wrong groups, so cancellation is an error, not a result.
    if is_cancelled(token) {
        return Err(cancelled());
    }

    let mut by_hash: HashMap<(u64, u128), Vec<usize>> = HashMap::new();
    for (index, hash) in hashes {
        by_hash
            .entry((files[index].size, hash))
            .or_default()
            .push(index);
    }

    let mut groups: Vec<Vec<usize>> = by_hash
        .into_values()
        .filter(|indices| indices.len() > 1)
        .collect();
    for indices in &mut groups {
        indices.sort_unstable();
    }
    groups.sort_unstable_by_key(|indices| indices[0]);

    Ok(groups)
}

/// 128-bit, because exact duplicates are deleted without further checks. `None` also for a file
/// that is not the scanned version: the revision is read from the hashed handle itself.
fn hash_file_streaming(entry: &FileEntry, buffer: &mut [u8], token: &AtomicBool) -> Option<u128> {
    use std::io::Read;

    let mut file = std::fs::File::open(&entry.path).ok()?;
    if !entry.is_scanned_version(&file) {
        return None;
    }
    let mut hasher = Xxh3::new();
    loop {
        if is_cancelled(token) {
            return None;
        }
        let read = file.read(buffer).ok()?;
        if read == 0 {
            return entry.is_scanned_version(&file).then(|| hasher.digest128());
        }
        hasher.update(&buffer[..read]);
    }
}

const HASH_READ_BLOCK: usize = 256 * 1024;

fn perceptual_hashes(
    report: Progress<'_>,
    pool: &rayon::ThreadPool,
    token: &AtomicBool,
    files: &[FileEntry],
    pending: &[usize],
) -> CommandResult<Vec<HashedImage>> {
    let mut hashed: Vec<HashedImage> =
        hashing_stage(report, pool, token, files, pending, "image", |_, file| {
            remembered_perceptual_hash(file, token)
        })
        .into_iter()
        .map(
            |(
                index,
                PerceptualHash {
                    hash,
                    width,
                    height,
                },
            )| HashedImage {
                index,
                hash,
                width,
                height,
            },
        )
        .collect();

    hashed.sort_unstable_by_key(|image| image.index);
    Ok(hashed)
}

/// The dimensions come from the header and honor EXIF orientation, like the hash.
fn perceptual_hash(path: &str, token: &AtomicBool) -> Option<PerceptualHash> {
    let dimensions = crate::commands::image::decoded_dimensions(path, 0);
    let (hash, decoded) = hash_source(path, dimensions, token)?;
    let (width, height) = dimensions.unwrap_or(decoded);
    Some(PerceptualHash {
        hash,
        width,
        height,
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PerceptualHash {
    hash: Vec<u8>,
    width: u32,
    height: u32,
}

/// The epoch catches edits in place that keep size and time. The name selects the decoder.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct HashedVersion {
    path_id: u128,
    revision: FileRevision,
    epoch: u64,
}

impl HashedVersion {
    fn of(file: &FileEntry) -> Self {
        let path = Path::new(&file.path);
        Self {
            path_id: crate::content_epochs::id_of(path),
            revision: file.revision,
            epoch: crate::content_epochs::current(path),
        }
    }
}

/// How many hashes a session remembers. An entry is about a hundred bytes, so the limit keeps
/// the cache within tens of megabytes while holding even the largest folders.
const REMEMBERED_HASHES: usize = 100_000;

/// Session cache of perceptual hashes. Entries of replaced versions stay until it overflows.
#[derive(Default)]
struct RememberedHashes {
    entries: HashMap<HashedVersion, PerceptualHash>,
}

static REMEMBERED: LazyLock<parking_lot::Mutex<RememberedHashes>> =
    LazyLock::new(parking_lot::Mutex::default);

impl RememberedHashes {
    fn get(&self, version: &HashedVersion) -> Option<PerceptualHash> {
        self.entries.get(version).cloned()
    }

    /// Overflow clears the whole cache: the next search recomputes everything once, which costs
    /// less than tracking recency per entry.
    fn insert(&mut self, version: HashedVersion, hash: PerceptualHash) {
        if self.entries.len() >= REMEMBERED_HASHES && !self.entries.contains_key(&version) {
            self.entries.clear();
        }
        self.entries.insert(version, hash);
    }
}

/// `None` also for a file that is not the scanned version before or after hashing.
fn remembered_perceptual_hash(file: &FileEntry, token: &AtomicBool) -> Option<PerceptualHash> {
    if !file.is_unchanged() {
        return None;
    }
    let version = HashedVersion::of(file);
    if let Some(hash) = REMEMBERED.lock().get(&version) {
        return Some(hash);
    }
    let hash = perceptual_hash(&file.path, token)?;
    if !file.is_unchanged() {
        return None;
    }
    REMEMBERED.lock().insert(version, hash.clone());
    Some(hash)
}

/// Hash of a frame and the dimensions of the frame it was computed from.
fn hash_of(image: &DynamicImage) -> (Vec<u8>, (u32, u32)) {
    (perceptual_hash_bits(image), (image.width(), image.height()))
}

/// MiB held by full decodes of the duplicate search. The budget is separate so scanning does not
/// delay frame display and thumbnails.
const HASH_MEMORY_BUDGET_MIB: u32 = 1024;

static HASH_MEMORY: LazyLock<Arc<tokio::sync::Semaphore>> =
    LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(HASH_MEMORY_BUDGET_MIB as usize)));

/// JPEG, TIFF and HEIC go through the system codec, the rest takes the viewer frame path. A
/// [`HASH_MEMORY`] permit is held while a whole frame lives.
fn hash_source(
    path: &str,
    dimensions: Option<(u32, u32)>,
    token: &AtomicBool,
) -> Option<(Vec<u8>, (u32, u32))> {
    #[cfg(windows)]
    {
        let ext = ext_of(path);
        if matches!(
            ext.as_str(),
            "jpg" | "jpeg" | "tif" | "tiff" | "heic" | "heif"
        ) {
            // The permit is released before the fallback below acquires its own.
            let _memory = crate::commands::thumbnail::wic_whole_frame_footprint_mib(path, &ext)
                .map(|footprint| {
                    crate::commands::image::acquire_memory_blocking(
                        &HASH_MEMORY,
                        footprint.min(HASH_MEMORY_BUDGET_MIB),
                    )
                })
                .transpose()
                .ok()?;
            if is_cancelled(token) {
                return None;
            }
            if let Ok(image) = crate::windows_wic::decode_scaled_oriented(path, HASH_DECODE_TARGET)
            {
                return Some(hash_of(&image));
            }
        }
    }

    let permits = crate::commands::thumbnail::full_decode_footprint_mib(path, dimensions)
        .min(HASH_MEMORY_BUDGET_MIB);
    let _memory = crate::commands::image::acquire_memory_blocking(&HASH_MEMORY, permits).ok()?;
    if is_cancelled(token) {
        return None;
    }
    let image = crate::commands::image::viewer_frame(path, 0, None).ok()?;
    Some(hash_of(&image))
}

/// Lower bound, equal to the slider's: near zero [`max_distance`] merges a whole folder.
const MIN_SIMILARITY_THRESHOLD: u32 = 50;

fn effective_threshold(requested: u32) -> u32 {
    requested.clamp(MIN_SIMILARITY_THRESHOLD, 100)
}

/// Hamming distance beyond which files no longer count as similar. The threshold is a share of
/// matching bits, so it is computed from the actual hash length.
fn max_distance(hash_bits: u32, similarity_threshold: u32) -> u32 {
    let inverted = 100u32.saturating_sub(similarity_threshold.min(100));
    (u64::from(hash_bits) * u64::from(inverted) / 100) as u32
}

/// Rounded down, so it reaches a threshold exactly when the distance is within [`max_distance`].
fn similarity_percent(hash_bits: u32, distance: u32) -> u32 {
    if hash_bits == 0 {
        return 0;
    }
    let difference = (u64::from(distance.min(hash_bits)) * 100).div_ceil(u64::from(hash_bits));
    100 - difference as u32
}

/// Whether frame aspect ratios are compatible. A zero dimension means the size could not be
/// read, so the pair is not rejected: that is a skipped comparison, not evidence of a difference.
fn aspect_compatible(a: (u32, u32), b: (u32, u32)) -> bool {
    if a.0 == 0 || a.1 == 0 || b.0 == 0 || b.1 == 0 {
        return true;
    }
    let ratio_a = f64::from(a.0) / f64::from(a.1);
    let ratio_b = f64::from(b.0) / f64::from(b.1);
    let (low, high) = if ratio_a < ratio_b {
        (ratio_a, ratio_b)
    } else {
        (ratio_b, ratio_a)
    };
    high / low <= 1.0 + ASPECT_TOLERANCE
}

fn similar_groups(
    report: Progress<'_>,
    token: &AtomicBool,
    files: &[FileEntry],
    hashed: &[HashedImage],
    similarity_threshold: u32,
    groups: &mut Vec<DuplicateGroup>,
) -> CommandResult<()> {
    let total = hashed.len() as u32;
    report("comparing", 0, total);

    let Some(hash_bits) = hashed.first().map(|image| (image.hash.len() * 8) as u32) else {
        return Ok(());
    };
    let limit = max_distance(hash_bits, similarity_threshold);

    let mut tree = BKTree::new();
    for (slot, image) in hashed.iter().enumerate() {
        if is_cancelled(token) {
            return Err(cancelled());
        }
        tree.insert(slot, &image.hash, hashed);
    }

    let mut taken: HashSet<usize> = HashSet::new();
    let mut candidates: Vec<(usize, Vec<(usize, u32)>)> = Vec::new();

    // Groups form around a representative, not by closure: weak-edge chains merge half a folder.
    for (slot, image) in hashed.iter().enumerate() {
        if is_cancelled(token) {
            return Err(cancelled());
        }
        if slot.is_multiple_of(PROGRESS_STRIDE as usize) {
            report("comparing", slot as u32, total);
        }
        if taken.contains(&slot) {
            continue;
        }

        let mut members: Vec<(usize, u32)> = tree
            .find_within(&image.hash, limit, hashed, &taken, token)?
            .into_iter()
            .filter(|&(other, _)| {
                other == slot
                    || aspect_compatible(
                        (image.width, image.height),
                        (hashed[other].width, hashed[other].height),
                    )
            })
            .collect();

        if members.len() < 2 {
            continue;
        }

        members.sort_unstable_by_key(|&(other, _)| hashed[other].index);
        taken.extend(members.iter().map(|&(other, _)| other));
        candidates.push((slot, members));
    }

    let to_verify = candidates.len() as u32;
    report("verifying", 0, to_verify);
    for (checked, (_, members)) in candidates.into_iter().enumerate() {
        if is_cancelled(token) {
            return Err(cancelled());
        }
        report("verifying", checked as u32, to_verify);

        // `find_within` distances are to the representative; members may be further apart.
        let worst = worst_distance(
            members
                .iter()
                .map(|&(slot, _)| hashed[slot].hash.as_slice())
                .collect(),
            token,
        )?;
        let indices: Vec<usize> = members
            .iter()
            .map(|&(slot, _)| hashed[slot].index)
            .collect();

        let same_size = members.iter().all(|&(slot, _)| {
            (hashed[slot].width, hashed[slot].height)
                == (hashed[members[0].0].width, hashed[members[0].0].height)
        });

        let copies: Vec<&FileEntry> = indices.iter().map(|&index| &files[index]).collect();
        let kind = if worst == 0 && same_size && identical_pixels(&copies, token)? {
            MatchKind::Pixels
        } else {
            MatchKind::Similar
        };
        let similarity = match kind {
            MatchKind::Exact | MatchKind::Pixels => 100,
            MatchKind::Similar => similarity_percent(hash_bits, worst),
        };

        let dimensions: HashMap<usize, (u32, u32)> = members
            .iter()
            .map(|&(slot, _)| {
                (
                    hashed[slot].index,
                    (hashed[slot].width, hashed[slot].height),
                )
            })
            .collect();
        push_group_with_dimensions(groups, files, &indices, kind, similarity, |index| {
            dimensions.get(&index).copied()
        });
    }

    Ok(())
}

/// What gives equal pixel bytes the same look: dimensions, pixel format and color profile.
type PixelLayout = (u32, u32, image::ColorType, Option<Vec<u8>>);

/// Whether the decoded frame is all the file holds. A RAW is decoded from its embedded preview, an
/// SVG at one size out of any, and an ICO by its best size out of those listed in the header.
fn raster_is_whole_content(path: &str) -> bool {
    let ext = crate::utils::container_ext(path);
    if is_raw_format(&ext) || ext == "svg" {
        return false;
    }
    ext != "ico" || icon_sizes(path) == Some(1)
}

/// Image count from the header of an ICO file.
fn icon_sizes(path: &str) -> Option<u16> {
    use std::io::Read;

    let mut header = [0; 6];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .ok()?;
    Some(u16::from_le_bytes([header[4], header[5]]))
}

/// Compares [`PixelLayout`] and decoded bytes. [`HASH_MEMORY`] is acquired for two frames at once:
/// separate acquisitions can deadlock on an exhausted budget.
fn identical_pixels(files: &[&FileEntry], token: &AtomicBool) -> CommandResult<bool> {
    if !files.iter().all(|file| raster_is_whole_content(&file.path)) {
        return Ok(false);
    }
    let dimensions = files
        .first()
        .and_then(|file| crate::commands::image::decoded_dimensions(&file.path, 0));
    let costliest_decode = files
        .iter()
        .map(|file| crate::commands::thumbnail::full_decode_footprint_mib(&file.path, dimensions))
        .max()
        .unwrap_or(1);
    let reference_frame = files.first().map_or(0, |file| {
        crate::commands::image::frame_footprint_mib(&file.path, dimensions)
    });
    let pair = costliest_decode
        .saturating_add(reference_frame)
        .min(HASH_MEMORY_BUDGET_MIB);
    let _memory = crate::commands::image::acquire_memory_blocking(&HASH_MEMORY, pair)?;

    let mut reference: Option<(PixelLayout, Vec<u8>)> = None;
    for file in files {
        if is_cancelled(token) {
            return Err(cancelled());
        }
        let Some(held) = file.hold() else {
            return Ok(false);
        };
        // Only the first frame or page is decoded, so the others could differ unseen.
        if !crate::frames::frame_info(&file.path).is_ok_and(|info| info.frame_count == 1) {
            return Ok(false);
        }
        let Ok(image) = crate::commands::image::decode_oriented(&file.path) else {
            return Ok(false);
        };
        let profile = crate::commands::image::embedded_profile(&file.path);
        if !file.is_scanned_version(&held) {
            return Ok(false);
        }
        let layout = (image.width(), image.height(), image.color(), profile);
        match &reference {
            None => reference = Some((layout, image.into_bytes())),
            Some((reference_layout, bytes)) => {
                if *reference_layout != layout || bytes.as_slice() != image.as_bytes() {
                    return Ok(false);
                }
            }
        }
    }
    Ok(reference.is_some())
}

fn push_group(
    groups: &mut Vec<DuplicateGroup>,
    files: &[FileEntry],
    indices: &[usize],
    kind: MatchKind,
    similarity: u32,
) {
    let shared = indices
        .first()
        .and_then(|&index| crate::commands::image::decoded_dimensions(&files[index].path, 0));
    push_group_with_dimensions(groups, files, indices, kind, similarity, |_| shared);
}

fn push_group_with_dimensions(
    groups: &mut Vec<DuplicateGroup>,
    files: &[FileEntry],
    indices: &[usize],
    kind: MatchKind,
    similarity: u32,
    dimensions: impl Fn(usize) -> Option<(u32, u32)>,
) {
    let mut images: Vec<DuplicateImage> = indices
        .iter()
        .map(|&index| {
            let (width, height) = dimensions(index).unwrap_or((0, 0));
            DuplicateImage {
                path: files[index].path.clone(),
                name: files[index].name.clone(),
                size: files[index].size,
                modified: files[index].modified,
                width,
                height,
                is_best: false,
                rank: 0,
                revision: files[index].revision,
                epoch: files[index].epoch.to_string(),
                // Unreadable sidecars count as absent, so deletion refuses the copy.
                sidecars: SidecarRevisions::of(&files[index].path).unwrap_or_default(),
            }
        })
        .collect();

    rank_images(&mut images, kind);

    groups.push(DuplicateGroup {
        id: groups.len() as u32,
        images,
        match_type: kind.as_str().to_string(),
        similarity,
    });
}

/// Worst pairwise distance, over distinct hashes only to avoid a quadratic pass on big groups.
fn worst_distance(mut hashes: Vec<&[u8]>, token: &AtomicBool) -> CommandResult<u32> {
    hashes.sort_unstable();
    hashes.dedup();

    let mut worst = 0u32;
    let mut rest = hashes.as_slice();
    while let [first, tail @ ..] = rest {
        if is_cancelled(token) {
            return Err(cancelled());
        }
        for other in tail {
            worst = worst.max(hamming_distance(first, other));
        }
        rest = tail;
    }
    Ok(worst)
}

struct BKTree {
    nodes: Vec<BKNode>,
}

/// One unique hash. Identical hashes collect in `duplicates` to keep insertion linear.
struct BKNode {
    slot: usize,
    duplicates: Vec<usize>,
    children: HashMap<u32, usize>,
}

impl BKNode {
    fn new(slot: usize) -> Self {
        Self {
            slot,
            duplicates: Vec::new(),
            children: HashMap::new(),
        }
    }

    fn slots(&self) -> impl Iterator<Item = usize> {
        std::iter::once(self.slot).chain(self.duplicates.iter().copied())
    }
}

impl BKTree {
    fn new() -> Self {
        Self { nodes: Vec::new() }
    }

    fn insert(&mut self, slot: usize, hash: &[u8], images: &[HashedImage]) {
        if self.nodes.is_empty() {
            self.nodes.push(BKNode::new(slot));
            return;
        }

        let mut current = 0;
        loop {
            let dist = hamming_distance(hash, &images[self.nodes[current].slot].hash);
            if dist == 0 {
                self.nodes[current].duplicates.push(slot);
                return;
            }
            if let Some(&child) = self.nodes[current].children.get(&dist) {
                current = child;
            } else {
                let new_node = self.nodes.len();
                self.nodes.push(BKNode::new(slot));
                self.nodes[current].children.insert(dist, new_node);
                return;
            }
        }
    }

    /// Neighbors within `max_distance`, with the measured distance to each.
    fn find_within(
        &self,
        hash: &[u8],
        max_distance: u32,
        images: &[HashedImage],
        taken: &HashSet<usize>,
        token: &AtomicBool,
    ) -> CommandResult<Vec<(usize, u32)>> {
        let mut results = Vec::new();
        let mut stack = if self.nodes.is_empty() {
            Vec::new()
        } else {
            vec![0usize]
        };

        while let Some(node_index) = stack.pop() {
            if is_cancelled(token) {
                return Err(cancelled());
            }
            let node = &self.nodes[node_index];
            let dist = hamming_distance(hash, &images[node.slot].hash);

            if dist <= max_distance {
                results.extend(
                    node.slots()
                        .filter(|slot| !taken.contains(slot))
                        .map(|slot| (slot, dist)),
                );
            }

            let lo = dist.saturating_sub(max_distance);
            let hi = dist.saturating_add(max_distance);
            for (&child_dist, &child_node) in &node.children {
                if child_dist >= lo && child_dist <= hi {
                    stack.push(child_node);
                }
            }
        }

        Ok(results)
    }
}

fn hamming_distance(hash1: &[u8], hash2: &[u8]) -> u32 {
    hash1
        .iter()
        .zip(hash2.iter())
        .map(|(a, b)| (a ^ b).count_ones())
        .sum()
}

/// Sets [`DuplicateImage::rank`], 0 is best: the smallest file for identical content, the most
/// pixels and then the largest file for similar frames. Ties go by path.
fn rank_images(images: &mut [DuplicateImage], kind: MatchKind) {
    let mut order: Vec<usize> = (0..images.len()).collect();
    if kind.prefers_smaller_file() {
        order.sort_by_key(|&index| images[index].size);
    } else {
        let quality = |index: usize| {
            let image = &images[index];
            (
                u64::from(image.width) * u64::from(image.height),
                image.size,
                index,
            )
        };
        order.sort_by_key(|&index| std::cmp::Reverse(quality(index)));
    }

    for (rank, index) in order.into_iter().enumerate() {
        images[index].rank = rank as u32;
        images[index].is_best = rank == 0;
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteDuplicatesOutcome {
    /// Copies that could not be deleted, for example files locked by another process; the window
    /// keeps them in the list.
    pub failed: Vec<String>,
    /// Copies to delete or to keep that changed or disappeared since the scan.
    pub outdated: Vec<String>,
    /// Copies left in place because no up-to-date copy of their group would remain.
    pub withheld: Vec<String>,
    /// Sidecars of deleted copies that stayed in place.
    pub sidecar_failures: Vec<crate::commands::batch::FileFailure>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DuplicateCopy {
    pub path: String,
    pub revision: FileRevision,
    pub epoch: String,
    pub sidecars: SidecarRevisions,
}

impl DuplicateCopy {
    fn is_unchanged(&self) -> bool {
        self.is_same_generation()
            && self
                .revision
                .ensure_current(Path::new(&self.path), OwnEdits::Refuse)
                .is_ok()
    }

    fn is_same_generation(&self) -> bool {
        crate::content_epochs::current(Path::new(&self.path)).to_string() == self.epoch
    }

    /// Refuses when the copy or its sidecars changed since the scan. The caller holds their edits.
    fn trash(
        &self,
        delete: impl Fn(&Path) -> Result<(), trash::Error>,
    ) -> CommandResult<Vec<crate::commands::batch::FileFailure>> {
        if !self.is_same_generation() || SidecarRevisions::of(&self.path)? != self.sidecars {
            return Err(CommandError::new(
                ErrorCode::FileOutdated,
                format!("{} or its sidecars changed", self.path),
            ));
        }
        crate::commands::trash_restore::trash_held_image(&self.path, &self.revision, delete)
    }
}

/// `keep` is empty when the user confirmed deleting every copy.
#[derive(Debug, Clone, Deserialize)]
pub struct GroupDeletion {
    pub keep: Vec<DuplicateCopy>,
    pub delete: Vec<DuplicateCopy>,
}

impl GroupDeletion {
    /// The kept copies are checked before each deletion, so a group never loses its last copy
    /// because a kept one has changed or disappeared.
    fn run(
        &self,
        delete: impl Fn(&Path) -> Result<(), trash::Error>,
        outcome: &mut DeleteDuplicatesOutcome,
    ) {
        let copies = self.keep.iter().chain(&self.delete);
        let _edits = FileEditSet::begin(
            copies.flat_map(|copy| with_sidecar_names(Path::new(&copy.path)).collect::<Vec<_>>()),
        );

        for (index, copy) in self.delete.iter().enumerate() {
            let stale: Vec<String> = self
                .keep
                .iter()
                .filter(|kept| !kept.is_unchanged())
                .map(|kept| kept.path.clone())
                .collect();
            let is_kept = self
                .keep
                .iter()
                .any(|kept| same_file(Path::new(&kept.path), Path::new(&copy.path)));
            if !stale.is_empty() || is_kept {
                tracing::warn!("Not deleting {}: no copy is sure to remain", copy.path);
                outcome.outdated.extend(stale);
                outcome
                    .withheld
                    .extend(self.delete[index..].iter().map(|left| left.path.clone()));
                return;
            }
            match copy.trash(&delete) {
                Ok(sidecar_failures) => outcome.sidecar_failures.extend(sidecar_failures),
                Err(e) if e.code() == ErrorCode::FileOutdated => {
                    tracing::warn!("Not deleting {}: it changed after the scan", copy.path);
                    outcome.outdated.push(copy.path.clone());
                }
                Err(e) => {
                    tracing::warn!("Failed to delete {}: {}", copy.path, e);
                    outcome.failed.push(copy.path.clone());
                }
            }
        }
    }
}

#[tauri::command]
pub async fn delete_duplicates(
    groups: Vec<GroupDeletion>,
) -> CommandResult<DeleteDuplicatesOutcome> {
    for copy in groups.iter().flat_map(|group| &group.delete) {
        crate::read_only::deny_write(&copy.path)?;
    }

    crate::blocking::spawn(move || {
        let mut outcome = DeleteDuplicatesOutcome::default();
        for group in groups {
            group.run(|target| trash::delete(target), &mut outcome);
        }
        outcome
    })
    .await
    .context("Delete task failed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn perceptual_hash_dimensions_follow_the_exif_rotation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("rotated.jpg");
        image::RgbImage::from_fn(40, 20, |x, _| image::Rgb([(x * 6) as u8, 80, 160]))
            .save_with_format(&path, image::ImageFormat::Jpeg)
            .expect("write jpeg");
        let mut metadata = little_exif::metadata::Metadata::new();
        metadata.set_tag(little_exif::exif_tag::ExifTag::Orientation(vec![6]));
        metadata.write_to_file(&path).expect("write orientation");

        let PerceptualHash { width, height, .. } =
            perceptual_hash(&path.to_string_lossy(), &AtomicBool::new(false))
                .expect("perceptual hash");

        assert_eq!((width, height), (20, 40));
    }

    #[test]
    fn hamming_identical_hashes() {
        let hash = vec![0xAA, 0xBB, 0xCC, 0xDD];
        assert_eq!(hamming_distance(&hash, &hash), 0);
    }

    #[test]
    fn hamming_completely_different() {
        let a = vec![0x00, 0x00];
        let b = vec![0xFF, 0xFF];
        assert_eq!(hamming_distance(&a, &b), 16);
    }

    #[test]
    fn hamming_one_bit_diff() {
        let a = vec![0b00000000];
        let b = vec![0b00000001];
        assert_eq!(hamming_distance(&a, &b), 1);
    }

    #[test]
    fn hamming_empty_hashes() {
        let a: Vec<u8> = vec![];
        let b: Vec<u8> = vec![];
        assert_eq!(hamming_distance(&a, &b), 0);
    }

    #[test]
    fn hamming_mixed_bits() {
        let a = vec![0b10101010, 0b01010101];
        let b = vec![0b01010101, 0b10101010];
        assert_eq!(hamming_distance(&a, &b), 16);
    }

    /// A synthetic frame with rich low-frequency structure: a flat fill has all-zero DCT
    /// coefficients, so its hash distinguishes nothing.
    fn pattern_image(width: u32, height: u32, seed: f64) -> image::DynamicImage {
        let mut img = image::RgbImage::new(width, height);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            let fx = f64::from(x) / f64::from(width);
            let fy = f64::from(y) / f64::from(height);
            let wave = (fx * 6.0 + seed).sin() * (fy * 4.0 - seed).cos();
            let blob = (-((fx - 0.3).powi(2) + (fy - 0.7).powi(2)) * 12.0).exp();
            let value = ((wave * 0.35 + blob * 0.5 + 0.5) * 255.0).clamp(0.0, 255.0) as u8;
            *pixel = image::Rgb([value, value / 2, 255 - value]);
        }
        image::DynamicImage::ImageRgb8(img)
    }

    fn write_pattern(path: &Path, width: u32, height: u32, seed: f64) {
        pattern_image(width, height, seed).save(path).unwrap();
    }

    #[test]
    fn dct_matches_the_definition() {
        // A horizontal step: values depend only on the column, so it has no vertical frequencies.
        let mut input = vec![0.0f32; DCT_SIDE * DCT_SIDE];
        for row in 0..DCT_SIDE {
            for column in 0..DCT_SIDE {
                input[row * DCT_SIDE + column] = if column < DCT_SIDE / 2 { 255.0 } else { 0.0 };
            }
        }

        let mut scratch = vec![0.0f32; input.len()];
        let mut output = vec![0.0f32; input.len()];
        dct_rows(&input, &mut scratch);
        transpose_square(&mut scratch);
        dct_rows(&scratch, &mut output);
        transpose_square(&mut output);

        let reference = |ky: usize, kx: usize| -> f32 {
            let n = DCT_SIDE as f32;
            let mut sum = 0.0f32;
            for row in 0..DCT_SIDE {
                for column in 0..DCT_SIDE {
                    sum += input[row * DCT_SIDE + column]
                        * (std::f32::consts::PI / n * (column as f32 + 0.5) * kx as f32).cos()
                        * (std::f32::consts::PI / n * (row as f32 + 0.5) * ky as f32).cos();
                }
            }
            sum
        };

        for (ky, kx) in [(0, 0), (0, 1), (1, 0), (2, 3), (7, 5)] {
            let actual = output[ky * DCT_SIDE + kx];
            let expected = reference(ky, kx);
            assert!(
                (actual - expected).abs() <= expected.abs().mul_add(1e-3, 1e-2),
                "coefficient ({ky}, {kx}): {actual} versus {expected}"
            );
        }

        // Tolerance: a sum of 1024 terms up to 255 accumulates f32 error of a fraction of a unit.
        for ky in 1..DCT_SIDE {
            assert!(
                output[ky * DCT_SIDE].abs() < 0.5,
                "vertical frequency {ky} must be zero, got {}",
                output[ky * DCT_SIDE]
            );
        }
    }

    #[test]
    fn hash_bits_split_in_half_at_the_median() {
        let image = pattern_image(300, 200, 0.25);
        let bits = perceptual_hash_bits(&image);

        let ones: u32 = bits.iter().map(|byte| byte.count_ones()).sum();
        assert_eq!(bits.len() * 8, 256);
        assert!(
            (127..=129).contains(&ones),
            "the median must split the sample in half, {ones} bits are set"
        );
    }

    #[test]
    fn perceptual_hash_is_256_bits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("frame.png");
        write_pattern(&path, 200, 150, 0.0);

        let PerceptualHash { hash, .. } =
            perceptual_hash(path.to_str().unwrap(), &AtomicBool::new(false)).unwrap();
        assert_eq!(hash.len() * 8, 256);
    }

    #[test]
    fn perceptual_hash_survives_downscale() {
        let dir = tempfile::tempdir().unwrap();
        let large = dir.path().join("large.png");
        let small = dir.path().join("small.png");
        let source = pattern_image(1200, 900, 0.0);
        source.save(&large).unwrap();
        source
            .resize_exact(300, 225, image::imageops::FilterType::Lanczos3)
            .save(&small)
            .unwrap();

        let token = AtomicBool::new(false);
        let a = perceptual_hash(large.to_str().unwrap(), &token)
            .unwrap()
            .hash;
        let b = perceptual_hash(small.to_str().unwrap(), &token)
            .unwrap()
            .hash;
        assert!(
            hamming_distance(&a, &b) <= max_distance(256, 90),
            "the downscaled copy differs by {} bits",
            hamming_distance(&a, &b)
        );
    }

    #[test]
    fn perceptual_hash_separates_different_frames() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.png");
        let second = dir.path().join("second.png");
        write_pattern(&first, 400, 300, 0.0);
        write_pattern(&second, 400, 300, 2.5);

        let token = AtomicBool::new(false);
        let a = perceptual_hash(first.to_str().unwrap(), &token)
            .unwrap()
            .hash;
        let b = perceptual_hash(second.to_str().unwrap(), &token)
            .unwrap()
            .hash;
        assert!(
            hamming_distance(&a, &b) > max_distance(256, 90),
            "different frames matched within {} bits",
            hamming_distance(&a, &b)
        );
    }

    #[test]
    fn perceptual_hash_reports_source_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wide.png");
        write_pattern(&path, 1400, 700, 0.0);

        let PerceptualHash { width, height, .. } =
            perceptual_hash(path.to_str().unwrap(), &AtomicBool::new(false)).unwrap();
        assert_eq!((width, height), (1400, 700));
    }

    /// The garbled file keeps length and time, so only the epoch bump invalidates the cache.
    #[test]
    fn a_repeated_scan_reuses_the_hash_until_the_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remembered.png");
        write_pattern(&path, 300, 200, 0.0);
        let file = scanned(&path);
        let token = AtomicBool::new(false);

        let first = remembered_perceptual_hash(&file, &token).expect("first scan");
        let before = std::fs::metadata(&path).unwrap();
        std::fs::write(&path, vec![0u8; usize::try_from(before.len()).unwrap()]).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|garbled| garbled.set_modified(before.modified().unwrap()))
            .unwrap();

        assert_eq!(remembered_perceptual_hash(&file, &token), Some(first));
        crate::content_epochs::mark_changed([&path]);
        assert_eq!(remembered_perceptual_hash(&file, &token), None);
    }

    fn replace_keeping_time(path: &Path, content: &[u8]) {
        let modified = std::fs::metadata(path).unwrap().modified().unwrap();
        let staged = path.with_extension("staged");
        std::fs::write(&staged, content).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&staged)
            .and_then(|file| file.set_modified(modified))
            .unwrap();
        std::fs::rename(&staged, path).unwrap();
    }

    #[test]
    fn a_file_replaced_with_the_same_size_and_time_is_hashed_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("frame.bmp");
        let other = dir.path().join("other.bmp");
        write_pattern(&path, 64, 48, 0.0);
        write_pattern(&other, 64, 48, 2.5);
        let token = AtomicBool::new(false);
        let before = scanned(&path);
        let first = remembered_perceptual_hash(&before, &token).expect("first scan");

        replace_keeping_time(&path, &std::fs::read(&other).unwrap());

        assert_eq!(remembered_perceptual_hash(&before, &token), None);
        let second = remembered_perceptual_hash(&scanned(&path), &token).expect("second scan");
        assert_ne!(second, first);
    }

    #[test]
    fn a_file_replaced_since_the_scan_joins_no_exact_or_pixel_match() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original.bmp");
        let copy = dir.path().join("copy.bmp");
        write_pattern(&original, 64, 48, 0.0);
        write_pattern(&copy, 64, 48, 2.5);
        let (first, second) = (scanned(&original), scanned(&copy));
        let token = AtomicBool::new(false);
        let mut buffer = vec![0u8; HASH_READ_BLOCK];

        replace_keeping_time(&copy, &std::fs::read(&original).unwrap());

        assert!(hash_file_streaming(&first, &mut buffer, &token).is_some());
        assert_eq!(hash_file_streaming(&second, &mut buffer, &token), None);
        assert!(!identical_pixels(&[&first, &second], &token).unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn a_held_file_cannot_be_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("frame.bmp");
        let other = dir.path().join("other.bmp");
        write_pattern(&path, 8, 8, 0.0);
        write_pattern(&other, 8, 8, 2.5);

        let held = scanned(&path).hold().expect("hold");

        assert!(std::fs::rename(&other, &path).is_err());
        assert!(image::open(&path).is_ok(), "reading must stay possible");
        drop(held);
        std::fs::rename(&other, &path).expect("replace after the hold");
    }

    fn scanned(path: &Path) -> FileEntry {
        check_image_file(path, 0).expect("scanned file")
    }

    fn pixels_match(first: &Path, second: &Path) -> bool {
        identical_pixels(
            &[&scanned(first), &scanned(second)],
            &AtomicBool::new(false),
        )
        .unwrap()
    }

    #[test]
    fn identical_pixels_across_containers() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("frame.png");
        let bmp = dir.path().join("frame.bmp");
        let source = pattern_image(64, 48, 0.0);
        source.save(&png).unwrap();
        source.save(&bmp).unwrap();

        assert!(pixels_match(&png, &bmp));
    }

    #[test]
    fn identical_pixels_rejects_different_content() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.png");
        let second = dir.path().join("second.png");
        write_pattern(&first, 64, 48, 0.0);
        write_pattern(&second, 64, 48, 2.5);

        assert!(!pixels_match(&first, &second));
    }

    #[test]
    fn identical_pixels_rejects_animations_that_differ_after_the_first_frame() {
        for ext in ["gif", "bmp"] {
            let dir = tempfile::tempdir().unwrap();
            let first = dir.path().join(format!("first.{ext}"));
            let second = dir.path().join(format!("second.{ext}"));
            for (path, later) in [(&first, [0u8, 255, 0, 255]), (&second, [0, 0, 255, 255])] {
                let frames = [[255u8, 0, 0, 255], later].map(|color| {
                    image::Frame::new(image::RgbaImage::from_pixel(8, 8, image::Rgba(color)))
                });
                image::codecs::gif::GifEncoder::new(std::fs::File::create(path).unwrap())
                    .encode_frames(frames)
                    .unwrap();
            }

            assert!(
                !pixels_match(&first, &second),
                "two animations named .{ext}"
            );
        }
    }

    #[test]
    fn identical_pixels_rejects_equal_bytes_of_different_color_types() {
        let dir = tempfile::tempdir().unwrap();
        let opaque = dir.path().join("opaque.png");
        let transparent = dir.path().join("transparent.png");
        DynamicImage::new_luma16(8, 8).save(&opaque).unwrap();
        DynamicImage::new_luma_a8(8, 8).save(&transparent).unwrap();

        assert!(!pixels_match(&opaque, &transparent));
    }

    #[test]
    fn identical_pixels_rejects_equal_bytes_with_different_profiles() {
        use image::ImageEncoder;

        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, profile: Option<&[u8]>| {
            let path = dir.path().join(name);
            let mut encoder =
                image::codecs::png::PngEncoder::new(std::fs::File::create(&path).unwrap());
            if let Some(profile) = profile {
                encoder.set_icc_profile(profile.to_vec()).unwrap();
            }
            pattern_image(64, 48, 0.0)
                .write_with_encoder(encoder)
                .unwrap();
            path
        };
        let plain = write("plain.png", None);
        let wide = write("wide.png", Some(b"wide gamut"));
        let wide_copy = write("wide-copy.png", Some(b"wide gamut"));
        let other = write("other.png", Some(b"other gamut"));

        assert!(!pixels_match(&plain, &wide));
        assert!(!pixels_match(&other, &wide));
        assert!(pixels_match(&wide, &wide_copy));
    }

    /// A TIFF directory with one JPEG preview, followed by `sensor` bytes nothing refers to.
    fn write_raw(path: &Path, width: u32, height: u32, sensor: &[u8]) {
        let mut preview = Vec::new();
        pattern_image(width, height, 0.0)
            .write_to(
                &mut std::io::Cursor::new(&mut preview),
                image::ImageFormat::Jpeg,
            )
            .unwrap();
        let mut bytes = b"II*\0\x08\0\0\0\x02\0".to_vec();
        let offset = 8 + 2 + 2 * 12 + 4;
        for (tag, value) in [(0x0201u16, offset), (0x0202, preview.len() as u32)] {
            bytes.extend_from_slice(&tag.to_le_bytes());
            bytes.extend_from_slice(&4u16.to_le_bytes());
            bytes.extend_from_slice(&1u32.to_le_bytes());
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&preview);
        bytes.extend_from_slice(sensor);
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn identical_pixels_rejects_raw_files_sharing_a_preview() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.dng");
        let second = dir.path().join("second.dng");
        write_raw(&first, 1200, 800, &[1; 64]);
        write_raw(&second, 1200, 800, &[2; 64]);

        assert!(!pixels_match(&first, &second));
    }

    #[test]
    fn identical_pixels_rejects_a_vector_and_its_raster() {
        let dir = tempfile::tempdir().unwrap();
        let vector = dir.path().join("logo.svg");
        let raster = dir.path().join("logo.png");
        std::fs::write(
            &vector,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">
                <rect width="8" height="8" fill="#336699"/>
            </svg>"##,
        )
        .unwrap();
        crate::commands::image::decode_oriented(vector.to_str().unwrap())
            .unwrap()
            .save(&raster)
            .unwrap();

        assert!(!pixels_match(&vector, &raster));
    }

    #[test]
    fn identical_pixels_accepts_an_icon_only_with_one_size() {
        use image::codecs::ico::{IcoEncoder, IcoFrame};

        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, sizes: &[(u32, u8)]| {
            let path = dir.path().join(name);
            let frames: Vec<IcoFrame<'_>> = sizes
                .iter()
                .map(|&(side, shade)| {
                    let pixels = image::RgbaImage::from_pixel(side, side, image::Rgba([shade; 4]));
                    IcoFrame::as_png(&pixels, side, side, image::ExtendedColorType::Rgba8).unwrap()
                })
                .collect();
            IcoEncoder::new(std::fs::File::create(&path).unwrap())
                .encode_images(&frames)
                .unwrap();
            path
        };

        let first = write("first.ico", &[(32, 200), (16, 50)]);
        let second = write("second.ico", &[(32, 200), (16, 90)]);
        assert!(!pixels_match(&first, &second));

        let single = write("single.ico", &[(32, 200)]);
        let copy = write("copy.ico", &[(32, 200)]);
        assert!(pixels_match(&single, &copy));
    }

    #[test]
    fn streaming_hash_matches_one_shot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("blob.bmp");
        // Larger than the read buffer so the hash is assembled from several chunks.
        let bytes: Vec<u8> = (0..700_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &bytes).unwrap();

        let file = scanned(&path);
        let mut buffer = vec![0u8; HASH_READ_BLOCK];
        let running = AtomicBool::new(false);
        assert_eq!(
            hash_file_streaming(&file, &mut buffer, &running),
            Some(xxhash_rust::xxh3::xxh3_128(&bytes))
        );
        // The buffer passes to the next file still holding the previous file's bytes.
        assert_eq!(
            hash_file_streaming(&file, &mut buffer, &running),
            Some(xxhash_rust::xxh3::xxh3_128(&bytes))
        );
    }

    #[test]
    fn a_cancelled_scan_stops_hashing_between_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("blob.bmp");
        std::fs::write(&path, vec![7u8; HASH_READ_BLOCK * 3]).unwrap();
        let cancelled = AtomicBool::new(true);

        assert_eq!(
            hash_file_streaming(&scanned(&path), &mut vec![0u8; HASH_READ_BLOCK], &cancelled),
            None
        );
    }

    fn request(directory: &Path, include_subfolders: bool) -> ScanRequest {
        ScanRequest {
            directory: directory.to_string_lossy().into_owned(),
            include_subfolders,
            hash_method: DuplicateHashMethod::Both,
            similarity_threshold: 90,
            min_file_size: 0,
        }
    }

    #[test]
    fn a_scan_of_a_missing_folder_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("gone");
        let running = AtomicBool::new(false);

        for include_subfolders in [false, true] {
            let request = request(&missing, include_subfolders);
            let result = scan_duplicates_sync(&|_, _, _| {}, &running, &request);

            assert_eq!(
                result.err().map(|error| error.code()),
                Some(ErrorCode::FileNotFound),
                "subfolders {include_subfolders}"
            );
        }
    }

    #[test]
    fn a_scan_stopped_in_any_phase_gives_no_result() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["exact.png", "exact copy.png"] {
            write_pattern(&dir.path().join(name), 64, 48, 0.0);
        }
        for name in ["pixels.png", "pixels.bmp"] {
            write_pattern(&dir.path().join(name), 64, 48, 2.5);
        }
        let request = request(dir.path(), true);

        for stop_at in ["scanning", "hashing", "comparing", "verifying"] {
            let token = AtomicBool::new(false);
            let report = |phase: &str, _, _| {
                if phase == stop_at {
                    token.store(true, Ordering::Relaxed);
                }
            };
            let result = scan_duplicates_sync(&report, &token, &request);

            assert_eq!(
                result.err().map(|error| error.code()),
                Some(ErrorCode::Cancelled),
                "stopped at {stop_at}"
            );
        }

        let scan = scan_duplicates_sync(&|_, _, _| {}, &AtomicBool::new(false), &request)
            .expect("complete scan");
        let kinds: Vec<&str> = scan.groups.iter().map(|g| g.match_type.as_str()).collect();
        assert_eq!(kinds, ["exact", "pixels"]);
    }

    fn copy_of(path: &Path) -> DuplicateCopy {
        let path = path.to_string_lossy().into_owned();
        DuplicateCopy {
            revision: FileRevision::of(Path::new(&path)).expect("revision"),
            epoch: crate::content_epochs::current(Path::new(&path)).to_string(),
            sidecars: SidecarRevisions::of(&path).expect("sidecar revisions"),
            path,
        }
    }

    fn remove(target: &Path) -> Result<(), trash::Error> {
        std::fs::remove_file(target).map_err(|error| trash::Error::Unknown {
            description: error.to_string(),
        })
    }

    fn file_names(paths: &[String]) -> Vec<String> {
        paths
            .iter()
            .filter_map(|path| Path::new(path).file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn the_last_copy_stays_when_the_kept_one_changed_since_the_scan() {
        for replaced in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let [kept, first, second] =
                ["kept.bmp", "first.bmp", "second.bmp"].map(|name| dir.path().join(name));
            for path in [&kept, &first, &second] {
                write_pattern(path, 8, 8, 0.0);
            }
            let deletion = GroupDeletion {
                keep: vec![copy_of(&kept)],
                delete: vec![copy_of(&first), copy_of(&second)],
            };
            let mut outcome = DeleteDuplicatesOutcome::default();

            deletion.run(
                |target| {
                    if replaced {
                        let content = std::fs::read(&kept).unwrap();
                        replace_keeping_time(&kept, &content);
                    } else {
                        std::fs::remove_file(&kept).unwrap();
                    }
                    remove(target)
                },
                &mut outcome,
            );

            assert!(!first.exists());
            assert!(second.exists(), "replaced: {replaced}");
            assert_eq!(file_names(&outcome.outdated), ["kept.bmp"]);
            assert_eq!(file_names(&outcome.withheld), ["second.bmp"]);
        }
    }

    #[test]
    fn copies_edited_in_place_since_the_scan_stay_even_with_the_same_size_and_time() {
        let dir = tempfile::tempdir().unwrap();
        let [first, second, third] =
            ["first.bmp", "second.bmp", "third.bmp"].map(|name| dir.path().join(name));
        for path in [&first, &second, &third] {
            write_pattern(path, 8, 8, 0.0);
        }
        crate::content_epochs::mark_changed([&first, &second]);
        let scan = scan_duplicates_sync(
            &|_, _, _| {},
            &AtomicBool::new(false),
            &request(dir.path(), true),
        )
        .expect("scan");
        let scanned = |path: &Path| {
            let image = scan.groups[0]
                .images
                .iter()
                .find(|image| Path::new(&image.path) == path)
                .expect("scanned copy");
            DuplicateCopy {
                path: image.path.clone(),
                revision: image.revision,
                epoch: image.epoch.clone(),
                sidecars: image.sidecars,
            }
        };
        let deletion = |keep: &Path, delete: &Path| GroupDeletion {
            keep: vec![scanned(keep)],
            delete: vec![scanned(delete)],
        };
        let mut outcome = DeleteDuplicatesOutcome::default();
        deletion(&second, &third).run(remove, &mut outcome);
        assert!(!third.exists(), "an untouched copy is deleted");

        crate::content_epochs::mark_changed([&second]);
        deletion(&first, &second).run(remove, &mut outcome);
        deletion(&second, &first).run(remove, &mut outcome);

        assert!(first.exists() && second.exists());
        assert_eq!(
            file_names(&outcome.outdated),
            ["second.bmp", "second.bmp"],
            "as a copy to delete and as a copy to keep"
        );
        assert_eq!(file_names(&outcome.withheld), ["first.bmp"]);
    }

    #[test]
    fn a_copy_listed_as_kept_is_not_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("only.bmp");
        write_pattern(&path, 8, 8, 0.0);
        let mut outcome = DeleteDuplicatesOutcome::default();

        GroupDeletion {
            keep: vec![copy_of(&path)],
            delete: vec![copy_of(&path)],
        }
        .run(remove, &mut outcome);

        assert!(path.exists());
        assert_eq!(file_names(&outcome.withheld), ["only.bmp"]);
    }

    #[test]
    fn a_group_marked_whole_is_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let copies = ["first.bmp", "second.bmp"].map(|name| dir.path().join(name));
        for path in &copies {
            write_pattern(path, 8, 8, 0.0);
        }
        let mut outcome = DeleteDuplicatesOutcome::default();

        GroupDeletion {
            keep: Vec::new(),
            delete: copies.iter().map(|path| copy_of(path)).collect(),
        }
        .run(remove, &mut outcome);

        assert!(copies.iter().all(|path| !path.exists()));
        assert!(outcome.withheld.is_empty() && outcome.outdated.is_empty());
    }

    #[test]
    fn a_copy_whose_sidecar_changed_since_the_scan_stays() {
        type Edit = fn(&Path);
        let appear: Edit = |dir| std::fs::write(dir.join("scan.xmp"), b"new marks").unwrap();
        let change: Edit = |dir| std::fs::write(dir.join("scan.bmp.xmp"), b"other marks").unwrap();
        let vanish: Edit = |dir| std::fs::remove_file(dir.join("scan.bmp.xmp")).unwrap();

        for (name, edit) in [
            ("appeared", Some(appear)),
            ("changed", Some(change)),
            ("vanished", Some(vanish)),
            ("untouched", None),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let kept = dir.path().join("kept.bmp");
            let scan = dir.path().join("scan.bmp");
            write_pattern(&kept, 8, 8, 0.0);
            write_pattern(&scan, 8, 8, 0.0);
            let sidecar = dir.path().join("scan.bmp.xmp");
            std::fs::write(&sidecar, b"marks").unwrap();
            let deletion = GroupDeletion {
                keep: vec![copy_of(&kept)],
                delete: vec![copy_of(&scan)],
            };
            if let Some(edit) = edit {
                edit(dir.path());
            }
            let mut outcome = DeleteDuplicatesOutcome::default();

            deletion.run(remove, &mut outcome);

            assert_eq!(scan.exists(), edit.is_some(), "sidecar {name}");
            assert_eq!(outcome.outdated.is_empty(), edit.is_none(), "{name}");
            if edit.is_none() {
                assert!(!sidecar.exists(), "the sidecar follows its image");
            }
        }
    }

    #[test]
    fn threshold_is_clamped_to_the_interface_range() {
        assert_eq!(effective_threshold(90), 90);
        assert_eq!(effective_threshold(50), 50);
        assert_eq!(effective_threshold(100), 100);
        assert_eq!(effective_threshold(0), 50);
        assert_eq!(effective_threshold(10), 50);
        assert_eq!(effective_threshold(255), 100);
    }

    #[test]
    fn threshold_scales_with_hash_length() {
        assert_eq!(max_distance(256, 90), 25);
        assert_eq!(max_distance(64, 90), 6);
        assert_eq!(max_distance(256, 100), 0);
    }

    #[test]
    fn half_threshold_stays_within_hash() {
        assert_eq!(max_distance(256, 50), 128);
    }

    #[test]
    fn similarity_reports_measured_distance() {
        assert_eq!(similarity_percent(256, 0), 100);
        assert_eq!(similarity_percent(256, 1), 99);
        assert_eq!(similarity_percent(256, 25), 90);
        assert_eq!(similarity_percent(256, 26), 89);
        assert_eq!(similarity_percent(256, 256), 0);
        assert_eq!(similarity_percent(0, 5), 0);
    }

    #[test]
    fn shown_similarity_agrees_with_the_threshold() {
        for distance in 0..=256 {
            for threshold in 0..=100 {
                assert_eq!(
                    similarity_percent(256, distance) >= threshold,
                    distance <= max_distance(256, threshold),
                    "distance {distance}, threshold {threshold}%"
                );
            }
        }
    }

    #[test]
    fn aspect_accepts_same_shape() {
        assert!(aspect_compatible((4000, 3000), (800, 600)));
    }

    #[test]
    fn aspect_rejects_portrait_against_landscape() {
        assert!(!aspect_compatible((4000, 3000), (3000, 4000)));
    }

    #[test]
    fn aspect_tolerates_small_crop() {
        assert!(aspect_compatible((4000, 3000), (3900, 3000)));
    }

    #[test]
    fn aspect_passes_unknown_dimensions() {
        assert!(aspect_compatible((0, 0), (3000, 4000)));
    }

    fn entry(path: &str, size: u64) -> FileEntry {
        FileEntry {
            path: path.to_string(),
            name: path.to_string(),
            size,
            modified: 0,
            revision: any_revision(),
            epoch: 0,
        }
    }

    fn any_revision() -> FileRevision {
        FileRevision::try_from("0.0.0.0".to_string()).expect("revision")
    }

    #[test]
    fn size_prefilter_drops_lonely_sizes() {
        let files = vec![
            entry("a.jpg", 100),
            entry("b.jpg", 100),
            entry("c.jpg", 200),
            entry("d.jpg", 300),
            entry("e.jpg", 300),
        ];
        assert_eq!(same_size_candidates(&files), vec![0, 1, 3, 4]);
    }

    #[test]
    fn size_prefilter_drops_everything_unique() {
        let files = vec![entry("a.jpg", 1), entry("b.jpg", 2)];
        assert!(same_size_candidates(&files).is_empty());
    }

    #[test]
    fn check_image_file_accepts_the_full_supported_set() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "photo.heic",
            "clip.heif",
            "raw.cr2",
            "lossless.jxl",
            "art.avif",
            "icon.svg",
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            assert!(
                check_image_file(&path, 0).is_some(),
                "{name} must be collected as a duplicate candidate"
            );
        }

        for name in ["notes.txt", "archive.zip", "song.mp3"] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            assert!(
                check_image_file(&path, 0).is_none(),
                "{name} is not an image and must not be collected"
            );
        }
    }

    fn make_image(path: &str, w: u32, h: u32, size: u64) -> DuplicateImage {
        DuplicateImage {
            path: path.to_string(),
            name: path.to_string(),
            size,
            modified: 0,
            width: w,
            height: h,
            is_best: false,
            rank: 0,
            revision: any_revision(),
            epoch: "0".to_string(),
            sidecars: SidecarRevisions::default(),
        }
    }

    fn ranks(images: &[DuplicateImage]) -> Vec<u32> {
        images.iter().map(|image| image.rank).collect()
    }

    #[test]
    fn best_image_by_resolution() {
        let mut images = vec![
            make_image("small.jpg", 800, 600, 100_000),
            make_image("large.jpg", 1920, 1080, 50_000),
        ];
        rank_images(&mut images, MatchKind::Similar);
        assert!(!images[0].is_best);
        assert!(images[1].is_best);
    }

    #[test]
    fn best_image_by_size_when_same_resolution() {
        let mut images = vec![
            make_image("small_file.jpg", 1920, 1080, 100_000),
            make_image("big_file.jpg", 1920, 1080, 500_000),
        ];
        rank_images(&mut images, MatchKind::Similar);
        assert!(!images[0].is_best);
        assert!(images[1].is_best);
    }

    #[test]
    fn best_image_of_identical_pixels_is_smallest_file() {
        let mut images = vec![
            make_image("fat.bmp", 1920, 1080, 6_220_800),
            make_image("lean.png", 1920, 1080, 900_000),
        ];
        rank_images(&mut images, MatchKind::Pixels);
        assert!(!images[0].is_best);
        assert!(images[1].is_best);
    }

    #[test]
    fn best_image_single() {
        let mut images = vec![make_image("only.jpg", 100, 100, 1000)];
        rank_images(&mut images, MatchKind::Similar);
        assert!(images[0].is_best);
    }

    #[test]
    fn best_image_empty() {
        let mut images: Vec<DuplicateImage> = vec![];
        rank_images(&mut images, MatchKind::Similar);
    }

    #[test]
    fn best_image_three_candidates() {
        let mut images = vec![
            make_image("a.jpg", 640, 480, 200_000),
            make_image("b.jpg", 1920, 1080, 300_000),
            make_image("c.jpg", 3840, 2160, 100_000),
        ];
        rank_images(&mut images, MatchKind::Similar);
        assert!(!images[0].is_best);
        assert!(!images[1].is_best);
        assert!(images[2].is_best);
        assert_eq!(ranks(&images), [2, 1, 0]);
    }

    #[test]
    fn identical_content_ties_rank_the_earlier_path_first() {
        let mut images = vec![
            make_image("a.png", 640, 480, 200_000),
            make_image("b.png", 640, 480, 100_000),
            make_image("c.png", 640, 480, 100_000),
        ];
        rank_images(&mut images, MatchKind::Exact);
        assert_eq!(ranks(&images), [2, 0, 1]);
        assert!(images[1].is_best);
    }

    #[test]
    fn similar_ties_rank_the_later_path_first() {
        let mut images = vec![
            make_image("a.jpg", 1920, 1080, 300_000),
            make_image("b.jpg", 1920, 1080, 300_000),
            make_image("c.jpg", 640, 480, 900_000),
        ];
        rank_images(&mut images, MatchKind::Similar);
        assert_eq!(ranks(&images), [1, 0, 2]);
        assert!(images[1].is_best);
    }

    // Similarity corpus: in-memory synthetic scenes with known duplicate transformations.

    const CORPUS_SCENES: usize = 6;
    const CORPUS_WIDTH: u32 = 256;
    const CORPUS_HEIGHT: u32 = 192;

    /// A transformation after which the frame is still the same photo. Cropping is excluded: a
    /// shifted frame moves the global pHash apart and such duplicates are not caught.
    #[derive(Clone, Copy)]
    enum Variant {
        Downscale,
        JpegHigh,
        JpegLow,
        Brighten,
        Contrast,
    }

    impl Variant {
        const ALL: [Variant; 5] = [
            Variant::Downscale,
            Variant::JpegHigh,
            Variant::JpegLow,
            Variant::Brighten,
            Variant::Contrast,
        ];

        fn label(self) -> &'static str {
            match self {
                Variant::Downscale => "downscale",
                Variant::JpegHigh => "jpeg-q85",
                Variant::JpegLow => "jpeg-q30",
                Variant::Brighten => "brighten",
                Variant::Contrast => "contrast",
            }
        }

        fn apply(self, base: &DynamicImage) -> DynamicImage {
            match self {
                Variant::Downscale => base.resize_exact(
                    CORPUS_WIDTH * 2 / 5,
                    CORPUS_HEIGHT * 2 / 5,
                    image::imageops::FilterType::Lanczos3,
                ),
                Variant::JpegHigh => jpeg_roundtrip(base, 85),
                Variant::JpegLow => jpeg_roundtrip(base, 30),
                Variant::Brighten => base.brighten(40),
                Variant::Contrast => base.adjust_contrast(25.0),
            }
        }
    }

    fn jpeg_roundtrip(image: &DynamicImage, quality: u8) -> DynamicImage {
        let mut bytes = Vec::new();
        image
            .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                &mut bytes, quality,
            ))
            .unwrap();
        image::load_from_memory(&bytes).unwrap()
    }

    /// Deterministic scene parameter generator: scenes must be identical on every machine so
    /// corpus metrics agree between runs.
    struct Lcg(u64);

    impl Lcg {
        fn new(seed: u64) -> Self {
            Lcg(seed | 1)
        }

        fn unit(&mut self) -> f64 {
            // PCG/Knuth constants; the top 53 bits are used since an LCG's low bits mix poorly.
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((self.0 >> 11) as f64) / ((1u64 << 53) as f64)
        }

        fn range(&mut self, low: f64, high: f64) -> f64 {
            low + (high - low) * self.unit()
        }
    }

    /// Gratings and blobs give large coefficients whose signs survive mild edits, as in a photo.
    fn corpus_scene(index: usize, width: u32, height: u32) -> DynamicImage {
        let mut rng = Lcg::new((index as u64 + 1).wrapping_mul(0x9E3779B97F4A7C15));

        let gratings: Vec<(f64, f64, f64, f64)> = (0..8)
            .map(|_| {
                (
                    rng.range(1.0, 7.0),
                    rng.range(1.0, 7.0),
                    rng.range(0.0, std::f64::consts::TAU),
                    rng.range(0.4, 1.0),
                )
            })
            .collect();
        let blobs: Vec<(f64, f64, f64, f64)> = (0..3)
            .map(|_| {
                (
                    rng.range(0.15, 0.85),
                    rng.range(0.15, 0.85),
                    rng.range(6.0, 16.0),
                    if rng.unit() < 0.5 { -1.0 } else { 1.0 },
                )
            })
            .collect();

        let mut img = image::RgbImage::new(width, height);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            let fx = f64::from(x) / f64::from(width);
            let fy = f64::from(y) / f64::from(height);

            let mut value = 0.0;
            for &(freq_x, freq_y, phase, amplitude) in &gratings {
                value +=
                    amplitude * (std::f64::consts::TAU * (freq_x * fx + freq_y * fy) + phase).sin();
            }
            for &(center_x, center_y, width_factor, sign) in &blobs {
                value += sign
                    * (-((fx - center_x).powi(2) + (fy - center_y).powi(2)) * width_factor).exp();
            }

            // A logistic curve, not a clamp: clamping flattens the tails and thins the spectrum.
            let luma = (255.0 / (1.0 + (-value * 0.6).exp())).round() as u8;
            *pixel = image::Rgb([luma, luma, luma]);
        }
        image::DynamicImage::ImageRgb8(img)
    }

    struct CorpusEntry {
        scene: usize,
        is_base: bool,
        label: &'static str,
        hash: Vec<u8>,
        width: u32,
        height: u32,
    }

    fn build_corpus() -> Vec<CorpusEntry> {
        let mut corpus = Vec::new();
        for scene in 0..CORPUS_SCENES {
            let base = corpus_scene(scene, CORPUS_WIDTH, CORPUS_HEIGHT);
            corpus.push(CorpusEntry {
                scene,
                is_base: true,
                label: "base",
                hash: perceptual_hash_bits(&base),
                width: base.width(),
                height: base.height(),
            });
            for variant in Variant::ALL {
                let image = variant.apply(&base);
                corpus.push(CorpusEntry {
                    scene,
                    is_base: false,
                    label: variant.label(),
                    hash: perceptual_hash_bits(&image),
                    width: image.width(),
                    height: image.height(),
                });
            }
        }
        corpus
    }

    fn base_of(corpus: &[CorpusEntry], scene: usize) -> &CorpusEntry {
        corpus
            .iter()
            .find(|entry| entry.scene == scene && entry.is_base)
            .unwrap()
    }

    /// The pair predicate `similar_groups` uses to put frames in one group: distance within the
    /// threshold and compatible aspect ratios.
    fn predicts_match(a: &CorpusEntry, b: &CorpusEntry, limit: u32) -> bool {
        hamming_distance(&a.hash, &b.hash) <= limit
            && aspect_compatible((a.width, a.height), (b.width, b.height))
    }

    /// Positive pairs: duplicate vs scene base. Negative pairs: all cross-scene pairs.
    struct Metrics {
        true_positives: u32,
        false_negatives: u32,
        false_positives: u32,
    }

    impl Metrics {
        fn precision(&self) -> f64 {
            let predicted = self.true_positives + self.false_positives;
            if predicted == 0 {
                return 1.0;
            }
            f64::from(self.true_positives) / f64::from(predicted)
        }

        fn recall(&self) -> f64 {
            let positives = self.true_positives + self.false_negatives;
            if positives == 0 {
                return 1.0;
            }
            f64::from(self.true_positives) / f64::from(positives)
        }

        fn f1(&self) -> f64 {
            let (precision, recall) = (self.precision(), self.recall());
            if precision + recall == 0.0 {
                return 0.0;
            }
            2.0 * precision * recall / (precision + recall)
        }
    }

    fn evaluate(corpus: &[CorpusEntry], threshold: u32) -> Metrics {
        let hash_bits = (corpus[0].hash.len() * 8) as u32;
        let limit = max_distance(hash_bits, threshold);

        let mut metrics = Metrics {
            true_positives: 0,
            false_negatives: 0,
            false_positives: 0,
        };

        for entry in corpus.iter().filter(|entry| !entry.is_base) {
            if predicts_match(entry, base_of(corpus, entry.scene), limit) {
                metrics.true_positives += 1;
            } else {
                metrics.false_negatives += 1;
            }
        }

        for (index, a) in corpus.iter().enumerate() {
            for b in &corpus[index + 1..] {
                if a.scene == b.scene {
                    continue;
                }
                if predicts_match(a, b, limit) {
                    metrics.false_positives += 1;
                }
            }
        }

        metrics
    }

    /// Worst duplicate vs best stranger similarity; separable if the first is larger.
    fn separation(corpus: &[CorpusEntry]) -> (u32, u32) {
        let hash_bits = (corpus[0].hash.len() * 8) as u32;
        let mut worst_duplicate = 100;
        let mut best_stranger = 0;

        for entry in corpus.iter().filter(|entry| !entry.is_base) {
            let distance = hamming_distance(&entry.hash, &base_of(corpus, entry.scene).hash);
            worst_duplicate = worst_duplicate.min(similarity_percent(hash_bits, distance));
        }

        for (index, a) in corpus.iter().enumerate() {
            for b in &corpus[index + 1..] {
                if a.scene == b.scene {
                    continue;
                }
                let distance = hamming_distance(&a.hash, &b.hash);
                best_stranger = best_stranger.max(similarity_percent(hash_bits, distance));
            }
        }

        (worst_duplicate, best_stranger)
    }

    #[test]
    fn similarity_corpus_separates_duplicates_from_distinct_scenes() {
        let corpus = build_corpus();
        let threshold = crate::models::settings::DuplicateSettings::default().similarity_threshold;
        let metrics = evaluate(&corpus, threshold);

        assert_eq!(
            metrics.false_positives,
            0,
            "different scenes ended up in one group, precision {:.3}",
            metrics.precision()
        );
        // One miss out of 36 is allowed so the threshold edge does not make the test brittle.
        assert!(
            metrics.recall() >= 0.95,
            "duplicates are being lost, recall {:.3}",
            metrics.recall()
        );

        let (worst_duplicate, best_stranger) = separation(&corpus);
        assert!(
            best_stranger < threshold && threshold <= worst_duplicate,
            "threshold {threshold}% is outside the gap: stranger {best_stranger}%, duplicate {worst_duplicate}%"
        );
    }

    /// Diagnostic run: prints a metrics summary over a threshold grid and the separability gap.
    ///
    /// ```bash
    /// cargo test -p rinva --lib -- --ignored --nocapture report_similarity_metrics
    /// ```
    #[test]
    #[ignore = "diagnostic similarity metrics run, started manually"]
    fn report_similarity_metrics() {
        let corpus = build_corpus();
        let images = corpus.len();
        let duplicates = corpus.iter().filter(|entry| !entry.is_base).count();

        println!(
            "corpus: {CORPUS_SCENES} scenes, {images} frames, {duplicates} duplicates, \
             transformations {:?}",
            Variant::ALL.map(Variant::label)
        );
        println!("threshold   TP   FP   FN   precision  recall    F1");
        for threshold in [50, 60, 70, 75, 80, 85, 90, 95, 100] {
            let m = evaluate(&corpus, threshold);
            println!(
                "{:>4}%  {:>3}  {:>3}  {:>3}     {:>6.3}   {:>6.3}  {:>6.3}",
                threshold,
                m.true_positives,
                m.false_positives,
                m.false_negatives,
                m.precision(),
                m.recall(),
                m.f1(),
            );
        }

        let (worst_duplicate, best_stranger) = separation(&corpus);
        println!(
            "separability: worst duplicate {worst_duplicate}%, best stranger {best_stranger}%"
        );

        let hash_bits = (corpus[0].hash.len() * 8) as u32;
        println!("worst similarity to the base per transformation:");
        for variant in Variant::ALL {
            let worst = corpus
                .iter()
                .filter(|entry| entry.label == variant.label())
                .map(|entry| {
                    let distance =
                        hamming_distance(&entry.hash, &base_of(&corpus, entry.scene).hash);
                    similarity_percent(hash_bits, distance)
                })
                .min()
                .unwrap();
            println!("  {:<10} {worst}%", variant.label());
        }

        // A 4 % crop passes the aspect filter but moves the hash; this line shows how far.
        let worst_crop = (0..CORPUS_SCENES)
            .map(|scene| {
                let base = corpus_scene(scene, CORPUS_WIDTH, CORPUS_HEIGHT);
                let cropped = base.crop_imm(0, 0, CORPUS_WIDTH - CORPUS_WIDTH / 25, CORPUS_HEIGHT);
                let distance = hamming_distance(
                    &perceptual_hash_bits(&cropped),
                    &perceptual_hash_bits(&base),
                );
                similarity_percent(hash_bits, distance)
            })
            .min()
            .unwrap();
        println!("outside pHash reach: crop-4%  {worst_crop}%");
    }

    fn hashed_image(index: usize, hash: Vec<u8>) -> HashedImage {
        HashedImage {
            index,
            hash,
            width: 10,
            height: 10,
        }
    }

    #[test]
    fn identical_hashes_share_one_tree_node() {
        let mut hashed: Vec<HashedImage> = (0..1000)
            .map(|index| hashed_image(index, vec![0x5A; 4]))
            .collect();
        hashed.push(hashed_image(1000, vec![0x5B; 4]));
        let mut tree = BKTree::new();
        for (slot, image) in hashed.iter().enumerate() {
            tree.insert(slot, &image.hash, &hashed);
        }
        assert_eq!(tree.nodes.len(), 2);

        let taken: HashSet<usize> = (0..500).collect();
        let token = AtomicBool::new(false);
        let mut same = tree
            .find_within(&hashed[0].hash, 0, &hashed, &taken, &token)
            .unwrap();
        same.sort_unstable();
        assert_eq!(same, (500..1000).map(|slot| (slot, 0)).collect::<Vec<_>>());

        let near = tree
            .find_within(&hashed[0].hash, 4, &hashed, &taken, &token)
            .unwrap();
        assert_eq!(near.len(), 501);
        assert!(near.contains(&(1000, 4)));
    }

    #[test]
    fn worst_distance_is_the_farthest_pair_of_unique_hashes() {
        let token = AtomicBool::new(false);
        let same = [0x0F_u8; 2];
        assert_eq!(
            worst_distance(vec![same.as_slice(); 1000], &token).unwrap(),
            0
        );

        let a = [0x00_u8, 0x00];
        let b = [0x0F_u8, 0x00];
        let c = [0x00_u8, 0xF0];
        assert_eq!(
            worst_distance(
                vec![a.as_slice(), b.as_slice(), a.as_slice(), c.as_slice()],
                &token
            )
            .unwrap(),
            8
        );
    }

    #[test]
    fn worst_distance_stops_on_cancel() {
        let token = AtomicBool::new(true);
        let error = worst_distance(vec![[0_u8].as_slice(), [1_u8].as_slice()], &token).unwrap_err();
        assert_eq!(error.code(), ErrorCode::Cancelled);
    }
}
