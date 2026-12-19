//! ZIP and CBZ archive browsing.
//!
//! `asset:`, the thumbnail cache, WIC, RAW development and the recycle bin all need paths to real
//! files, so an archive is unpacked into a directory: the central directory supplies the entry
//! list with future paths, and entry bytes reach the disk on first access ([`ensure_ready`]).
//!
//! Archive entries are read-only: an edit to an unpacked file would be lost on cache cleanup
//! ([`crate::read_only::deny_write`]).

use crate::atomic_write::{Durability, write_file_atomic};
use crate::commands::cancel::CancelSignal;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::models::ImageEntry;
use crate::utils::{ext_of, is_supported_extension, path_compare_key};
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use zip::ZipArchive;

/// Extensions opened as a folder of images; `.cbr` is absent because unrar is not permissively
/// licensed.
pub const ARCHIVE_EXTENSIONS: &[&str] = &["zip", "cbz"];

/// Per-entry unpack cap against zip bombs: the declared size comes from an untrusted file.
const MAX_ENTRY_BYTES: u64 = 512 * 1024 * 1024;

/// Total unpacked data kept on disk across all open archives.
const CACHE_LIMIT_BYTES: u64 = 1024 * 1024 * 1024;

/// Eviction-exempt window after an entry's last [`ensure_ready`] check; the end of the actual
/// read (WebView, WIC, shell) is invisible to the backend.
const PROTECTED_FOR: Duration = Duration::from_secs(60);

/// Disk budget under one unpack root.
#[derive(Debug, Clone, Copy)]
pub struct CacheLimit {
    pub bytes: u64,
    /// See [`PROTECTED_FOR`].
    pub protected_for: Duration,
}

pub const DEFAULT_CACHE_LIMIT: CacheLimit = CacheLimit {
    bytes: CACHE_LIMIT_BYTES,
    protected_for: PROTECTED_FOR,
};

/// Open archives remembered, oldest dropped first. A dropped archive reopens from
/// [`SOURCE_MARKER`] on access.
const MAX_REGISTERED: usize = 8;

/// File in an unpack directory holding the source archive path; the directory name is a hash.
const SOURCE_MARKER: &str = "source.txt";

#[must_use]
pub fn is_archive_extension(extension: &str) -> bool {
    crate::utils::classify_extension(extension) == Some(crate::utils::ExtensionClass::Archive)
}

#[must_use]
pub fn is_archive_path(path: &str) -> bool {
    is_archive_extension(&ext_of(path))
}

/// Unpack root. Cached: every batch path is checked against it and `ProjectDirs` queries Windows
/// on each call.
static CACHE_ROOT: LazyLock<Option<PathBuf>> =
    LazyLock::new(|| Some(crate::app_dirs::data_local_dir()?.join("archives")));

/// Unpack roots used by this process; they identify an archive entry without the registry.
static UNPACK_ROOTS: LazyLock<RwLock<Vec<PathBuf>>> =
    LazyLock::new(|| RwLock::new(cache_root().map(Path::to_path_buf).into_iter().collect()));

fn remember_unpack_root(root: &Path) {
    let key = path_compare_key(root);
    if UNPACK_ROOTS
        .read()
        .iter()
        .any(|known| path_compare_key(known) == key)
    {
        return;
    }
    let mut roots = UNPACK_ROOTS.write();
    if !roots.iter().any(|known| path_compare_key(known) == key) {
        roots.push(root.to_path_buf());
    }
}

/// Unpack directory of the archive that contains `path`, if it lies under any unpack root.
/// Compares strings only; no disk access.
fn unpack_directory_of(path: &Path) -> Option<PathBuf> {
    let roots = UNPACK_ROOTS.read();
    let root = roots
        .iter()
        .find(|root| crate::utils::is_within(path, root))?;
    let root_key = path_compare_key(root);
    path.ancestors()
        .find(|ancestor| {
            ancestor
                .parent()
                .is_some_and(|parent| path_compare_key(parent) == root_key)
        })
        .map(Path::to_path_buf)
}

/// Writes [`SOURCE_MARKER`] if missing or stale. Failure is only logged.
fn write_source_marker(root: &Path, source: &Path) {
    let Some(source) = source.to_str() else {
        return;
    };
    let marker = root.join(SOURCE_MARKER);
    if std::fs::read(&marker).is_ok_and(|stored| stored == source.as_bytes()) {
        return;
    }
    let written = std::fs::create_dir_all(root)
        .context("Failed to create archive cache directory")
        .and_then(|()| {
            write_file_atomic(&marker, Durability::Buffered, |writer| {
                writer
                    .write_all(source.as_bytes())
                    .map_err(|e| CommandError::from(e).context("Failed to write archive source"))
            })
        });
    if let Err(error) = written {
        tracing::warn!(
            "failed to write the archive source {}: {error}",
            root.display()
        );
    }
}

fn cache_root() -> Option<&'static Path> {
    CACHE_ROOT.as_deref()
}

struct EntryRef {
    /// Comparison key of the unpacked path, used to find the entry.
    key: String,
    destination: PathBuf,
    /// Central directory index; ZIP entry names need not be unique.
    index: usize,
    size: u64,
    /// Last access in milliseconds since [`CLOCK_START`]; `0` means never.
    last_used: AtomicU64,
}

/// Live [`EntryHold`]s: entry key to the key of its unpack directory and the hold count. Kept
/// outside [`REGISTRY`], since a held archive may leave it and a reopen replaces its [`Opened`].
static HOLDS: LazyLock<Mutex<HashMap<String, (String, usize)>>> = LazyLock::new(Default::default);

impl EntryRef {
    fn touch(&self) {
        self.last_used.store(clock_ms().max(1), Ordering::Relaxed);
    }

    fn protected(&self, now: u64, protected_for: Duration) -> bool {
        if HOLDS.lock().contains_key(&self.key) {
            return true;
        }
        let used = self.last_used.load(Ordering::Relaxed);
        let window = u64::try_from(protected_for.as_millis()).unwrap_or(u64::MAX);
        used != 0 && now.saturating_sub(used) < window
    }
}

static CLOCK_START: LazyLock<Instant> = LazyLock::new(Instant::now);

fn clock_ms() -> u64 {
    u64::try_from(CLOCK_START.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Space used and allowed under one unpack root. `used` is walked once, then counted; cleanup
/// re-measures it.
struct CacheBudget {
    limit: CacheLimit,
    used: Mutex<Option<u64>>,
}

/// Budgets keyed by root; archives under one root share the space.
static BUDGETS: LazyLock<Mutex<HashMap<String, Arc<CacheBudget>>>> =
    LazyLock::new(Default::default);

fn budget_for(cache_root: &Path, limit: CacheLimit) -> Arc<CacheBudget> {
    Arc::clone(
        BUDGETS
            .lock()
            .entry(path_compare_key(cache_root))
            .or_insert_with(|| {
                Arc::new(CacheBudget {
                    limit,
                    used: Mutex::new(None),
                })
            }),
    )
}

struct Opened {
    source: PathBuf,
    root: PathBuf,
    /// Unpack root that contains [`Opened::root`].
    cache_root: PathBuf,
    budget: Arc<CacheBudget>,
    /// Modification time of the archive itself, used as the date of all its entries.
    modified: u64,
    entries: Vec<EntryRef>,
    /// Indices of entries on disk; separate from [`Opened::zip`] so checks never wait on an unpack.
    ready: RwLock<HashSet<usize>>,
    /// Kept open to skip re-parsing the central directory; serialized by [`Opened::gate`].
    zip: Mutex<ZipArchive<BufReader<File>>>,
    gate: ExtractGate,
}

/// Who is waiting for an entry to be unpacked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Urgency {
    /// Display commands: frame, page, eyedropper, file info.
    Shown,
    /// Thumbnails and prefetch.
    Background,
}

#[derive(Clone, Copy)]
enum Abort<'a> {
    Never,
    /// Waiters recheck it when [`ExtractGate::wake`] runs.
    Signal(&'a CancelSignal),
    /// A condition that wakes nobody, so waiters poll it.
    Polled(&'a dyn Fn() -> bool),
}

impl<'a> Abort<'a> {
    fn of(stop: Option<&'a CancelSignal>) -> Self {
        stop.map_or(Self::Never, Self::Signal)
    }

    fn raised(self) -> bool {
        match self {
            Self::Never => false,
            Self::Signal(stop) => stop.is_cancelled(),
            Self::Polled(abandoned) => abandoned(),
        }
    }

    fn interrupted(self) -> CommandResult<()> {
        if self.raised() {
            return Err(crate::commands::cancel::cancelled_error());
        }
        Ok(())
    }
}

const ABORT_POLL: Duration = Duration::from_millis(50);

/// Per-archive unpack queue, one at a time; display unpacks go before background ones.
#[derive(Default)]
struct ExtractGate {
    state: Mutex<GateState>,
    released: parking_lot::Condvar,
    /// Signals a new waiter, so tests order threads by the queue itself.
    #[cfg(test)]
    arrived: parking_lot::Condvar,
}

#[derive(Default)]
struct GateState {
    busy: bool,
    shown_waiting: usize,
    #[cfg(test)]
    waiting: usize,
}

/// Right to one unpack; released on drop.
struct ExtractTurn<'a>(&'a ExtractGate);

impl ExtractGate {
    /// Takes the queue only if free now. Waiting on another archive's queue while holding ours can
    /// deadlock.
    fn try_enter(&self) -> Option<ExtractTurn<'_>> {
        let mut state = self.state.lock();
        if state.busy || state.shown_waiting > 0 {
            return None;
        }
        state.busy = true;
        Some(ExtractTurn(self))
    }

    fn enter(&self, urgency: Urgency, abort: Abort<'_>) -> CommandResult<ExtractTurn<'_>> {
        let mut state = self.state.lock();
        let shown = urgency == Urgency::Shown;
        if shown {
            state.shown_waiting += 1;
        }
        #[cfg(test)]
        {
            state.waiting += 1;
            self.arrived.notify_all();
        }
        let mut cancelled = false;
        while state.busy || (!shown && state.shown_waiting > 0) {
            if abort.raised() {
                cancelled = true;
                break;
            }
            match abort {
                Abort::Polled(_) => {
                    self.released.wait_for(&mut state, ABORT_POLL);
                }
                Abort::Never | Abort::Signal(_) => self.released.wait(&mut state),
            }
        }
        #[cfg(test)]
        {
            state.waiting -= 1;
        }
        if shown {
            state.shown_waiting -= 1;
        }
        if cancelled {
            drop(state);
            // Background waiters may have stood behind this shown one.
            self.released.notify_all();
            return Err(crate::commands::cancel::cancelled_error());
        }
        state.busy = true;
        Ok(ExtractTurn(self))
    }

    /// Lets waiters recheck their cancellation. The lock orders the wake after a waiter's check.
    fn wake(&self) {
        let _state = self.state.lock();
        self.released.notify_all();
    }

    /// Blocks until `count` threads wait in [`ExtractGate::enter`].
    #[cfg(test)]
    fn await_waiters(&self, count: usize) {
        let mut state = self.state.lock();
        while state.waiting < count {
            self.arrived.wait(&mut state);
        }
    }
}

impl Drop for ExtractTurn<'_> {
    fn drop(&mut self) {
        self.0.state.lock().busy = false;
        self.0.released.notify_all();
    }
}

static REGISTRY: LazyLock<RwLock<Vec<Arc<Opened>>>> = LazyLock::new(|| RwLock::new(Vec::new()));

/// Directory name hashed from archive path, full modification time, size and a digest of the
/// listed entries' CRC and size, which separates a repack that keeps size and time.
fn cache_dir_name(source: &Path, metadata: &std::fs::Metadata, entries_version: u64) -> String {
    let modified = crate::utils::since_unix_epoch(metadata.modified()).map_or(0, |d| d.as_nanos());
    let key = format!(
        "{}|{modified}|{}|{entries_version:016x}",
        path_compare_key(source),
        metadata.len()
    );
    format!("{:016x}", xxhash_rust::xxh3::xxh3_64(key.as_bytes()))
}

/// Destination of an entry, keeping the archive layout (`ch01/001.jpg`, `ch02/001.jpg`).
fn entry_destination(root: &Path, name: &Path) -> Option<PathBuf> {
    let mut destination = root.to_path_buf();
    for component in name.components() {
        let std::path::Component::Normal(part) = component else {
            return None;
        };
        let part = part.to_str()?;
        // Win32 treats device names as special in any segment: `.../NUL/001.jpg` is invalid.
        crate::utils::validate_file_name(part).ok()?;
        destination.push(part);
    }
    Some(destination)
}

/// macOS service entries: the `__MACOSX` directory and `._name` metadata files, which carry an
/// image extension but are not images.
fn is_service_entry(name: &Path) -> bool {
    name.components().any(|component| {
        let std::path::Component::Normal(part) = component else {
            return true;
        };
        let Some(part) = part.to_str() else {
            return true;
        };
        part == "__MACOSX" || part.starts_with("._")
    })
}

/// Image from the central directory whose final path is not chosen yet.
struct Candidate {
    index: usize,
    destination: PathBuf,
    file_name: String,
    extension: String,
    size: u64,
}

fn directories_above<'a>(
    destinations: impl IntoIterator<Item = &'a PathBuf>,
    root: &Path,
) -> HashSet<String> {
    let mut directories = HashSet::new();
    for destination in destinations {
        for directory in destination.ancestors().skip(1) {
            if directory == root || !directories.insert(path_compare_key(directory)) {
                break;
            }
        }
    }
    directories
}

/// Path for an entry whose unpack path is taken: a `~index` directory, with paths in `reserved`
/// skipped. ZIP allows `A.png` beside `a.png` and `a.png` beside `a.png/01.png`, Windows does not.
fn collision_destination(
    root: &Path,
    index: usize,
    file_name: &str,
    reserved: &HashSet<String>,
    claimed: &mut HashSet<String>,
) -> (PathBuf, String) {
    let mut attempt = 0usize;
    loop {
        let directory = if attempt == 0 {
            format!("~{index}")
        } else {
            format!("~{index}-{attempt}")
        };
        let destination = root.join(directory).join(file_name);
        let key = path_compare_key(&destination);
        if !reserved.contains(&key) && claimed.insert(key.clone()) {
            return (destination, key);
        }
        attempt += 1;
    }
}

fn unreadable(source: &Path, detail: impl std::fmt::Display) -> CommandError {
    CommandError::new(
        ErrorCode::ArchiveUnreadable,
        format!("Failed to read archive {}: {detail}", source.display()),
    )
}

/// Opens an archive and lists its images. Only the central directory is read.
pub fn open(source: &str) -> CommandResult<Vec<ImageEntry>> {
    let cache_root = cache_root().ok_or_else(|| {
        CommandError::new(
            ErrorCode::ArchiveUnreadable,
            "No place to unpack the archive: application data directory is unavailable",
        )
    })?;
    open_at(source, cache_root)
}

/// [`open`] with an explicit unpack root, so tests do not write into the profile.
pub fn open_at(source: &str, cache_root: &Path) -> CommandResult<Vec<ImageEntry>> {
    open_with_limit(source, cache_root, DEFAULT_CACHE_LIMIT)
}

/// [`open_at`] with an explicit budget. The first open under a root sets its budget.
pub fn open_with_limit(
    source: &str,
    cache_root: &Path,
    limit: CacheLimit,
) -> CommandResult<Vec<ImageEntry>> {
    let source = Path::new(source);
    let file = File::open(source).context("Failed to open archive")?;
    let metadata = file.metadata().context("Failed to read archive metadata")?;
    let modified = crate::utils::modified_unix_secs(&metadata);
    let created = crate::utils::created_unix_secs(&metadata);
    let zip = ZipArchive::new(BufReader::new(file)).map_err(|e| unreadable(source, e))?;

    let mut candidates = Vec::new();
    let mut entries_version = xxhash_rust::xxh3::Xxh3::new();
    for index in 0..zip.len() {
        // `by_index_raw` would seek to the local header of every entry.
        let entry = zip
            .by_index_data(index)
            .map_err(|e| unreadable(source, e))?;
        if entry.is_dir() {
            continue;
        }
        let Some(name) = entry.enclosed_name() else {
            continue;
        };
        if is_service_entry(&name) {
            continue;
        }
        let extension = ext_of(&name);
        if !is_supported_extension(&extension) {
            continue;
        }
        let Some(relative) = entry_destination(Path::new(""), &name) else {
            continue;
        };
        let Some(file_name) = name.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        entries_version.update(&(index as u64).to_le_bytes());
        entries_version.update(&entry.crc32().to_le_bytes());
        entries_version.update(&entry.size().to_le_bytes());
        entries_version.update(relative.as_os_str().as_encoded_bytes());
        candidates.push(Candidate {
            index,
            destination: relative,
            file_name: file_name.to_string(),
            extension,
            size: entry.size(),
        });
    }

    let root = cache_root.join(cache_dir_name(source, &metadata, entries_version.digest()));
    for candidate in &mut candidates {
        candidate.destination = root.join(&candidate.destination);
    }

    let marker = root.join(SOURCE_MARKER);
    let directories = directories_above(
        candidates.iter().map(|candidate| &candidate.destination),
        &root,
    );
    let mut reserved = directories.clone();
    reserved.extend(
        candidates
            .iter()
            .map(|candidate| path_compare_key(&candidate.destination)),
    );
    let mut claimed = HashSet::with_capacity(candidates.len());
    let mut entries = Vec::with_capacity(candidates.len());
    let mut images = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let Candidate {
            index,
            mut destination,
            file_name,
            extension,
            size,
        } = candidate;
        let mut key = path_compare_key(&destination);
        if directories.contains(&key)
            || crate::utils::is_within(&destination, &marker)
            || !claimed.insert(key.clone())
        {
            (destination, key) =
                collision_destination(&root, index, &file_name, &reserved, &mut claimed);
        }

        images.push(ImageEntry {
            path: destination.to_string_lossy().to_string(),
            name: file_name,
            is_raw: crate::utils::is_raw_format(&extension),
            is_archive: false,
            extension,
            size,
            // ZIP stores MS-DOS times without a time zone, so every entry gets the archive dates.
            modified,
            created,
        });
        entries.push(EntryRef {
            key,
            destination,
            index,
            size,
            last_used: AtomicU64::new(0),
        });
    }

    images.sort_by(|a, b| natord::compare_ignore_case(&a.name, &b.name));
    // `locate` binary-searches by key.
    entries.sort_by(|left, right| left.key.cmp(&right.key));

    remember_unpack_root(cache_root);
    // Register before writing the marker: cleanup may delete an unregistered directory with it.
    let marker_root = root.clone();
    let opened = match registered(&root) {
        Some(opened) => {
            if let Some(mut stale) = opened.zip.try_lock() {
                *stale = zip;
            }
            opened
        }
        None => Arc::new(Opened {
            source: source.to_path_buf(),
            ready: RwLock::new(unpacked_entries(&root, &entries)),
            root,
            cache_root: cache_root.to_path_buf(),
            budget: budget_for(cache_root, limit),
            modified,
            entries,
            zip: Mutex::new(zip),
            gate: ExtractGate::default(),
        }),
    };
    register(opened);
    write_source_marker(&marker_root, source);

    Ok(images)
}

fn unpacked_entries(root: &Path, entries: &[EntryRef]) -> HashSet<usize> {
    walkdir::WalkDir::new(root)
        .into_iter()
        .flatten()
        .filter_map(|file| {
            let key = path_compare_key(file.path());
            let slot = entries
                .binary_search_by(|entry| entry.key.as_str().cmp(&key))
                .ok()?;
            let metadata = file.metadata().ok()?;
            (metadata.is_file() && metadata.len() == entries[slot].size).then_some(slot)
        })
        .collect()
}

fn registered(root: &Path) -> Option<Arc<Opened>> {
    let key = path_compare_key(root);
    REGISTRY
        .read()
        .iter()
        .find(|opened| path_compare_key(&opened.root) == key)
        .cloned()
}

fn register(opened: Arc<Opened>) {
    let key = path_compare_key(&opened.root);
    let mut registry = REGISTRY.write();
    registry.retain(|existing| path_compare_key(&existing.root) != key);
    registry.insert(0, opened);
    registry.truncate(MAX_REGISTERED);
}

/// Finds an archive entry by unpacked path without touching the disk.
fn locate(path: &str) -> Option<(Arc<Opened>, usize)> {
    let registry = REGISTRY.read();
    if registry.is_empty() {
        return None;
    }
    let key = path_compare_key(Path::new(path));
    for opened in registry.iter() {
        if let Ok(slot) = opened
            .entries
            .binary_search_by(|entry| entry.key.as_str().cmp(&key))
        {
            return Some((Arc::clone(opened), slot));
        }
    }
    None
}

/// Whether the path is an archive entry (read-only), checked against unpack roots.
#[must_use]
pub fn is_archive_entry(path: &str) -> bool {
    unpack_directory_of(Path::new(path)).is_some()
}

/// Entry size and date from the central directory; keeps thumbnail cache keys stable.
#[must_use]
pub fn entry_stat(path: &str) -> Option<(u64, u64)> {
    let (opened, slot) = locate(path)?;
    Some((opened.entries[slot].size, opened.modified))
}

/// Archive an unpacked file came from; the entry's "folder" for the viewer.
#[must_use]
pub fn owner_of(path: &str) -> Option<PathBuf> {
    locate(path).map(|(opened, _)| opened.source.clone())
}

/// Unpacks an archive entry if not on disk. Commands that read a file by path call it first;
/// work runs in [`tokio::task::spawn_blocking`].
pub async fn ensure_ready(path: &str) -> CommandResult<()> {
    ensure_ready_cancellable(path, None).await
}

/// [`ensure_ready`] that `stop` interrupts both in the queue and during the unpack. `None` means
/// not cancellable.
pub async fn ensure_ready_cancellable(
    path: &str,
    stop: Option<&CancelSignal>,
) -> CommandResult<()> {
    if !is_archive_entry(path) {
        return Ok(());
    }
    spawn_ready(path, Urgency::Shown, stop).await
}

/// [`ensure_ready_cancellable`] for prefetch: display unpacks go first.
pub async fn ensure_ready_in_background(path: &str, stop: &CancelSignal) -> CommandResult<()> {
    if !is_archive_entry(path) {
        return Ok(());
    }
    spawn_ready(path, Urgency::Background, Some(stop)).await
}

async fn spawn_ready(
    path: &str,
    urgency: Urgency,
    stop: Option<&CancelSignal>,
) -> CommandResult<()> {
    // The watch lives in the blocking task: a caller that stops awaiting may cancel only later.
    let watch = stop.map(wake_queues_on_cancel);
    let (path, stop) = (path.to_string(), stop.cloned());
    crate::blocking::spawn(move || {
        let _watch = watch;
        ensure_ready_as(&path, urgency, Abort::of(stop.as_ref()))
    })
    .await
    .context("Archive task failed")?
}

/// Wakes the unpack queues of open archives when `stop` fires, until the guard drops.
fn wake_queues_on_cancel(stop: &CancelSignal) -> tokio_util::sync::DropGuard {
    let finished = tokio_util::sync::CancellationToken::new();
    let (stop, watched) = (stop.clone(), finished.clone());
    tokio::spawn(async move {
        tokio::select! {
            () = stop.cancelled() => {
                let open: Vec<Arc<Opened>> = REGISTRY.read().clone();
                for opened in open {
                    opened.gate.wake();
                }
            }
            () = watched.cancelled() => {}
        }
    });
    finished.drop_guard()
}

/// [`ensure_ready`] for background work on a blocking thread (thumbnails, prefetch); display
/// unpacks go first.
pub fn ensure_ready_blocking(path: &str) -> CommandResult<()> {
    ensure_ready_as(path, Urgency::Background, Abort::Never)
}

/// [`ensure_ready_blocking`] that fails with [`ErrorCode::Cancelled`] once `abandoned` holds.
pub fn ensure_ready_unless(path: &str, abandoned: &dyn Fn() -> bool) -> CommandResult<()> {
    ensure_ready_as(path, Urgency::Background, Abort::Polled(abandoned))
}

fn ensure_ready_as(path: &str, urgency: Urgency, abort: Abort<'_>) -> CommandResult<()> {
    match locate_or_reopen(path)? {
        Some((opened, slot)) => ready_entry(&opened, slot, urgency, abort),
        None => Ok(()),
    }
}

fn locate_or_reopen(path: &str) -> CommandResult<Option<(Arc<Opened>, usize)>> {
    match locate(path) {
        Some(found) => Ok(Some(found)),
        None => reopen(path),
    }
}

fn ready_entry(
    opened: &Opened,
    slot: usize,
    urgency: Urgency,
    abort: Abort<'_>,
) -> CommandResult<()> {
    opened.entries[slot].touch();
    if is_unpacked(opened, slot) {
        return Ok(());
    }
    extract(opened, slot, urgency, abort)
}

/// Checks the disk too: another program may clean the unpack directory.
fn is_unpacked(opened: &Opened, slot: usize) -> bool {
    opened.ready.read().contains(&slot) && opened.entries[slot].destination.is_file()
}

/// An archive entry kept on disk past [`CacheLimit::protected_for`] until dropped. Empty for a
/// path outside archives.
pub struct EntryHold(Option<String>);

impl Drop for EntryHold {
    fn drop(&mut self) {
        let Some(key) = &self.0 else { return };
        let mut holds = HOLDS.lock();
        if let Some((_, count)) = holds.get_mut(key) {
            *count -= 1;
            if *count == 0 {
                holds.remove(key);
            }
        }
    }
}

/// Unpacks `path` on a blocking thread and keeps it until the hold drops. The hold is taken first,
/// so eviction cannot slip in between.
pub fn hold_blocking(path: &str) -> CommandResult<EntryHold> {
    let Some(directory) = unpack_directory_of(Path::new(path)) else {
        return Ok(EntryHold(None));
    };
    let key = path_compare_key(Path::new(path));
    HOLDS
        .lock()
        .entry(key.clone())
        .or_insert_with(|| (path_compare_key(&directory), 0))
        .1 += 1;
    let hold = EntryHold(Some(key));
    ensure_ready_as(path, Urgency::Shown, Abort::Never)?;
    Ok(hold)
}

/// Re-registers the dropped archive owning `path`. `None` if the path is not an entry or its file
/// exists; an unrestorable archive yields [`ErrorCode::ArchiveEntryLost`].
fn reopen(path: &str) -> CommandResult<Option<(Arc<Opened>, usize)>> {
    let Some(directory) = unpack_directory_of(Path::new(path)) else {
        return Ok(None);
    };
    if Path::new(path).exists() {
        return Ok(None);
    }
    let lost = |detail: &dyn std::fmt::Display| {
        CommandError::new(
            ErrorCode::ArchiveEntryLost,
            format!("Archive entry {path} cannot be unpacked again: {detail}"),
        )
    };
    let source = std::fs::read_to_string(directory.join(SOURCE_MARKER))
        .map_err(|e| lost(&format_args!("archive source is unknown: {e}")))?;
    let cache_root = directory.parent().ok_or_else(|| lost(&"no unpack root"))?;
    open_at(&source, cache_root).map_err(|e| lost(&e))?;
    locate(path)
        .map(Some)
        .ok_or_else(|| lost(&"the archive has changed since it was opened"))
}

/// Fails the read once `abort` is raised, which aborts the atomic write of an unpack.
struct Interruptible<'a, R> {
    inner: R,
    abort: Abort<'a>,
}

impl<R: Read> Read for Interruptible<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.abort.raised() {
            return Err(std::io::Error::other("archive unpack cancelled"));
        }
        self.inner.read(buffer)
    }
}

fn extract(opened: &Opened, slot: usize, urgency: Urgency, abort: Abort<'_>) -> CommandResult<()> {
    // Recheck under the queue: a waiting thread usually waited for this same entry.
    let _turn = opened.gate.enter(urgency, abort)?;
    let mut zip = opened.zip.lock();
    if is_unpacked(opened, slot) {
        return Ok(());
    }
    abort.interrupted()?;

    let expected = &opened.entries[slot];
    // Not in the condition below: eviction locks the budget first, then `ready`.
    let disappeared = opened.ready.write().remove(&slot);
    if disappeared && let Some(used) = opened.budget.used.lock().as_mut() {
        *used = used.saturating_sub(expected.size);
    }
    // Unpacked by an earlier open; the size check rejects an unrelated file of the same name.
    if std::fs::metadata(&expected.destination).is_ok_and(|m| m.len() == expected.size) {
        opened.ready.write().insert(slot);
        return Ok(());
    }

    if expected.size > MAX_ENTRY_BYTES {
        return Err(CommandError::new(
            ErrorCode::FileTooLarge,
            format!(
                "Archive entry {} is {} bytes, limit is {MAX_ENTRY_BYTES}",
                expected.destination.display(),
                expected.size
            ),
        )
        .with("maxBytes", MAX_ENTRY_BYTES.to_string()));
    }

    make_room(opened, expected.size);

    let index = expected.index;
    let mut entry = zip.by_index(index).map_err(|e| {
        CommandError::new(
            ErrorCode::ArchiveEntryLost,
            format!(
                "Entry {index} is gone from {}: {e}",
                opened.source.display()
            ),
        )
    })?;

    if let Some(parent) = expected.destination.parent() {
        std::fs::create_dir_all(parent).context("Failed to create archive cache directory")?;
    }

    // The decompression stream can yield more than the declared size.
    let mut limited = Interruptible {
        inner: Read::take(&mut entry, MAX_ENTRY_BYTES),
        abort,
    };
    let mut written = 0;
    write_file_atomic(&expected.destination, Durability::Buffered, |writer| {
        written = std::io::copy(&mut limited, writer).map_err(|e| {
            abort
                .interrupted()
                .err()
                .unwrap_or_else(|| CommandError::from(e).context("Failed to unpack archive entry"))
        })?;
        Ok(())
    })?;

    if let Some(used) = opened.budget.used.lock().as_mut() {
        *used = used.saturating_add(written);
    }
    opened.ready.write().insert(slot);
    Ok(())
}

/// Frees room under the archive's root for an entry of `needed` bytes. Called under this
/// archive's queue.
fn make_room(opened: &Opened, needed: u64) {
    let mut used = opened.budget.used.lock();
    let current = *used.get_or_insert_with(|| directory_size(&opened.cache_root));
    if current.saturating_add(needed) > opened.budget.limit.bytes {
        *used = Some(evict(
            &opened.cache_root,
            opened.budget.limit,
            needed,
            current,
            Some(opened),
        ));
    }
}

/// Evicts until `used` plus `needed` fits `limit`: unregistered archive directories first, then
/// entries outside [`CacheLimit::protected_for`]. `current` already holds its queue.
fn evict(
    cache_root: &Path,
    limit: CacheLimit,
    needed: u64,
    mut used: u64,
    current: Option<&Opened>,
) -> u64 {
    let fits = |used: u64| used.saturating_add(needed) <= limit.bytes;
    if fits(used) {
        return used;
    }

    let mut closed: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(cache_root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| {
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (modified, entry.path())
        })
        .collect();
    closed.sort_by_key(|(modified, _)| *modified);
    for (_, directory) in closed {
        if fits(used) {
            return used;
        }
        let key = path_compare_key(&directory);
        // Held across the removal, so a new hold waits until the directory is gone.
        let holds = HOLDS.lock();
        if holds.values().any(|(root, _)| *root == key) {
            continue;
        }
        let registry = REGISTRY.read();
        if registry
            .iter()
            .any(|opened| path_compare_key(&opened.root) == key)
        {
            continue;
        }
        let size = directory_size(&directory);
        if std::fs::remove_dir_all(&directory).is_ok() {
            used = used.saturating_sub(size);
        }
    }

    let cache_key = path_compare_key(cache_root);
    let now = clock_ms();
    let open: Vec<Arc<Opened>> = REGISTRY
        .read()
        .iter()
        .filter(|opened| path_compare_key(&opened.cache_root) == cache_key)
        .cloned()
        .collect();
    let mut stale: Vec<(u64, &Arc<Opened>, usize)> = open
        .iter()
        .flat_map(|opened| {
            let ready = opened.ready.read();
            ready
                .iter()
                .filter(|&&slot| !opened.entries[slot].protected(now, limit.protected_for))
                .map(|&slot| {
                    let entry = &opened.entries[slot];
                    (entry.last_used.load(Ordering::Relaxed), opened, slot)
                })
                .collect::<Vec<_>>()
        })
        .collect();
    stale.sort_by_key(|(last_used, _, _)| *last_used);
    for (_, opened, slot) in stale {
        if fits(used) {
            break;
        }
        let own = current.is_some_and(|current| std::ptr::eq(current, opened.as_ref()));
        let _turn = if own {
            None
        } else {
            match opened.gate.try_enter() {
                Some(turn) => Some(turn),
                None => continue,
            }
        };
        // Remove from `ready` before rechecking access: a later accessor unpacks it again.
        let entry = &opened.entries[slot];
        if !opened.ready.write().remove(&slot) {
            continue;
        }
        if entry.protected(clock_ms(), limit.protected_for) {
            opened.ready.write().insert(slot);
            continue;
        }
        if std::fs::remove_file(&entry.destination).is_ok() {
            used = used.saturating_sub(entry.size);
        }
    }
    used
}

/// Removes unpacked data over the limit following the rules of [`evict`].
pub fn gc() {
    let Some(root) = cache_root() else { return };
    gc_at(root, DEFAULT_CACHE_LIMIT.bytes);
}

/// [`gc`] with an explicit root and limit; re-measures usage into the root's budget.
pub fn gc_at(root: &Path, limit_bytes: u64) {
    if !root.is_dir() {
        return;
    }
    let budget = BUDGETS.lock().get(&path_compare_key(root)).cloned();
    let limit = CacheLimit {
        bytes: limit_bytes,
        protected_for: budget
            .as_ref()
            .map_or(PROTECTED_FOR, |budget| budget.limit.protected_for),
    };
    let mut held = budget.as_ref().map(|budget| budget.used.lock());
    let used = evict(root, limit, 0, directory_size(root), None);
    if let Some(held) = held.as_mut() {
        **held = Some(used);
    }
}

fn directory_size(path: &Path) -> u64 {
    walkdir::WalkDir::new(path)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.metadata().ok())
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_entries_of_a_mac_archive_are_skipped() {
        assert!(is_service_entry(Path::new("__MACOSX/ch01/._001.jpg")));
        assert!(is_service_entry(Path::new("ch01/._001.jpg")));
        assert!(!is_service_entry(Path::new("ch01/001.jpg")));
    }

    #[test]
    fn an_entry_cannot_escape_the_unpack_directory() {
        let root = Path::new(r"C:\cache\abc");

        assert_eq!(
            entry_destination(root, Path::new("ch01/001.jpg")),
            Some(root.join("ch01").join("001.jpg"))
        );
        assert_eq!(entry_destination(root, Path::new("../001.jpg")), None);
        assert_eq!(entry_destination(root, Path::new("/etc/passwd")), None);
        assert_eq!(entry_destination(root, Path::new("ch01/NUL.jpg")), None);
    }

    #[test]
    fn a_shown_entry_is_unpacked_before_waiting_background_ones() {
        let gate = Arc::new(ExtractGate::default());
        let order = Arc::new(Mutex::new(Vec::new()));
        let running = gate.enter(Urgency::Background, Abort::Never);

        let waiter = |urgency: Urgency| {
            let (gate, order) = (Arc::clone(&gate), Arc::clone(&order));
            std::thread::spawn(move || {
                let _turn = gate.enter(urgency, Abort::Never);
                order.lock().push(urgency);
            })
        };
        let background = waiter(Urgency::Background);
        gate.await_waiters(1);
        let shown = waiter(Urgency::Shown);
        gate.await_waiters(2);
        drop(running);
        background.join().expect("join background");
        shown.join().expect("join shown");

        assert_eq!(*order.lock(), [Urgency::Shown, Urgency::Background]);
    }

    #[test]
    fn a_cancelled_waiter_leaves_the_queue_without_waiting_for_the_unpack() {
        let gate = Arc::new(ExtractGate::default());
        let running = gate
            .enter(Urgency::Background, Abort::Never)
            .expect("enter free queue");
        let stop = CancelSignal::new();
        let waiter = {
            let (gate, stop) = (Arc::clone(&gate), stop.clone());
            std::thread::spawn(move || {
                gate.enter(Urgency::Shown, Abort::Signal(&stop))
                    .map(drop)
                    .map_err(|error| error.code())
            })
        };
        gate.await_waiters(1);

        stop.cancel();
        gate.wake();

        assert_eq!(
            waiter.join().expect("join waiter"),
            Err(ErrorCode::Cancelled)
        );
        drop(running);
    }

    #[test]
    fn a_background_waiter_nobody_needs_leaves_the_queue_by_itself() {
        let gate = Arc::new(ExtractGate::default());
        let running = gate
            .enter(Urgency::Background, Abort::Never)
            .expect("enter free queue");
        let abandoned = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let waiter = {
            let (gate, abandoned) = (Arc::clone(&gate), Arc::clone(&abandoned));
            std::thread::spawn(move || {
                let abandoned = || abandoned.load(Ordering::Relaxed);
                gate.enter(Urgency::Background, Abort::Polled(&abandoned))
                    .map(drop)
                    .map_err(|error| error.code())
            })
        };
        gate.await_waiters(1);

        abandoned.store(true, Ordering::Relaxed);

        assert_eq!(
            waiter.join().expect("join waiter"),
            Err(ErrorCode::Cancelled)
        );
        drop(running);
    }

    #[test]
    fn archive_extensions_are_case_insensitive() {
        assert!(is_archive_path(r"D:\books\Volume 1.CBZ"));
        assert!(is_archive_path(r"D:\books\photos.zip"));
        assert!(!is_archive_path(r"D:\books\photo.jpg"));
    }
}
