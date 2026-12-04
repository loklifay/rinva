//! Edits of one file, one at a time.
//!
//! A metadata edit is a cycle: read the file, change its own field, publish a full copy. Atomic
//! publication through [`crate::atomic_write::TempFile`] does not protect against two overlapping
//! cycles: the last copy erases the first one's field. For JPEG a rating is also written twice,
//! to EXIF and to XMP.
//!
//! So the whole cycle runs under [`FileEdit`], and functions that publish metadata take it
//! instead of a path. Saving pixels over a file and name operations ([`FileEditSet`]) share the
//! same queue. Serialization applies within the process only.

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::utils::path_compare_key;
use parking_lot::{Condvar, Mutex};
use std::collections::{HashSet, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{LazyLock, OnceLock};
use std::time::{Duration, Instant};

/// Keys of paths being edited right now.
static ACTIVE: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// Wakes all waiters when an edit finishes; concurrent edits are few.
static FINISHED: Condvar = Condvar::new();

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
}

impl FileEdit {
    /// Waits for other edits of the file, then takes it. Blocks; use only on blocking threads and
    /// the rayon pool. Not reentrant: nested steps take the held edit as a parameter.
    pub fn begin(path: &str) -> FileEdit {
        let key = edit_key(Path::new(path));
        let mut active = ACTIVE.lock();
        while active.contains(&key) {
            FINISHED.wait(&mut active);
        }
        active.insert(key.clone());
        FileEdit {
            path: path.to_string(),
            key,
            replaced: OnceLock::new(),
        }
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    /// Whether `path` is the edited file under any spelling.
    pub fn targets(&self, path: &str) -> bool {
        self.key == edit_key(Path::new(path))
    }

    /// Call right before writing over the file: the version it replaces and the one the edit
    /// leaves are recorded as an own edit ([`OwnEdits::Accept`]).
    pub(crate) fn publishing(&self) {
        self.replaced.get_or_init(|| {
            FileRevision::of_existing(Path::new(&self.path))
                .ok()
                .flatten()
        });
    }
}

impl Drop for FileEdit {
    fn drop(&mut self) {
        // Taken while the edit is still held, so no queued edit of this process can interleave.
        if let Some(Some(before)) = self.replaced.get()
            && let Ok(after) = FileRevision::of(Path::new(&self.path))
            && after != *before
        {
            record_own_edit(*before, after);
        }
        ACTIVE.lock().remove(&self.key);
        FINISHED.notify_all();
    }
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
}

impl FileEditSet {
    /// Takes all paths of the set. Same rules as [`FileEdit::begin`]: blocks the thread and is
    /// not reentrant.
    pub fn begin<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) -> FileEditSet {
        let mut keys: Vec<String> = paths
            .into_iter()
            .map(|path| edit_key(path.as_ref()))
            .collect();
        keys.sort_unstable();
        keys.dedup();

        let mut active = ACTIVE.lock();
        while keys.iter().any(|key| active.contains(key)) {
            FINISHED.wait(&mut active);
        }
        active.extend(keys.iter().cloned());
        FileEditSet { keys }
    }
}

impl Drop for FileEditSet {
    fn drop(&mut self) {
        let mut active = ACTIVE.lock();
        for key in &self.keys {
            active.remove(key);
        }
        drop(active);
        FINISHED.notify_all();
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
        let name = Path::new(edit.path()).file_name().map_or_else(
            || edit.path().to_string(),
            |name| name.to_string_lossy().into_owned(),
        );
        Err(CommandError::new(
            ErrorCode::FileChanged,
            format!("{} changed while it was being processed", edit.path()),
        )
        .with("name", name))
    }
}

/// File version handed to a later step (undo, deleting a scanned duplicate), opaque over IPC.
/// The file index tells a replacement apart, length and write time an edit in place.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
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
        let name = path.file_name().map_or_else(
            || path.to_string_lossy().into_owned(),
            |name| name.to_string_lossy().into_owned(),
        );
        Err(CommandError::new(
            ErrorCode::FileOutdated,
            format!("{} is no longer the expected version", path.display()),
        )
        .with("name", name))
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
}
