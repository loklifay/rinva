//! Atomic file writes: a temporary sibling next to the destination, a flush policy and
//! publication by rename. Also sweeps siblings abandoned by crashed processes.

use crate::error::{CommandError, CommandResult, ErrorCode};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

/// Names tried before the directory is declared unusable.
const TEMP_SIBLING_ATTEMPTS: u32 = 64;

/// Process-wide name counter; with the pid it separates concurrent writes without locks.
static TEMP_SIBLING_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How the temporary sibling's name ends.
pub(crate) enum TempExtension {
    /// Service extension (`rinva_tmp17_d3`); the file stays out of the gallery and batch operations.
    Service,
    /// The destination's extension, for libraries that pick the format by extension
    /// (`little_exif::Metadata::write_to_file`). The gallery sees it while written.
    SameAsDestination,
}

/// Decides whether [`sweep_abandoned_temp_siblings`] may remove an abandoned sibling.
#[derive(Clone, Copy)]
pub(crate) enum TempRole {
    /// Derived bytes (copy, re-encoded frame); the original is intact. Named with [`SCRATCH_TAG`].
    Scratch,
    /// The user's own file during a rename swap; an abandoned one is the only copy. Untagged.
    Staging,
}

const TEMP_MARKER: &str = ".rinva_tmp";
const SCRATCH_TAG: &str = "d";

/// Creates a unique temporary sibling; the name is reserved by `create_new` (`O_EXCL`), not an
/// `exists()` check.
pub(crate) fn create_temp_sibling(
    dest: &Path,
    extension: TempExtension,
    role: TempRole,
) -> CommandResult<PathBuf> {
    let parent = dest
        .parent()
        .ok_or("Invalid destination: no parent directory")?;
    let pid = std::process::id();

    // The marker goes into the stem so the destination extension can stay.
    let (stem, suffix) = match extension {
        TempExtension::Service => (
            dest.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("output"),
            String::new(),
        ),
        TempExtension::SameAsDestination => (
            dest.file_stem()
                .and_then(|n| n.to_str())
                .unwrap_or("output"),
            dest.extension()
                .and_then(|e| e.to_str())
                .map(|e| format!(".{e}"))
                .unwrap_or_default(),
        ),
    };

    let tag = match role {
        TempRole::Scratch => SCRATCH_TAG,
        TempRole::Staging => "",
    };

    let mut last_error = None;
    for _ in 0..TEMP_SIBLING_ATTEMPTS {
        let seq = TEMP_SIBLING_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let candidate = parent.join(format!(".{stem}{}{tag}{seq}{suffix}", own_temp_marker(pid)));
        match File::create_new(&candidate) {
            Ok(_) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                last_error = Some(e);
                break;
            }
        }
    }

    Err(match last_error {
        Some(e) => CommandError::from(e).context("Failed to create temp file"),
        None => CommandError::new(
            ErrorCode::NoFreeName,
            "Failed to create temp file: no free name next to the destination",
        ),
    })
}

fn own_temp_marker(pid: u32) -> String {
    format!("{TEMP_MARKER}{pid}_")
}

/// Whether the path is a temporary sibling of this process (not of another instance).
pub(crate) fn is_own_temp_sibling(path: &Path) -> bool {
    path.file_name().is_some_and(|name| {
        name.to_string_lossy()
            .contains(&own_temp_marker(std::process::id()))
    })
}

/// Pid parsed from a [`TempRole::Scratch`] name `.<stem>.rinva_tmp<pid>_d<seq>[.ext]` with at most
/// one extension, that of an image. `None` for any other name, which belongs to the user.
fn scratch_owner(name: &str) -> Option<u32> {
    let (_, tail) = name.strip_prefix('.')?.rsplit_once(TEMP_MARKER)?;
    let (pid, tail) = tail.split_once('_')?;
    let tail = tail.strip_prefix(SCRATCH_TAG)?;
    let (seq, extension) = tail
        .split_once('.')
        .map_or((tail, None), |(seq, extension)| (seq, Some(extension)));
    let is_number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if is_number(pid) && is_number(seq) && extension.is_none_or(crate::utils::is_supported_extension)
    {
        pid.parse().ok()
    } else {
        None
    }
}

/// Removes [`TempRole::Scratch`] siblings of dead processes that no handle holds open; returns
/// the count. The removal is not an own write, so the watcher reports it.
pub fn sweep_abandoned_temp_siblings(directory: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let removed = entries
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(scratch_owner)
                .is_some_and(|pid| !process_is_running(pid))
        })
        .filter(|entry| remove_unless_open(&entry.path()))
        .count();
    if removed > 0 {
        tracing::info!(
            "removed abandoned temporary files in {}: {removed}",
            directory.display()
        );
    }
    removed
}

/// Whether the process `pid` is running. Only `ERROR_INVALID_PARAMETER` from `OpenProcess` means
/// absent; a reused pid counts as running.
#[cfg(windows)]
fn process_is_running(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // SAFETY: `OpenProcess` takes only values and does not touch the caller's memory; on
    // success the returned handle is owned by us.
    match unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
        // SAFETY: `handle` was opened above with the `SYNCHRONIZE` right that waiting needs,
        // and is closed exactly once, after the wait.
        Ok(handle) => unsafe {
            let running = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
            let _ = CloseHandle(handle);
            running
        },
        Err(error) => error.code() != ERROR_INVALID_PARAMETER.to_hresult(),
    }
}

#[cfg(not(windows))]
fn process_is_running(_pid: u32) -> bool {
    true
}

/// Deletes the file unless open elsewhere; no-share open with delete-on-close is one atomic step.
#[cfg(windows)]
fn remove_unless_open(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_DELETE_ON_CLOSE};

    std::fs::OpenOptions::new()
        .access_mode(DELETE.0)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE.0)
        .open(path)
        .map(drop)
        .is_ok()
}

#[cfg(not(windows))]
fn remove_unless_open(_path: &Path) -> bool {
    false
}

/// Temporary sibling that deletes itself unless committed; the destination is an own write for
/// its lifetime.
pub(crate) struct TempFile {
    path: PathBuf,
    committed: bool,
    _own: crate::own_writes::OwnWrite,
}

impl TempFile {
    pub(crate) fn beside(dest: &Path, extension: TempExtension) -> CommandResult<Self> {
        let own = crate::own_writes::begin([dest]);
        Ok(Self {
            path: create_temp_sibling(dest, extension, TempRole::Scratch)?,
            committed: false,
            _own: own,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// Refuses a link at `dest`: the rename would replace the link with a separate file and leave
    /// its target unchanged. Renaming a link itself goes through other paths.
    pub(crate) fn commit(mut self, dest: &Path) -> CommandResult<()> {
        if std::fs::symlink_metadata(dest).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
            return Err(CommandError::new(
                ErrorCode::PathNotAllowed,
                format!("{} is a link, its target is not rewritten", dest.display()),
            ));
        }
        std::fs::rename(&self.path, dest)
            .map_err(|e| CommandError::from(e).context("Failed to finalize output"))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// How durably the result must be on disk when it is published.
pub(crate) enum Durability {
    /// No `fsync`; for recoverable files such as the render cache.
    Buffered,
    /// `fsync` before the rename; on power loss NTFS can otherwise publish an empty file.
    Synced,
}

/// Writes atomically: `encode` writes to a temporary sibling, and success publishes it as
/// `dest_path`. The flush is explicit because `BufWriter::drop` swallows errors.
pub(crate) fn write_file_atomic<F>(
    dest_path: impl AsRef<Path>,
    durability: Durability,
    encode: F,
) -> CommandResult<()>
where
    F: FnOnce(&mut BufWriter<File>) -> CommandResult<()>,
{
    write_file_atomic_checked(dest_path, durability, encode, || Ok(()))
}

/// [`write_file_atomic`] that asks `proceed` after the sync, right before publishing.
pub(crate) fn write_file_atomic_checked<F, P>(
    dest_path: impl AsRef<Path>,
    durability: Durability,
    encode: F,
    proceed: P,
) -> CommandResult<()>
where
    F: FnOnce(&mut BufWriter<File>) -> CommandResult<()>,
    P: FnOnce() -> CommandResult<()>,
{
    let dest = dest_path.as_ref();
    let tmp = TempFile::beside(dest, TempExtension::Service)?;
    let file = File::create(tmp.path())
        .map_err(|e| CommandError::from(e).context("Failed to create file"))?;
    let mut writer = BufWriter::new(file);

    encode(&mut writer)?;

    writer
        .flush()
        .map_err(|e| CommandError::from(e).context("Failed to flush output"))?;
    let file = writer.into_inner().map_err(|e| {
        CommandError::from(std::io::Error::new(e.error().kind(), e.error().to_string()))
            .context("Failed to flush output")
    })?;

    sync_temp(file, durability)?;
    proceed()?;
    tmp.commit(dest)
}

/// Syncs per `durability`, then renames `tmp` to `dest`. `file` is a flushed handle to `tmp`.
pub(crate) fn publish_temp(
    tmp: TempFile,
    file: File,
    durability: Durability,
    dest: &Path,
) -> CommandResult<()> {
    sync_temp(file, durability)?;
    tmp.commit(dest)
}

/// Syncs per `durability` and closes `file` before the rename.
fn sync_temp(file: File, durability: Durability) -> CommandResult<()> {
    if matches!(durability, Durability::Synced) {
        file.sync_all()
            .map_err(|e| CommandError::from(e).context("Failed to sync output"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.contains(".rinva_tmp"))
            .collect()
    }

    #[test]
    fn temp_file_cleans_up_when_not_committed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("out.png");

        let path = {
            let tmp = TempFile::beside(&dest, TempExtension::Service).expect("temp file");
            std::fs::write(tmp.path(), b"partial").expect("write");
            assert!(tmp.path().exists());
            tmp.path().to_path_buf()
        };

        assert!(
            !path.exists(),
            "the temp file must disappear without a commit"
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn temp_file_can_keep_the_destination_extension() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("photo.jpg");

        let tmp = TempFile::beside(&dest, TempExtension::SameAsDestination).expect("temp file");
        assert_eq!(
            tmp.path().extension().and_then(|e| e.to_str()),
            Some("jpg"),
            "little_exif picks the format by extension, so it must survive until the write"
        );
        assert!(
            tmp.path()
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.contains(".rinva_tmp")),
            "the marker must live in the file stem: {:?}",
            tmp.path()
        );
    }

    #[test]
    fn temp_siblings_do_not_share_a_name() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("photo.jpg");

        let first = TempFile::beside(&dest, TempExtension::SameAsDestination).expect("first");
        let second = TempFile::beside(&dest, TempExtension::SameAsDestination).expect("second");

        assert_ne!(
            first.path(),
            second.path(),
            "two concurrent writers must not pick the same path"
        );
    }

    #[test]
    fn only_scratch_temp_names_name_their_owner() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("photo.jpg");
        let owner_of = |path: &Path| {
            scratch_owner(
                path.file_name()
                    .and_then(|name| name.to_str())
                    .expect("name"),
            )
        };

        let service = TempFile::beside(&dest, TempExtension::Service).expect("service");
        let same = TempFile::beside(&dest, TempExtension::SameAsDestination).expect("same");
        let staging =
            create_temp_sibling(&dest, TempExtension::Service, TempRole::Staging).expect("staging");

        assert_eq!(owner_of(service.path()), Some(std::process::id()));
        assert_eq!(owner_of(same.path()), Some(std::process::id()));
        assert_eq!(owner_of(&staging), None);
        assert!(is_own_temp_sibling(&staging));
    }

    #[test]
    fn write_file_atomic_does_not_publish_on_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("out.bin");

        let result = write_file_atomic(
            dest.to_str().expect("dest"),
            Durability::Buffered,
            |writer| {
                writer.write_all(b"partial")?;
                Err(CommandError::new(
                    ErrorCode::EncodeFailed,
                    "encoder gave up",
                ))
            },
        );

        assert!(result.is_err());
        assert!(
            !dest.exists(),
            "on failure the destination must not appear at all"
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn write_file_atomic_refuses_to_replace_a_link() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("photo.png");
        std::fs::write(&target, b"original").expect("write target");
        let link = dir.path().join("link.png");
        std::os::windows::fs::symlink_file(&target, &link).expect("create a file symlink");

        let result = write_file_atomic(&link, Durability::Buffered, |writer| {
            writer.write_all(b"rewritten").map_err(Into::into)
        });

        assert_eq!(
            result.map_err(|error| error.code()),
            Err(ErrorCode::PathNotAllowed)
        );
        assert!(
            std::fs::symlink_metadata(&link)
                .expect("link metadata")
                .file_type()
                .is_symlink(),
            "the link must stay a link"
        );
        assert_eq!(std::fs::read(&target).expect("read target"), b"original");
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn parallel_atomic_writes_publish_one_whole_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("settings.json");
        // Eight writers: a name race between two threads reproduces too rarely.
        let payloads: Vec<Vec<u8>> = (0..8u8).map(|i| vec![b'a' + i; 64 * 1024]).collect();

        std::thread::scope(|scope| {
            for payload in &payloads {
                scope.spawn(|| {
                    write_file_atomic(&dest, Durability::Synced, |writer| {
                        writer.write_all(payload).map_err(Into::into)
                    })
                    .expect("write");
                });
            }
        });

        let written = std::fs::read(&dest).expect("read");
        assert!(
            payloads.contains(&written),
            "a mixed file of length {} was published",
            written.len()
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }
}
