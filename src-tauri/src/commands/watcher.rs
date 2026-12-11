use crate::error::{CommandResult, ErrorContext};
use crate::utils::path_compare_key;
use notify::event::{ModifyKind, RemoveKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio_util::sync::CancellationToken;

pub(crate) struct WatcherInner {
    /// Shared with the timer task, which adds directories that become available later.
    _watcher: Arc<Mutex<RecommendedWatcher>>,
    cancel: CancellationToken,
    /// Set and cleared with the watcher under the slot lock.
    stems: Option<StemRoots>,
}

/// Gallery directories and recursion for [`crate::xmp::watch_stem_counts`].
struct StemRoots {
    roots: Vec<PathBuf>,
    recursive: bool,
    /// Receives the generation on install. Shared with the emitter, which reports roots lost and
    /// regained under it ([`crate::xmp::set_stem_root_watched`]).
    generation: Arc<AtomicU64>,
}

#[derive(Default)]
struct WatcherSlot {
    revision: u64,
    inner: Option<WatcherInner>,
}

/// The current folder's watcher and a revision bumped on every start and stop. A start installs
/// only if the revision is unchanged, so a slow old start cannot replace a newer watcher.
#[derive(Default)]
pub struct WatcherState(Mutex<WatcherSlot>);

/// Right to install a watcher, issued by [`WatcherState::begin`].
#[must_use]
struct WatchTicket(u64);

impl WatcherState {
    fn begin(&self) -> WatchTicket {
        WatchTicket(self.stop())
    }

    /// Installs the watcher unless the revision changed since the ticket was issued; a stale
    /// watcher is dropped and `false` returned.
    #[must_use]
    fn install(&self, ticket: WatchTicket, inner: WatcherInner) -> bool {
        let mut slot = self.0.lock();
        let current = slot.revision == ticket.0;
        if current {
            if let Some(stems) = &inner.stems {
                let generation =
                    crate::xmp::watch_stem_counts(stems.roots.clone(), stems.recursive);
                stems.generation.store(generation, Ordering::Release);
            }
            slot.inner = Some(inner);
        }
        current
    }

    /// Drops the watcher and returns the new revision.
    fn stop(&self) -> u64 {
        let mut slot = self.0.lock();
        slot.revision = slot.revision.wrapping_add(1);
        if slot.inner.take().is_some_and(|inner| inner.stems.is_some()) {
            crate::xmp::unwatch_stem_counts();
        }
        slot.revision
    }
}

impl Drop for WatcherInner {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Silence after which accumulated changes go to the frontend. An editor saving via delete and
/// create emits the pair within milliseconds; emitting between them would show a missing file.
const QUIET: Duration = Duration::from_millis(300);

/// Upper bound on the delay: copying thousands of files emits events without pauses.
const MAX_DELAY: Duration = Duration::from_secs(2);

const TICK: Duration = Duration::from_millis(100);

const MAX_PENDING_PATHS: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Change {
    Appeared,
    Disappeared,
    Touched,
}

/// Net result for a path over the window: whether it existed before the first event and after
/// the last.
struct NetChange {
    existed_before: bool,
    exists_now: bool,
}

/// Folds events per path. "Removed + created" becomes "modified" (editors that save through a
/// temporary file and rename). A file created and removed within the window is not reported.
#[derive(Default)]
struct Coalescer {
    pending: HashMap<PathBuf, NetChange>,
    first_at: Option<Instant>,
    last_at: Option<Instant>,
}

impl Coalescer {
    fn record(&mut self, path: PathBuf, change: Change, at: Instant) {
        let exists_now = change != Change::Disappeared;
        self.pending
            .entry(path)
            .and_modify(|net| net.exists_now = exists_now)
            .or_insert(NetChange {
                existed_before: change != Change::Appeared,
                exists_now,
            });
        self.first_at.get_or_insert(at);
        self.last_at = Some(at);
    }

    fn is_due(&self, now: Instant) -> bool {
        let (Some(first), Some(last)) = (self.first_at, self.last_at) else {
            return false;
        };
        self.pending.len() >= MAX_PENDING_PATHS
            || now.saturating_duration_since(last) >= QUIET
            || now.saturating_duration_since(first) >= MAX_DELAY
    }

    fn take(&mut self) -> Vec<PathBuf> {
        self.first_at = None;
        self.last_at = None;
        self.pending
            .drain()
            .filter(|(_, net)| net.existed_before || net.exists_now)
            .map(|(path, _)| path)
            .collect()
    }
}

/// A rename counts as the old name disappearing and the new one appearing, so it folds the same
/// way as a save-over via rename.
fn changes(event: Event) -> Vec<(PathBuf, Change)> {
    let uniform = |change: Change, paths: Vec<PathBuf>| {
        paths.into_iter().map(|path| (path, change)).collect()
    };
    match event.kind {
        EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {
            uniform(Change::Appeared, event.paths)
        }
        EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
            uniform(Change::Disappeared, event.paths)
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => {
            let mut paths = event.paths.into_iter();
            paths
                .next()
                .map(|from| (from, Change::Disappeared))
                .into_iter()
                .chain(paths.map(|to| (to, Change::Appeared)))
                .collect()
        }
        EventKind::Modify(_) => uniform(Change::Touched, event.paths),
        EventKind::Access(_) | EventKind::Any | EventKind::Other => Vec::new(),
    }
}

enum Target {
    /// The open gallery folder: all paths except echoes of own writes.
    Directory(Gallery),
    /// Files referenced by linked designer layers. Own writes are not echoes here: rotating a
    /// file from the gallery changes what the layer shows.
    LinkedFiles(LinkedFiles),
}

/// Gallery folders, walked after lost events to mark files that may have changed.
struct Gallery {
    roots: Vec<PathBuf>,
    recursive: bool,
}

impl Gallery {
    /// Bumps the content epoch of every file in `roots`. Paths are collected first so the walk does
    /// not run under the epoch table lock.
    fn mark_changed_in(&self, roots: &[PathBuf]) {
        let depth = if self.recursive { usize::MAX } else { 1 };
        let files: Vec<PathBuf> = roots
            .iter()
            .flat_map(|root| walkdir::WalkDir::new(root).max_depth(depth))
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_file())
            .map(walkdir::DirEntry::into_path)
            .collect();
        crate::content_epochs::mark_changed(files);
    }
}

/// Watched files: path comparison keys, plus the paths themselves for a full reread.
struct LinkedFiles {
    keys: HashSet<String>,
    paths: Vec<PathBuf>,
}

impl LinkedFiles {
    fn new(paths: Vec<PathBuf>) -> Self {
        let keys = paths.iter().map(|path| path_compare_key(path)).collect();
        Self { keys, paths }
    }

    fn contains(&self, path: &Path) -> bool {
        self.keys.contains(&path_compare_key(path))
    }

    /// Files whose directory is one of `directories`.
    fn within(&self, directories: &[PathBuf]) -> Vec<PathBuf> {
        let directories: HashSet<String> = directories
            .iter()
            .map(|dir| path_compare_key(dir))
            .collect();
        self.paths
            .iter()
            .filter(|path| {
                path.parent()
                    .is_some_and(|parent| directories.contains(&path_compare_key(parent)))
            })
            .cloned()
            .collect()
    }

    /// One entry per directory. Directories are watched, not files: a save via rename replaces
    /// the file and would end its watch.
    fn directories(&self) -> Vec<PathBuf> {
        let mut seen = HashSet::new();
        self.paths
            .iter()
            .filter_map(|path| path.parent())
            .filter(|parent| seen.insert(path_compare_key(parent)))
            .map(Path::to_path_buf)
            .collect()
    }
}

const DIRECTORY_EVENT: &str = "directory-changed";
/// Some gallery events in the folders it carries were lost.
const DIRECTORY_LOST_EVENT: &str = "directory-events-lost";
const LINKED_FILES_EVENT: &str = "designer-linked-files-changed";

/// Watched directories whose watch could not be set up or has ended (the directory was removed or
/// its network volume went away). The watcher's timer retries them every [`UNWATCHED_RETRY`].
struct Unwatched {
    /// Comparison keys of the directories given to the watcher. The end of any other path's
    /// watch is not tracked: a recursive watch reports removed subfolders the same way.
    roots: HashSet<String>,
    directories: Mutex<Vec<PathBuf>>,
}

impl Unwatched {
    fn new(roots: &[PathBuf]) -> Self {
        Self {
            roots: roots.iter().map(|root| path_compare_key(root)).collect(),
            directories: Mutex::default(),
        }
    }

    /// Records and returns the watched directories whose watch `result` ended: the backend
    /// stops watching a removed or unreadable directory.
    fn note_ended(&self, result: &notify::Result<Event>) -> Vec<PathBuf> {
        let ended = match result {
            Ok(event) if event.kind == EventKind::Remove(RemoveKind::Folder) => &event.paths,
            Ok(_) => return Vec::new(),
            Err(error) => &error.paths,
        };
        let mut directories = self.directories.lock();
        let mut noted = Vec::new();
        for path in ended {
            let key = path_compare_key(path);
            if self.roots.contains(&key)
                && !directories
                    .iter()
                    .any(|directory| path_compare_key(directory) == key)
            {
                directories.push(path.clone());
                noted.push(path.clone());
            }
        }
        noted
    }

    fn take(&self) -> Vec<PathBuf> {
        std::mem::take(&mut *self.directories.lock())
    }

    fn keep(&self, directories: impl IntoIterator<Item = PathBuf>) {
        self.directories.lock().extend(directories);
    }
}

struct DebouncedEmitter {
    app: AppHandle,
    coalescer: Mutex<Coalescer>,
    target: Target,
    unwatched: Unwatched,
    /// Generation of the gallery's stem counts ([`StemRoots::generation`]), `0` before install.
    stem_generation: Arc<AtomicU64>,
}

impl DebouncedEmitter {
    fn new(app: AppHandle, target: Target) -> Arc<Self> {
        let roots = match &target {
            Target::Directory(gallery) => gallery.roots.clone(),
            Target::LinkedFiles(files) => files.directories(),
        };
        Arc::new(Self {
            app,
            coalescer: Mutex::new(Coalescer::default()),
            target,
            unwatched: Unwatched::new(&roots),
            stem_generation: Arc::default(),
        })
    }

    /// Image counts per stem stay cached only while a watcher sees their directory change.
    fn set_stem_roots_watched(&self, roots: &[PathBuf], watched: bool) {
        if !matches!(self.target, Target::Directory(_)) {
            return;
        }
        let generation = self.stem_generation.load(Ordering::Acquire);
        for root in roots {
            crate::xmp::set_stem_root_watched(generation, root, watched);
        }
    }

    fn handle(self: &Arc<Self>, result: notify::Result<Event>) {
        self.set_stem_roots_watched(&self.unwatched.note_ended(&result), false);
        match result {
            // The notification buffer overflowed, so which paths changed is unknown.
            Ok(event) if event.need_rescan() => self.emit_lost(),
            Ok(event) => self.add(event),
            Err(e) => {
                tracing::error!("Watch error: {:?}", e);
                self.emit_lost();
            }
        }
    }

    /// Rejected paths are dropped before folding so they neither reach the output nor extend the
    /// quiet window.
    fn accepts(&self, path: &Path) -> bool {
        match &self.target {
            Target::Directory(_) => !crate::own_writes::is_own(path),
            Target::LinkedFiles(files) => files.contains(path),
        }
    }

    fn add(&self, event: Event) {
        let now = Instant::now();
        let overflow = {
            let mut coalescer = self.coalescer.lock();
            for (path, change) in changes(event) {
                if matches!(self.target, Target::Directory(_)) && change != Change::Touched {
                    if crate::xmp::changes_stem_counts(&path)
                        && let Some(parent) = path.parent()
                    {
                        crate::xmp::forget_stem_counts(parent);
                    }
                    crate::xmp::forget_stem_counts(&path);
                }
                if self.accepts(&path) {
                    coalescer.record(path, change, now);
                }
            }
            coalescer.pending.len() >= MAX_PENDING_PATHS
        };
        if overflow {
            self.emit_due();
        }
    }

    fn emit_due(&self) {
        let paths = {
            let mut coalescer = self.coalescer.lock();
            if !coalescer.is_due(Instant::now()) {
                return;
            }
            coalescer.take()
        };
        if paths.is_empty() {
            return;
        }

        let event = match &self.target {
            Target::Directory(_) => {
                // Before the event: the frontend re-requests the thumbnail right away.
                crate::content_epochs::mark_changed(&paths);
                DIRECTORY_EVENT
            }
            Target::LinkedFiles(_) => LINKED_FILES_EVENT,
        };
        self.emit(event, &paths);
    }

    /// Events were lost (`ReadDirectoryChangesW` buffer overflow). Linked layers get all their
    /// files; the gallery gets [`DIRECTORY_LOST_EVENT`], as no cached record can be trusted.
    fn emit_lost(self: &Arc<Self>) {
        match &self.target {
            Target::Directory(gallery) => {
                crate::xmp::forget_all_stem_counts();
                self.emit_lost_in(gallery.roots.clone());
            }
            Target::LinkedFiles(files) => self.emit(LINKED_FILES_EVENT, &files.paths),
        }
    }

    /// New content epochs for the files of `roots`, then [`DIRECTORY_LOST_EVENT`] with them.
    fn emit_lost_in(self: &Arc<Self>, roots: Vec<PathBuf>) {
        let emitter = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            if let Target::Directory(gallery) = &emitter.target {
                gallery.mark_changed_in(&roots);
                emitter.emit(DIRECTORY_LOST_EVENT, &roots);
            }
        });
    }

    /// Directories watched again. Layers reread linked files, the gallery treats their files as changed.
    fn emit_returned(self: &Arc<Self>, directories: &[PathBuf]) {
        match &self.target {
            Target::Directory(_) => {
                self.set_stem_roots_watched(directories, true);
                self.emit_lost_in(directories.to_vec());
            }
            Target::LinkedFiles(files) => {
                let paths = files.within(directories);
                if !paths.is_empty() {
                    self.emit(LINKED_FILES_EVENT, &paths);
                }
            }
        }
    }

    fn emit(&self, event: &str, paths: &[PathBuf]) {
        if let Err(e) = self.app.emit(event, paths) {
            tracing::warn!("Failed to emit {event} ({} paths): {}", paths.len(), e);
        }
    }
}

/// How often directories that are not watched are tried again: a removable or network drive may
/// come back.
const UNWATCHED_RETRY: Duration = Duration::from_secs(5);

/// Watches each directory and returns the watched ones and the failures.
fn watch_each(
    watcher: &mut impl Watcher,
    directories: Vec<PathBuf>,
    mode: RecursiveMode,
) -> (Vec<PathBuf>, Vec<(PathBuf, notify::Error)>) {
    let mut watched = Vec::with_capacity(directories.len());
    let mut failed = Vec::new();
    for directory in directories {
        match watcher.watch(&directory, mode) {
            Ok(()) => watched.push(directory),
            Err(e) => failed.push((directory, e)),
        }
    }
    (watched, failed)
}

/// Folders that cannot be watched, or whose watch ends, are retried every [`UNWATCHED_RETRY`].
/// Returns the watched folders, `None` if the start was superseded.
async fn install_watcher(
    state: &WatcherState,
    emitter: Arc<DebouncedEmitter>,
    directories: Vec<PathBuf>,
    mode: RecursiveMode,
) -> CommandResult<Option<Vec<PathBuf>>> {
    let ticket = state.begin();
    if directories.is_empty() {
        return Err("No directories to watch".into());
    }
    let emitter_clone = emitter.clone();
    let is_gallery = matches!(emitter.target, Target::Directory(_));

    // `watch` opens the directory and can block on a network or sleeping disk.
    let (watcher, watched) = tokio::task::spawn_blocking(move || -> CommandResult<_> {
        let handler = Arc::clone(&emitter);
        let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
            handler.handle(result);
        })
        .context("Failed to create watcher")?;

        let (watched, failed) = watch_each(&mut watcher, directories, mode);
        for (directory, e) in &failed {
            tracing::warn!("Failed to watch {}: {e}", directory.display());
        }
        emitter
            .unwatched
            .keep(failed.into_iter().map(|(directory, _)| directory));
        Ok((Arc::new(Mutex::new(watcher)), watched))
    })
    .await
    .context("Task failed")??;

    let cancel = CancellationToken::new();
    let timer_cancel = cancel.clone();
    let retried = Arc::downgrade(&watcher);
    let installed = state.install(
        ticket,
        WatcherInner {
            _watcher: watcher,
            cancel,
            stems: is_gallery.then(|| StemRoots {
                roots: watched.clone(),
                recursive: mode == RecursiveMode::Recursive,
                generation: Arc::clone(&emitter_clone.stem_generation),
            }),
        },
    );
    if !installed {
        return Ok(None);
    }
    let flushing = Arc::clone(&emitter_clone);
    let returning_cancel = timer_cancel.clone();
    tokio::spawn(run_timer(
        timer_cancel,
        UNWATCHED_RETRY,
        move || flushing.emit_due(),
        {
            let emitter = Arc::clone(&emitter_clone);
            move || {
                let directories = emitter.unwatched.take();
                if directories.is_empty() {
                    return None;
                }
                let watcher = retried.upgrade()?;
                Some(tokio::task::spawn_blocking(move || {
                    watch_each(&mut *watcher.lock(), directories, mode)
                }))
            }
        },
        move |(returned, failed)| {
            emitter_clone
                .unwatched
                .keep(failed.into_iter().map(|(directory, _)| directory));
            // The watcher may have been replaced while the retry ran.
            if !returned.is_empty() && !returning_cancel.is_cancelled() {
                emitter_clone.emit_returned(&returned);
            }
        },
    ));
    Ok(Some(watched))
}

/// Flushes changes every [`TICK`] and retries unwatched directories every `retry_every`, one
/// retry at a time and off the timer: `watch` on an unreachable volume can hang.
async fn run_timer<R: Send + 'static>(
    cancel: CancellationToken,
    retry_every: Duration,
    mut flush: impl FnMut(),
    mut start_retry: impl FnMut() -> Option<tokio::task::JoinHandle<R>>,
    mut finish_retry: impl FnMut(R),
) {
    let mut next_retry = Instant::now() + retry_every;
    let mut in_flight: Option<tokio::task::JoinHandle<R>> = None;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(TICK) => flush(),
            _ = cancel.cancelled() => break,
        }
        if let Some(retry) = in_flight.take_if(|retry| retry.is_finished()) {
            let Ok(result) = retry.await else {
                break;
            };
            finish_retry(result);
        }
        if in_flight.is_some() || Instant::now() < next_retry {
            continue;
        }
        next_retry = Instant::now() + retry_every;
        in_flight = start_retry();
    }
}

/// `recursive` is for galleries with files from subfolders. Afterwards abandoned temp siblings
/// are swept in the background ([`crate::atomic_write::sweep_abandoned_temp_siblings`]).
#[tauri::command]
pub async fn start_watching(
    app: AppHandle,
    watcher_state: tauri::State<'_, WatcherState>,
    directories: Vec<String>,
    recursive: bool,
) -> CommandResult<()> {
    let mode = if recursive {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    let directories: Vec<PathBuf> = directories.into_iter().map(PathBuf::from).collect();
    let emitter = DebouncedEmitter::new(
        app,
        Target::Directory(Gallery {
            roots: directories.clone(),
            recursive,
        }),
    );
    if let Some(watched) = install_watcher(&watcher_state, emitter, directories, mode).await? {
        tokio::task::spawn_blocking(move || {
            for directory in &watched {
                crate::atomic_write::sweep_abandoned_temp_siblings(directory);
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn stop_watching(watcher_state: tauri::State<'_, WatcherState>) -> CommandResult<()> {
    watcher_state.stop();
    Ok(())
}

/// Linked-layer watcher in its own slot, so changing the gallery folder does not drop it.
#[derive(Default)]
pub struct LinkedFilesWatcherState(WatcherState);

/// Watches the linked-layer files `paths`, replacing the previous set. Changes, including files
/// of a directory that becomes available, arrive as `designer-linked-files-changed`.
#[tauri::command]
pub async fn watch_linked_files(
    app: AppHandle,
    watcher_state: tauri::State<'_, LinkedFilesWatcherState>,
    paths: Vec<String>,
) -> CommandResult<()> {
    if paths.is_empty() {
        watcher_state.0.stop();
        return Ok(());
    }
    let files = LinkedFiles::new(paths.into_iter().map(PathBuf::from).collect());
    let directories = files.directories();
    let emitter = DebouncedEmitter::new(app, Target::LinkedFiles(files));
    install_watcher(
        &watcher_state.0,
        emitter,
        directories,
        RecursiveMode::NonRecursive,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, RemoveKind};

    fn event(kind: EventKind, paths: &[&str]) -> Event {
        Event {
            kind,
            paths: paths.iter().map(PathBuf::from).collect(),
            attrs: Default::default(),
        }
    }

    fn feed(coalescer: &mut Coalescer, events: Vec<Event>, at: Instant) {
        for event in events {
            for (path, change) in changes(event) {
                coalescer.record(path, change, at);
            }
        }
    }

    fn sorted(mut paths: Vec<PathBuf>) -> Vec<PathBuf> {
        paths.sort();
        paths
    }

    /// The save removes the old file, then creates the temp file and renames it over.
    #[test]
    fn a_save_through_rename_comes_out_as_one_modified_file() {
        let mut coalescer = Coalescer::default();
        let start = Instant::now();
        feed(
            &mut coalescer,
            vec![
                event(EventKind::Create(CreateKind::Any), &["C:/p/~tmp1.jpg"]),
                event(
                    EventKind::Modify(ModifyKind::Data(DataChange::Any)),
                    &["C:/p/~tmp1.jpg"],
                ),
                event(EventKind::Remove(RemoveKind::Any), &["C:/p/photo.jpg"]),
                event(
                    EventKind::Modify(ModifyKind::Name(RenameMode::From)),
                    &["C:/p/~tmp1.jpg"],
                ),
                event(
                    EventKind::Modify(ModifyKind::Name(RenameMode::To)),
                    &["C:/p/photo.jpg"],
                ),
            ],
            start,
        );

        assert!(!coalescer.is_due(start));
        assert!(coalescer.is_due(start + QUIET));
        assert_eq!(coalescer.take(), vec![PathBuf::from("C:/p/photo.jpg")]);
        assert!(!coalescer.is_due(start + QUIET));
    }

    #[test]
    fn a_rename_reports_both_names() {
        let mut coalescer = Coalescer::default();
        feed(
            &mut coalescer,
            vec![event(
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                &["C:/p/a.jpg", "C:/p/b.jpg"],
            )],
            Instant::now(),
        );

        assert_eq!(
            sorted(coalescer.take()),
            vec![PathBuf::from("C:/p/a.jpg"), PathBuf::from("C:/p/b.jpg")]
        );
    }

    /// A watcher plus a copy of its token; the token is cancelled when the watcher is dropped.
    fn watcher() -> (WatcherInner, CancellationToken) {
        let cancel = CancellationToken::new();
        let inner = WatcherInner {
            _watcher: Arc::new(Mutex::new(
                notify::recommended_watcher(|_: notify::Result<Event>| {}).expect("create watcher"),
            )),
            cancel: cancel.clone(),
            stems: None,
        };
        (inner, cancel)
    }

    /// Start A begins first and finishes last; it must not replace B's watcher.
    #[test]
    fn a_late_start_neither_replaces_a_newer_watcher_nor_revives_a_stopped_one() {
        let state = WatcherState::default();
        let ticket_a = state.begin();
        let ticket_b = state.begin();
        let (watcher_a, cancel_a) = watcher();
        let (watcher_b, cancel_b) = watcher();

        assert!(state.install(ticket_b, watcher_b));
        assert!(!state.install(ticket_a, watcher_a));
        assert!(cancel_a.is_cancelled(), "the stale watcher is destroyed");
        assert!(!cancel_b.is_cancelled(), "watcher B remains");

        let ticket_c = state.begin();
        assert!(
            cancel_b.is_cancelled(),
            "a new start cancels the previous one"
        );
        state.stop();
        let (watcher_c, cancel_c) = watcher();
        assert!(!state.install(ticket_c, watcher_c));
        assert!(cancel_c.is_cancelled());
        assert!(state.0.lock().inner.is_none(), "empty after stopping");
    }

    #[test]
    fn lost_events_give_every_watched_file_a_new_content_epoch() {
        use crate::content_epochs::current;

        let dir = tempfile::tempdir().expect("tempdir");
        let top = dir.path().join("top.png");
        let nested = dir.path().join("sub").join("nested.png");
        std::fs::create_dir(dir.path().join("sub")).expect("create sub");
        std::fs::write(&top, b"top").expect("write top");
        std::fs::write(&nested, b"nested").expect("write nested");
        let gallery = |recursive| Gallery {
            roots: vec![dir.path().to_path_buf()],
            recursive,
        };
        let (top_before, nested_before) = (current(&top), current(&nested));

        gallery(false).mark_changed_in(&gallery(false).roots);
        assert_ne!(current(&top), top_before);
        assert_eq!(current(&nested), nested_before);

        gallery(true).mark_changed_in(&gallery(true).roots);
        assert_ne!(current(&nested), nested_before);
    }

    #[test]
    fn a_returned_root_gives_new_content_epochs_only_to_its_own_files() {
        use crate::content_epochs::current;

        let dir = tempfile::tempdir().expect("tempdir");
        let (present, returned) = (dir.path().join("present"), dir.path().join("returned"));
        std::fs::create_dir(&present).expect("create present");
        std::fs::create_dir(&returned).expect("create returned");
        let (kept, replaced) = (present.join("kept.png"), returned.join("replaced.png"));
        std::fs::write(&kept, b"kept").expect("write kept");
        std::fs::write(&replaced, b"replaced").expect("write replaced");
        let gallery = Gallery {
            roots: vec![present, returned.clone()],
            recursive: false,
        };
        let (kept_before, replaced_before) = (current(&kept), current(&replaced));

        gallery.mark_changed_in(&[returned]);

        assert_eq!(current(&kept), kept_before);
        assert_ne!(current(&replaced), replaced_before);
    }

    #[test]
    fn linked_files_pass_only_their_own_paths_and_share_a_directory() {
        let files = LinkedFiles::new(vec![
            PathBuf::from("C:/art/logo.png"),
            PathBuf::from("C:/art/mark.png"),
        ]);

        assert!(files.contains(Path::new("C:/art/logo.png")));
        #[cfg(windows)]
        assert!(files.contains(Path::new(r"c:\ART\Logo.PNG")));
        assert!(!files.contains(Path::new("C:/art/other.png")));
        assert_eq!(files.directories(), vec![PathBuf::from("C:/art")]);
    }

    #[test]
    fn a_directory_that_returns_is_watched_on_retry_and_reports_its_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let present = dir.path().join("present");
        let returning = dir.path().join("returning");
        std::fs::create_dir(&present).expect("create present");
        let files = LinkedFiles::new(vec![present.join("a.png"), returning.join("b.png")]);
        let mut watcher =
            notify::recommended_watcher(|_: notify::Result<Event>| {}).expect("create watcher");

        let (watched, failed) = watch_each(
            &mut watcher,
            files.directories(),
            RecursiveMode::NonRecursive,
        );
        assert_eq!(watched, vec![present.clone()]);
        let unwatched: Vec<PathBuf> = failed.into_iter().map(|(directory, _)| directory).collect();
        assert_eq!(unwatched, vec![returning.clone()]);

        std::fs::create_dir(&returning).expect("create returning");
        let (returned, failed) = watch_each(&mut watcher, unwatched, RecursiveMode::NonRecursive);
        assert!(failed.is_empty());
        assert_eq!(files.within(&returned), vec![returning.join("b.png")]);
    }

    #[test]
    fn a_removed_watched_directory_is_retried_and_watched_again_when_it_returns() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("root");
        std::fs::create_dir(&root).expect("create root");
        let unwatched = Unwatched::new(std::slice::from_ref(&root));
        let (sender, results) = std::sync::mpsc::channel();
        let mut watcher = notify::recommended_watcher(move |result| {
            let _ = sender.send(result);
        })
        .expect("create watcher");
        let next = |deadline: Instant| {
            results
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("the watcher reported nothing")
        };
        let (watched, _) = watch_each(&mut watcher, vec![root.clone()], RecursiveMode::Recursive);
        assert_eq!(watched, vec![root.clone()]);

        assert!(
            unwatched
                .note_ended(&Ok(event(
                    EventKind::Remove(RemoveKind::Folder),
                    &[&root.join("sub").to_string_lossy()],
                )))
                .is_empty()
        );
        std::fs::remove_dir(&root).expect("remove root");
        let deadline = Instant::now() + Duration::from_secs(10);
        let ended = loop {
            let ended = unwatched.note_ended(&next(deadline));
            if !ended.is_empty() {
                break ended;
            }
        };
        assert_eq!(ended, vec![root.clone()]);
        let retried = unwatched.take();
        assert_eq!(retried, vec![root.clone()]);

        std::fs::create_dir(&root).expect("recreate root");
        let (returned, failed) = watch_each(&mut watcher, retried, RecursiveMode::Recursive);
        assert!(failed.is_empty());
        assert_eq!(returned, vec![root.clone()]);
        let created = root.join("a.png");
        std::fs::write(&created, b"a").expect("write a file");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !next(deadline).is_ok_and(|event| event.paths.contains(&created)) {}
    }

    /// The retry stands for `watch` on a network volume that does not answer until released.
    #[tokio::test]
    async fn a_hanging_retry_neither_delays_flushes_nor_starts_a_second_one() {
        use std::sync::atomic::AtomicUsize;

        let cancel = CancellationToken::new();
        let flushes = AtomicUsize::new(0);
        let started = AtomicUsize::new(0);
        let finished = AtomicUsize::new(0);
        let (release, hang) = std::sync::mpsc::channel::<()>();
        let hang = Arc::new(Mutex::new(hang));
        let timer = run_timer(
            cancel.clone(),
            Duration::ZERO,
            || {
                flushes.fetch_add(1, Ordering::SeqCst);
            },
            || {
                started.fetch_add(1, Ordering::SeqCst);
                let hang = Arc::clone(&hang);
                Some(tokio::task::spawn_blocking(move || hang.lock().recv()))
            },
            |_| {
                finished.fetch_add(1, Ordering::SeqCst);
            },
        );
        let driver = async {
            let wait_for = async |counter: &AtomicUsize, count: usize| {
                while counter.load(Ordering::SeqCst) < count {
                    tokio::time::sleep(TICK).await;
                }
            };
            wait_for(&started, 1).await;
            let flushed = flushes.load(Ordering::SeqCst);
            wait_for(&flushes, flushed + 5).await;
            assert_eq!(started.load(Ordering::SeqCst), 1, "one retry at a time");
            assert_eq!(finished.load(Ordering::SeqCst), 0);

            release.send(()).expect("release the retry");
            wait_for(&finished, 1).await;
            cancel.cancel();
        };

        tokio::time::timeout(Duration::from_secs(30), async {
            tokio::join!(timer, driver)
        })
        .await
        .expect("the timer stops when cancelled");
    }

    #[test]
    fn a_steady_stream_is_flushed_at_the_ceiling() {
        let mut coalescer = Coalescer::default();
        let start = Instant::now();
        let step = QUIET / 2;
        let mut at = start;
        while at < start + MAX_DELAY {
            assert!(!coalescer.is_due(at), "no quiet period yet");
            feed(
                &mut coalescer,
                vec![event(
                    EventKind::Create(CreateKind::Any),
                    &["C:/p/copy.jpg"],
                )],
                at,
            );
            at += step;
        }

        assert!(coalescer.is_due(start + MAX_DELAY));
    }
}
