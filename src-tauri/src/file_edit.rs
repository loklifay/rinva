//! Edits of one file, one at a time.
//!
//! A metadata edit is a cycle: read the file, change its own field, publish a full copy. Atomic
//! publication through [`crate::atomic_write::TempFile`] does not protect against two overlapping
//! cycles: the last copy erases the first one's field. For JPEG a rating is also written twice,
//! to EXIF and to XMP.
//!
//! So the whole cycle runs under [`FileEdit`], and functions that publish metadata take it
//! instead of a path. Saving pixels over a file and name operations ([`FileEditSet`]) share the
//! same queue. Serialization applies within the process only. [`halt`] stops it before exit.

use crate::atomic_write::TempFile;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::utils::path_compare_key;
use parking_lot::{Condvar, Mutex};
use std::collections::{HashSet, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{LazyLock, OnceLock};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Edits {
    /// Keys of paths being edited right now.
    active: HashSet<String>,
    /// Live [`EditsHalted`] values. New edits wait while any exists.
    halts: usize,
    /// Running [`Stage::Renames`] sets.
    renames: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// Publication is atomic, so the file is whole at any moment.
    Atomic,
    /// The user's files wait under staging names until the set is done.
    Renames,
}

#[derive(Default)]
struct EditQueue {
    edits: Mutex<Edits>,
    /// Wakes all waiters when an edit finishes or edits resume. Concurrent edits are few.
    finished: Condvar,
}

impl EditQueue {
    fn take(&self, keys: &[String], stage: Stage) {
        let mut edits = self.edits.lock();
        while edits.halts > 0 || keys.iter().any(|key| edits.active.contains(key)) {
            self.finished.wait(&mut edits);
        }
        edits.active.extend(keys.iter().cloned());
        edits.renames += usize::from(stage == Stage::Renames);
    }

    fn release(&self, keys: &[String], stage: Stage) {
        let mut edits = self.edits.lock();
        for key in keys {
            edits.active.remove(key);
        }
        edits.renames -= usize::from(stage == Stage::Renames);
        drop(edits);
        self.finished.notify_all();
    }

    fn halt(&'static self, limit: Duration) -> EditsHalted {
        let deadline = Instant::now() + limit;
        let mut edits = self.edits.lock();
        edits.halts += 1;
        while !edits.active.is_empty() {
            if self.finished.wait_until(&mut edits, deadline).timed_out() {
                break;
            }
        }
        let running = edits.active.len();
        if running > 0 {
            tracing::warn!("{running} file edits still running after {limit:?}");
        }
        EditsHalted {
            queue: self,
            resume: true,
            complete: running == 0,
        }
    }

    fn halt_for_exit(&'static self, limit: Duration) {
        self.halt(limit).for_good();
        let mut edits = self.edits.lock();
        while edits.renames > 0 {
            self.finished.wait(&mut edits);
        }
    }
}

static QUEUE: LazyLock<EditQueue> = LazyLock::new(EditQueue::default);

/// Whether two spellings name one file, by the key [`FileEdit::targets`] compares.
pub(crate) fn same_file(left: &Path, right: &Path) -> bool {
    edit_key(left) == edit_key(right)
}

/// Edit-queue key, equal for all spellings of a file: built from the canonicalized parent (as
/// [`crate::utils::resolve_output_path`] does), since the file may not exist yet.
fn edit_key(path: &Path) -> String {
    let canonical = path
        .parent()
        .zip(path.file_name())
        .and_then(|(parent, name)| {
            crate::utils::canonicalize_normalized(parent)
                .ok()
                .map(|parent| parent.join(name))
        });
    path_compare_key(canonical.as_deref().unwrap_or(path))
}

/// A held file edit. Another edit of the same file (by [`edit_key`]) waits until this one is
/// dropped.
#[must_use = "the edit ends on drop, so without binding it to a variable it would not protect the cycle"]
pub struct FileEdit {
    path: String,
    key: String,
    /// Set by [`FileEdit::publishing`]: the version before this edit's first publication over the
    /// file, `None` when there was no file.
    replaced: OnceLock<Option<FileRevision>>,
    /// What [`FileEdit::publish`] may replace, anything when `None`.
    replaces: Option<Replaces>,
    /// Whether the result continues the file it replaces, see [`FileEdit::made_from`].
    continues: bool,
    published: Mutex<Option<FileRevision>>,
}

/// What must still be at the destination when a result is published over it.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Replaces {
    /// The empty file this process reserved the name with. Without its version, any empty file.
    Placeholder(Option<FileRevision>),
    /// The version the user agreed to replace, or one this app's own edits made from it.
    Version(FileRevision),
}

impl Replaces {
    /// Fails with `FileExists` if another file is at `path`. A name freed meanwhile is accepted.
    pub(crate) fn ensure_held(self, path: &Path) -> CommandResult<()> {
        let held = match self {
            Self::Placeholder(Some(placeholder)) => FileRevision::of_existing(path)?
                .is_none_or(|current| placeholder.is_same_empty_file(current)),
            Self::Placeholder(None) => {
                std::fs::metadata(path).map_or_else(|_| !path.exists(), |file| file.len() == 0)
            }
            Self::Version(version) => FileRevision::of_existing(path)?
                .is_none_or(|current| version.leads_to(current, OwnEdits::Accept)),
        };
        if held { Ok(()) } else { Err(name_taken(path)) }
    }
}

/// The name is taken. `name` is substituted into the translated message, `revision` pins the file
/// in the way for a later replacement, and `folder` marks a folder, which cannot be replaced.
pub(crate) fn name_taken(path: &Path) -> CommandError {
    let error = CommandError::new(
        ErrorCode::FileExists,
        format!("Destination already exists: {}", path.display()),
    )
    .with("name", file_name_param(path));
    if path.is_dir() {
        return error.with("folder", "true");
    }
    match FileRevision::of_existing(path) {
        Ok(Some(revision)) => error.with("revision", revision),
        _ => error,
    }
}

pub(crate) fn file_name_param(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

impl FileEdit {
    /// Waits for other edits of the file, then takes it. Blocks; use only on blocking threads and
    /// the rayon pool. Not reentrant: nested steps take the held edit as a parameter.
    pub fn begin(path: &str) -> FileEdit {
        let key = edit_key(Path::new(path));
        QUEUE.take(std::slice::from_ref(&key), Stage::Atomic);
        FileEdit {
            path: path.to_string(),
            key,
            replaced: OnceLock::new(),
            replaces: None,
            continues: true,
            published: Mutex::new(None),
        }
    }

    /// The result is made from `source`. Over any other file it is another document, which is not
    /// recorded as an own edit of the replaced one.
    pub(crate) fn made_from(mut self, source: Option<&str>) -> Self {
        self.continues = source.is_some_and(|source| self.targets(source));
        self
    }

    pub(crate) fn replacing(mut self, replaces: Option<Replaces>) -> Self {
        self.replaces = replaces;
        self
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    /// Whether `path` is the edited file under any spelling.
    pub fn targets(&self, path: &str) -> bool {
        self.key == edit_key(Path::new(path))
    }

    /// Call right before writing over the file: the version it replaces and the one the edit
    /// publishes are recorded as an own edit ([`OwnEdits::Accept`]).
    pub(crate) fn publishing(&self) {
        self.replaced.get_or_init(|| {
            FileRevision::of_existing(Path::new(&self.path))
                .ok()
                .flatten()
        });
    }

    /// Publishes `staged` over the file. Fails with `FileExists` when the destination holds
    /// something other than [`FileEdit::replacing`] allows.
    pub(crate) fn publish(&self, staged: TempFile) -> CommandResult<()> {
        let path = Path::new(&self.path);
        if let Some(replaces) = self.replaces
            && self.published().is_none()
        {
            replaces.ensure_held(path)?;
        }
        self.publishing();
        *self.published.lock() = staged.commit(path)?;
        Ok(())
    }

    /// Version left by the last [`FileEdit::publish`], `None` if it could not be read.
    pub(crate) fn published(&self) -> Option<FileRevision> {
        *self.published.lock()
    }

    /// Records a change made in place through `file`, whose version was `before`. A file another
    /// program put under the name is not recorded.
    pub(crate) fn changed_in_place(&self, before: Option<FileRevision>, file: &std::fs::File) {
        let Some(before) = before else { return };
        let is_own =
            self.replaced.get().copied().flatten() == Some(before) || was_published(before);
        if is_own && let Ok(after) = FileRevision::of_file(file) {
            note_published(after);
        }
    }
}

impl Drop for FileEdit {
    fn drop(&mut self) {
        // Taken while the edit is still held, so no queued edit of this process can interleave.
        if self.continues
            && let Some(Some(before)) = self.replaced.get()
            && let Ok(after) = FileRevision::of(Path::new(&self.path))
            && after != *before
            && was_published(after)
        {
            record_own_edit(*before, after);
        }
        QUEUE.release(std::slice::from_ref(&self.key), Stage::Atomic);
    }
}

/// Versions this process published, oldest first. A file at an edited path that is not among them
/// was put there by another program.
static PUBLISHED: LazyLock<Mutex<VecDeque<FileRevision>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

pub(crate) fn note_published(revision: FileRevision) {
    let mut published = PUBLISHED.lock();
    if published.len() >= OWN_EDITS_KEPT {
        published.pop_front();
    }
    published.push_back(revision);
}

fn was_published(revision: FileRevision) -> bool {
    PUBLISHED
        .lock()
        .iter()
        .rev()
        .any(|known| *known == revision)
}

/// How long and how many own edits are remembered. Undo of a transfer lives in a toast, so an
/// hour is generous, and the cap bounds memory when batch edits touch thousands of files.
const OWN_EDITS_KEPT_FOR: Duration = Duration::from_secs(60 * 60);
const OWN_EDITS_KEPT: usize = 4096;

/// A version of a file this process replaced by its own publication, and the version it left.
struct OwnEdit {
    before: FileRevision,
    after: FileRevision,
    at: Instant,
}

/// Own edits, oldest first.
static OWN_EDITS: LazyLock<Mutex<VecDeque<OwnEdit>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

fn record_own_edit(before: FileRevision, after: FileRevision) {
    let mut edits = OWN_EDITS.lock();
    forget_expired(&mut edits);
    if edits.len() >= OWN_EDITS_KEPT {
        edits.pop_front();
    }
    edits.push_back(OwnEdit {
        before,
        after,
        at: Instant::now(),
    });
}

fn forget_expired(edits: &mut VecDeque<OwnEdit>) {
    while edits
        .pop_front_if(|edit| edit.at.elapsed() > OWN_EDITS_KEPT_FOR)
        .is_some()
    {}
}

/// Whether own edits lead from `from` to `to`. A version reached twice ends the walk, since
/// restoring file times can bring back an earlier version.
fn own_edits_lead(from: FileRevision, to: FileRevision) -> bool {
    let mut edits = OWN_EDITS.lock();
    forget_expired(&mut edits);
    let mut seen = vec![from];
    let mut version = from;
    while let Some(edit) = edits.iter().rev().find(|edit| edit.before == version) {
        if edit.after == to {
            return true;
        }
        if seen.contains(&edit.after) {
            return false;
        }
        seen.push(edit.after);
        version = edit.after;
    }
    false
}

/// Whether [`FileRevision::ensure_current`] accepts a version this process made from the expected
/// one by its own edits (rating, captions, rotation and other writes under [`FileEdit`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OwnEdits {
    Accept,
    Refuse,
}

/// Edit of several paths at once, for rename, move and delete. Paths are taken together to avoid
/// deadlock between `A -> B` and `B -> A`.
#[must_use = "the edit ends on drop, so without binding it to a variable it would not protect the operation"]
pub struct FileEditSet {
    keys: Vec<String>,
    stage: Stage,
}

impl FileEditSet {
    /// Takes all paths of the set. Same rules as [`FileEdit::begin`]: blocks the thread and is
    /// not reentrant.
    pub fn begin<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) -> FileEditSet {
        Self::take(paths, Stage::Atomic)
    }

    /// [`FileEditSet::begin`] for a set that moves files through staging names. The process does
    /// not exit until it is done ([`halt_for_exit`]).
    pub(crate) fn begin_renames<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) -> FileEditSet {
        Self::take(paths, Stage::Renames)
    }

    fn take<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>, stage: Stage) -> FileEditSet {
        let mut keys: Vec<String> = paths
            .into_iter()
            .map(|path| edit_key(path.as_ref()))
            .collect();
        keys.sort_unstable();
        keys.dedup();

        QUEUE.take(&keys, stage);
        FileEditSet { keys, stage }
    }
}

impl Drop for FileEditSet {
    fn drop(&mut self) {
        QUEUE.release(&self.keys, self.stage);
    }
}

/// How long an exit waits for running edits.
const EXIT_WAIT: Duration = Duration::from_secs(30);

/// Stops new edits from starting and waits up to [`EXIT_WAIT`] for running ones to end.
pub(crate) fn halt() -> EditsHalted {
    QUEUE.halt(EXIT_WAIT)
}

/// Stops edits until the process ends. Waits for running ones as [`halt`] does, and for renames
/// without a limit: a set cut short leaves files under staging names.
pub(crate) fn halt_for_exit() {
    QUEUE.halt_for_exit(EXIT_WAIT);
}

/// New edits wait while this lives. Dropping it lets them start again.
#[must_use = "dropping the value lets new edits start at once"]
pub(crate) struct EditsHalted {
    queue: &'static EditQueue,
    resume: bool,
    complete: bool,
}

impl EditsHalted {
    pub(crate) fn is_complete(&self) -> bool {
        self.complete
    }

    fn for_good(mut self) {
        self.resume = false;
    }
}

impl Drop for EditsHalted {
    fn drop(&mut self) {
        if self.resume {
            self.queue.edits.lock().halts -= 1;
            self.queue.finished.notify_all();
        }
    }
}

/// Content hash for edits that read long before writing; checked under a held [`FileEdit`] by
/// [`ContentRevision::ensure_current`]. A hash because rating writes keep the modification time.
pub(crate) struct ContentRevision {
    key: String,
    hash: u64,
}

impl ContentRevision {
    /// Taken before reading pixels, so a race gives a spurious refusal, never a missed change.
    pub(crate) fn read(path: &str) -> CommandResult<Self> {
        Ok(Self {
            key: edit_key(Path::new(path)),
            hash: content_hash(Path::new(path))?,
        })
    }

    /// Fails with `FileChanged` if `edit` targets the same file and its content differs.
    pub(crate) fn ensure_current(&self, edit: &FileEdit) -> CommandResult<()> {
        if edit.key != self.key || content_hash(Path::new(edit.path()))? == self.hash {
            return Ok(());
        }
        Err(CommandError::new(
            ErrorCode::FileChanged,
            format!("{} changed while it was being processed", edit.path()),
        )
        .with("name", file_name_param(Path::new(edit.path()))))
    }
}

/// File version handed to a later step (undo, deleting a scanned duplicate), opaque over IPC.
/// The file index tells a replacement apart, length and write time an edit in place.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(into = "String", try_from = "String")]
pub struct FileRevision {
    volume: u64,
    index: u64,
    length: u64,
    modified: u64,
}

impl FileRevision {
    pub fn of(path: &Path) -> CommandResult<Self> {
        let file = Self::open(path).context("Failed to open the file")?;
        Self::of_file(&file)
    }

    /// `None` when nothing is at `path`.
    pub fn of_existing(path: &Path) -> CommandResult<Option<Self>> {
        match Self::open(path) {
            Ok(file) => Self::of_file(&file).map(Some),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(CommandError::from(error).context("Failed to open the file")),
        }
    }

    /// Opens a handle that reads only attributes: with access 0 this works even for a file another
    /// process holds without sharing.
    pub(crate) fn open(path: &Path) -> std::io::Result<std::fs::File> {
        let mut options = std::fs::OpenOptions::new();
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::access_mode(&mut options, 0);
        #[cfg(not(windows))]
        options.read(true);
        options.open(path)
    }

    #[cfg(windows)]
    pub(crate) fn of_file(file: &std::fs::File) -> CommandResult<Self> {
        let information =
            winapi_util::file::information(file).context("Failed to read the file identity")?;
        Ok(Self {
            volume: information.volume_serial_number(),
            index: information.file_index(),
            length: information.file_size(),
            modified: information.last_write_time().unwrap_or(0),
        })
    }

    #[cfg(unix)]
    pub(crate) fn of_file(file: &std::fs::File) -> CommandResult<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = file
            .metadata()
            .context("Failed to read the file identity")?;
        Ok(Self {
            volume: metadata.dev(),
            index: metadata.ino(),
            length: metadata.len(),
            modified: u64::try_from(metadata.mtime())
                .unwrap_or(0)
                .wrapping_mul(1_000_000_000)
                .wrapping_add(u64::try_from(metadata.mtime_nsec()).unwrap_or(0)),
        })
    }

    /// Runs `rename` on the file at `path` and returns the version of that very file afterwards,
    /// even if another program has taken the new name since. `None` if it could not be read.
    pub(crate) fn across_rename<E>(
        path: &Path,
        rename: impl FnOnce() -> Result<(), E>,
    ) -> Result<Option<Self>, E> {
        let file = Self::open(path).ok();
        rename()?;
        Ok(file.and_then(|file| Self::of_file(&file).ok()))
    }

    /// Same length and write time, whatever the file index.
    pub(crate) fn looks_like(self, other: FileRevision) -> bool {
        (self.length, self.modified) == (other.length, other.modified)
    }

    /// Whether `current` is this empty file and still empty. Its times may be rounded on closing.
    pub(crate) fn is_same_empty_file(self, current: FileRevision) -> bool {
        (self.volume, self.index) == (current.volume, current.index)
            && self.length == 0
            && current.length == 0
    }

    /// Whether `current` is this version or, with [`OwnEdits::Accept`], one this process made
    /// from it by its own edits.
    pub(crate) fn leads_to(self, current: FileRevision, own_edits: OwnEdits) -> bool {
        current == self || (own_edits == OwnEdits::Accept && own_edits_lead(self, current))
    }

    /// Fails with `FileOutdated` if `path` is another file or version now, unless
    /// `own_edits` accepts it. Call under the held edit of `path`.
    pub(crate) fn ensure_current(&self, path: &Path, own_edits: OwnEdits) -> CommandResult<()> {
        if self.leads_to(Self::of(path)?, own_edits) {
            return Ok(());
        }
        Err(CommandError::new(
            ErrorCode::FileOutdated,
            format!("{} is no longer the expected version", path.display()),
        )
        .with("name", file_name_param(path)))
    }
}

impl From<FileRevision> for String {
    fn from(revision: FileRevision) -> Self {
        let FileRevision {
            volume,
            index,
            length,
            modified,
        } = revision;
        format!("{volume:x}.{index:x}.{length:x}.{modified:x}")
    }
}

impl TryFrom<String> for FileRevision {
    type Error = String;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let parts: Vec<u64> = text
            .split('.')
            .map(|part| u64::from_str_radix(part, 16))
            .collect::<Result<_, _>>()
            .map_err(|error| format!("Malformed file revision {text:?}: {error}"))?;
        match parts.as_slice() {
            &[volume, index, length, modified] => Ok(Self {
                volume,
                index,
                length,
                modified,
            }),
            _ => Err(format!("Malformed file revision {text:?}")),
        }
    }
}

fn content_hash(path: &Path) -> CommandResult<u64> {
    let mut file = std::fs::File::open(path).context("Failed to open the source")?;
    let mut hasher = xxhash_rust::xxh3::Xxh3::new();
    let mut buffer = vec![0; 1 << 16];
    loop {
        let read = file
            .read(&mut buffer)
            .context("Failed to read the source")?;
        if read == 0 {
            return Ok(hasher.digest());
        }
        hasher.update(&buffer[..read]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_second_edit_of_the_same_file_waits_for_the_first() {
        let first = FileEdit::begin("C:/photos/file_edit_same.jpg");
        let same_file = if cfg!(windows) {
            "c:\\PHOTOS\\file_edit_same.JPG"
        } else {
            "C:/photos/file_edit_same.jpg"
        };

        let (started, waiting) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let _second = FileEdit::begin(same_file);
                started.send(()).expect("send");
            });

            let _other = FileEdit::begin("C:/photos/file_edit_other.jpg");
            assert!(
                waiting.recv_timeout(Duration::from_millis(200)).is_err(),
                "the second edit must not start while the first one runs"
            );
            drop(first);
            waiting
                .recv_timeout(Duration::from_secs(10))
                .expect("the second edit must start after the first one ends");
        });
    }

    /// A junction, not a symlink: it can be created without administrator rights.
    #[cfg(windows)]
    #[test]
    fn an_edit_through_a_junction_waits_for_an_edit_of_its_target() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("photos");
        std::fs::create_dir(&target).expect("create target");
        let link = dir.path().join("link");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .stdout(std::process::Stdio::null())
            .status()
            .expect("run mklink");
        assert!(status.success(), "mklink /J failed");

        let first = FileEdit::begin(&target.join("photo.jpg").to_string_lossy());
        let through_link = link.join("photo.jpg").to_string_lossy().into_owned();

        let (started, waiting) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let _second = FileEdit::begin(&through_link);
                started.send(()).expect("send");
            });
            assert!(
                waiting.recv_timeout(Duration::from_millis(200)).is_err(),
                "an edit through a junction must not start while an edit of its target runs"
            );
            drop(first);
            waiting
                .recv_timeout(Duration::from_secs(10))
                .expect("the second edit must start after the first one ends");
        });
    }

    #[test]
    fn a_revision_holds_for_a_renamed_file_and_refuses_its_replacement() {
        let dir = tempfile::tempdir().expect("tempdir");
        let original = dir.path().join("photo.jpg");
        std::fs::write(&original, b"pixels").expect("write original");
        let revision = FileRevision::of(&original).expect("revision");
        let moved = dir.path().join("moved.jpg");
        std::fs::rename(&original, &moved).expect("move");
        revision
            .ensure_current(&moved, OwnEdits::Refuse)
            .expect("the moved file is the same version");

        let replacement = dir.path().join("replacement.jpg");
        std::fs::write(&replacement, b"pixels").expect("write replacement");
        std::fs::rename(&replacement, &moved).expect("replace");

        let error = revision
            .ensure_current(&moved, OwnEdits::Accept)
            .expect_err("a same-sized replacement is another file");
        assert_eq!(error.code(), ErrorCode::FileOutdated);
    }

    #[test]
    fn a_taken_name_pins_the_file_in_the_way_and_marks_a_folder() {
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("photo.jpg");
        std::fs::write(&file, b"pixels").expect("write");
        let folder = dir.path().join("folder.jpg");
        std::fs::create_dir(&folder).expect("create folder");
        let params = |path: &Path| {
            serde_json::to_value(name_taken(path)).expect("serialize")["params"].clone()
        };

        let revision = FileRevision::of(&file).expect("revision");
        assert_eq!(
            params(&file),
            serde_json::json!({ "name": "photo.jpg", "revision": revision })
        );
        assert_eq!(
            params(&folder),
            serde_json::json!({ "name": "folder.jpg", "folder": "true" })
        );
    }

    #[test]
    fn a_revision_crosses_ipc_as_a_string() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("photo.jpg");
        std::fs::write(&path, b"pixels").expect("write");
        let revision = FileRevision::of(&path).expect("revision");

        let json = serde_json::to_value(revision).expect("serialize");
        assert!(json.is_string(), "{json} must be a string");
        let back: FileRevision = serde_json::from_value(json).expect("deserialize");
        assert_eq!(back, revision);
    }

    #[test]
    fn a_set_waits_for_an_edit_of_any_of_its_paths() {
        let edit = FileEdit::begin("C:/photos/file_edit_set_b.jpg");

        let (started, waiting) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let _set = FileEditSet::begin([
                    "C:/photos/file_edit_set_a.jpg",
                    "C:/photos/file_edit_set_b.jpg",
                ]);
                started.send(()).expect("send");
            });
            assert!(
                waiting.recv_timeout(Duration::from_millis(200)).is_err(),
                "the set must not start while one of its paths is busy"
            );
            drop(edit);
            waiting
                .recv_timeout(Duration::from_secs(10))
                .expect("the set must start after the edit ends");
        });
    }

    /// A queue of its own: halting the shared one would stall edits of tests running in parallel.
    #[test]
    fn a_halt_waits_for_running_edits_and_parks_new_ones() {
        static QUEUE: LazyLock<EditQueue> = LazyLock::new(EditQueue::default);
        let running = ["running".to_string()];
        QUEUE.take(&running, Stage::Atomic);

        let (halted, halt_returned) = mpsc::channel();
        let (started, waiting) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                halted
                    .send(QUEUE.halt(Duration::from_secs(60)))
                    .expect("send");
            });
            assert!(
                halt_returned
                    .recv_timeout(Duration::from_millis(200))
                    .is_err(),
                "the halt must not return while an edit runs"
            );
            QUEUE.release(&running, Stage::Atomic);
            let gate = halt_returned
                .recv_timeout(Duration::from_secs(10))
                .expect("the halt must return after the running edit ends");
            assert!(gate.is_complete());

            scope.spawn(move || {
                QUEUE.take(&["new".to_string()], Stage::Atomic);
                started.send(()).expect("send");
            });
            assert!(
                waiting.recv_timeout(Duration::from_millis(200)).is_err(),
                "a new edit must not start while edits are halted"
            );
            drop(gate);
            waiting
                .recv_timeout(Duration::from_secs(10))
                .expect("the new edit must start once the halt is dropped");
        });
    }

    #[test]
    fn an_exit_stops_waiting_for_an_edit_but_not_for_a_rename() {
        static QUEUE: LazyLock<EditQueue> = LazyLock::new(EditQueue::default);
        let limit = Duration::from_millis(50);
        QUEUE.take(&["edit".to_string()], Stage::Atomic);
        assert!(!QUEUE.halt(limit).is_complete());
        let renamed = ["from".to_string(), "to".to_string()];
        QUEUE.take(&renamed, Stage::Renames);

        let (exited, exit) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                QUEUE.halt_for_exit(limit);
                exited.send(()).expect("send");
            });
            assert!(
                exit.recv_timeout(Duration::from_millis(300)).is_err(),
                "the exit must not cut the rename short"
            );
            QUEUE.release(&renamed, Stage::Renames);
            exit.recv_timeout(Duration::from_secs(10))
                .expect("the exit must not wait for the other edit past the limit");
        });
    }
}
