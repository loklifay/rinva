use crate::commands::batch::FileFailure;
use crate::commands::file_ops::{refuse_unclaimed_sidecar, with_sidecar_names};
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::{FileEditSet, FileRevision, OwnEdits};
use crate::utils::path_compare_key;
use crate::xmp::SidecarNaming;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use trash::TrashItem;

/// How long after the image a sidecar may be trashed and still count as the same deletion when
/// the history has no entry (the history is in memory, capped by `trash.maxItems`).
const COMPANION_WINDOW_SECS: i64 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedImageInfo {
    pub original_path: String,
    pub name: String,
    pub thumbnail: String,
    /// Second the deletion started. With `deleted_at` it bounds the recycle bin entry of this
    /// deletion, so a later deletion of the same path is not restored in its place.
    pub started_at: u64,
    /// Second the image itself was deleted, before its sidecars.
    pub deleted_at: u64,
    pub size: u64,
    /// Version deleted, which tells it from another file of this path deleted in the same second.
    pub revision: Option<FileRevision>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletionRef {
    pub original_path: String,
    pub started_at: u64,
    pub deleted_at: u64,
    pub revision: Option<FileRevision>,
}

impl DeletionRef {
    fn of(info: &DeletedImageInfo) -> Self {
        Self {
            original_path: info.original_path.clone(),
            started_at: info.started_at,
            deleted_at: info.deleted_at,
            revision: info.revision,
        }
    }

    fn is(&self, info: &DeletedImageInfo) -> bool {
        self.started_at == info.started_at
            && self.deleted_at == info.deleted_at
            && path_compare_key(Path::new(&self.original_path))
                == path_compare_key(Path::new(&info.original_path))
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Default)]
pub struct DeletedItemsState(RwLock<Vec<Deletion>>);

/// History entry plus the sidecars this deletion actually trashed. Restore uses them to tell
/// its own sidecar from a same-named one deleted separately; the frontend never sees them.
struct Deletion {
    info: DeletedImageInfo,
    sidecars: TrashedSidecars,
}

#[derive(Clone, Default)]
struct TrashedSidecars {
    files: Vec<TrashedSidecar>,
    /// Second the last of them was deleted.
    finished_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TrashedSidecar {
    path: PathBuf,
    revision: Option<FileRevision>,
}

/// With `expected`, another version of the file is refused, as in [`trash_held_image`], but one made
/// from it by this app's own edits is accepted: undoing a copy still trashes a copy rated since.
#[tauri::command]
pub async fn delete_with_restore_info(
    state: tauri::State<'_, DeletedItemsState>,
    path: String,
    thumbnail: String,
    max_items: u32,
    expected: Option<FileRevision>,
) -> CommandResult<TrashOutcome> {
    crate::read_only::deny_write(&path)?;

    let path_clone = path.clone();

    let (name, size, trashed) = crate::blocking::spawn(move || {
        let path_obj = Path::new(&path_clone);
        let name = path_obj
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
            .to_string();
        let size = std::fs::metadata(&path_clone).map(|m| m.len()).unwrap_or(0);

        let expected = expected
            .as_ref()
            .map(|revision| (revision, OwnEdits::Accept));
        let trashed = trash_image_with(&path_clone, expected, |target| trash::delete(target))?;
        Ok::<_, CommandError>((name, size, trashed))
    })
    .await
    .context("Task failed")??;

    let info = DeletedImageInfo {
        original_path: path,
        name,
        thumbnail,
        started_at: trashed.started_at,
        deleted_at: trashed.deleted_at,
        size,
        revision: trashed.revision,
    };

    let key = path_compare_key(Path::new(&info.original_path));
    let mut items = state.0.write();
    items.retain(|i| path_compare_key(Path::new(&i.info.original_path)) != key);
    items.push(Deletion {
        info: info.clone(),
        sidecars: trashed.sidecars,
    });

    // A zero cap would evict the entry just added, which the command returns.
    while items.len() > max_items.max(1) as usize {
        items.remove(0);
    }

    Ok(TrashOutcome {
        item: info,
        sidecar_failures: trashed.failures,
    })
}

/// An image deletion or restore that completed without one of its sidecars.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashOutcome {
    pub item: DeletedImageInfo,
    pub sidecar_failures: Vec<FileFailure>,
}

/// Trashes exactly the `expected` version for a caller that already holds the edits of the image
/// and its sidecars. Returns the sidecars left in place ([`trash_companion`]).
pub(crate) fn trash_held_image(
    path: &str,
    expected: &FileRevision,
    delete: impl Fn(&Path) -> Result<(), trash::Error>,
) -> CommandResult<Vec<FileFailure>> {
    Ok(trash_held(path, Some((expected, OwnEdits::Refuse)), delete)?.failures)
}

struct Trashed {
    started_at: u64,
    deleted_at: u64,
    revision: Option<FileRevision>,
    sidecars: TrashedSidecars,
    failures: Vec<FileFailure>,
}

/// [`trash_held`] under the file edit queue, so an earlier edit cannot publish the file back.
fn trash_image_with(
    path: &str,
    expected: Option<(&FileRevision, OwnEdits)>,
    delete: impl Fn(&Path) -> Result<(), trash::Error>,
) -> CommandResult<Trashed> {
    let _edit = crate::file_edit::FileEdit::begin(path);
    trash_held(path, expected, delete)
}

/// Sidecars are collected before the image goes, as `<stem>.xmp` is its own only while no other
/// image has that stem, and trashed after it, as [`companions_of`] expects. Refuses a folder, which
/// the shell would take with its contents.
fn trash_held(
    path: &str,
    expected: Option<(&FileRevision, OwnEdits)>,
    delete: impl Fn(&Path) -> Result<(), trash::Error>,
) -> CommandResult<Trashed> {
    let image = Path::new(path);
    if image.is_dir() {
        return Err(CommandError::new(
            ErrorCode::PathNotAllowed,
            format!("{path} is a folder, not an image"),
        ));
    }
    if let Some((expected, own_edits)) = expected {
        expected.ensure_current(image, own_edits)?;
    }
    let _own = crate::own_writes::begin([path]);
    let companions = crate::xmp::companions(path);
    let revision = FileRevision::of(image).ok();
    let started_at = unix_now();
    delete(image).context("Failed to delete")?;
    let deleted_at = unix_now();

    let mut sidecars = TrashedSidecars::default();
    let mut failures = Vec::new();
    for (path, _) in companions {
        let revision = FileRevision::of(&path).ok();
        match trash_companion(&path, &delete) {
            Some(failure) => failures.push(failure),
            None => sidecars.files.push(TrashedSidecar { path, revision }),
        }
    }
    sidecars.finished_at = unix_now();
    Ok(Trashed {
        started_at,
        deleted_at,
        revision,
        sidecars,
        failures,
    })
}

/// Trashes a sidecar after its image so it is not inherited by a new file of the same name.
/// A failure is returned to the caller and does not bring the image back.
fn trash_companion(
    sidecar: &Path,
    delete: impl Fn(&Path) -> Result<(), trash::Error>,
) -> Option<FileFailure> {
    let _own = crate::own_writes::begin([sidecar]);
    let error = delete(sidecar).err()?;
    tracing::warn!(
        "sidecar {} not sent to the recycle bin: {error}",
        sidecar.display()
    );
    Some(FileFailure {
        path: sidecar.to_string_lossy().into_owned(),
        error: CommandError::from(error).context("Failed to delete the sidecar"),
    })
}

/// The recycle bin entry deleted from its path within its seconds. The version settles entries of
/// one second, and `None` is returned when it does not.
fn deletion_in_trash<'a>(items: &'a [TrashItem], deletion: &DeletionRef) -> Option<&'a TrashItem> {
    let key = path_compare_key(Path::new(&deletion.original_path));
    let started_at = i64::try_from(deletion.started_at).ok()?;
    let deleted_at = i64::try_from(deletion.deleted_at).ok()?;
    let candidates = items.iter().filter(|item| {
        path_compare_key(&item.original_path()) == key
            && (started_at..=deleted_at).contains(&item.time_deleted)
    });
    entry_of_version(candidates, deletion.revision)
}

/// The entry holding `revision` among deletions of one path that their times do not tell apart.
fn entry_of_version<'a>(
    candidates: impl Iterator<Item = &'a TrashItem>,
    revision: Option<FileRevision>,
) -> Option<&'a TrashItem> {
    let Some(revision) = revision else {
        return sole(candidates);
    };
    let versions: Vec<_> = candidates
        .map(|item| (item, FileRevision::of(Path::new(&item.id)).ok()))
        .collect();
    let exact = versions
        .iter()
        .find(|(_, version)| *version == Some(revision));
    match exact {
        Some((item, _)) => Some(item),
        // File systems without stable file indexes renumber a file moved into the bin.
        None => sole(
            versions
                .into_iter()
                .filter(|(item, version)| {
                    version.is_none_or(|version| {
                        version.looks_like(revision) && !keeps_file_index(Path::new(&item.id))
                    })
                })
                .map(|(item, _)| item),
        ),
    }
}

/// Whether the file system of `path` is NTFS, where a move into the bin keeps the file index and
/// so another index is another file.
#[cfg(windows)]
fn keeps_file_index(path: &Path) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::GetVolumeInformationByHandleW;

    let Ok(file) = FileRevision::open(path) else {
        return false;
    };
    let mut name = [0; 32];
    // SAFETY: the handle is borrowed from `file`, which outlives the call, and `name` is a live
    // buffer whose length is passed with it. The other out-pointers are absent.
    let result = unsafe {
        GetVolumeInformationByHandleW(
            HANDLE(file.as_raw_handle()),
            None,
            None,
            None,
            None,
            Some(&mut name),
        )
    };
    result.is_ok()
        && name
            .iter()
            .copied()
            .take_while(|&unit| unit != 0)
            .eq("NTFS".encode_utf16())
}

#[cfg(not(windows))]
fn keeps_file_index(_path: &Path) -> bool {
    false
}

fn sole<T>(mut items: impl Iterator<Item = T>) -> Option<T> {
    let first = items.next()?;
    items.next().is_none().then_some(first)
}

/// Sidecars trashed together with `main`, the closest one per name, and those that have left the
/// bin or cannot be told from another deletion of the same second. Without a history entry both
/// [`SidecarNaming`] names within [`COMPANION_WINDOW_SECS`] after the image qualify.
fn companions_of<'a>(
    items: &'a [TrashItem],
    main: &TrashItem,
    recorded: Option<&TrashedSidecars>,
) -> (Vec<&'a TrashItem>, Vec<PathBuf>) {
    let (sidecars, latest) = match recorded {
        Some(recorded) => (
            recorded.files.clone(),
            i64::try_from(recorded.finished_at).unwrap_or(i64::MAX),
        ),
        None => {
            let image = main.original_path().to_string_lossy().into_owned();
            let mut sidecars = [SidecarNaming::FullName, SidecarNaming::BaseName]
                .map(|naming| TrashedSidecar {
                    path: naming.path_for(&image),
                    revision: None,
                })
                .to_vec();
            sidecars.dedup();
            (sidecars, main.time_deleted + COMPANION_WINDOW_SECS)
        }
    };
    let mut found = Vec::new();
    let mut missing = Vec::new();
    for TrashedSidecar { path, revision } in sidecars {
        let key = path_compare_key(&path);
        let mut candidates: Vec<_> = items
            .iter()
            .filter(|item| {
                path_compare_key(&item.original_path()) == key
                    && (main.time_deleted..=latest).contains(&item.time_deleted)
            })
            .collect();
        if revision.is_none() {
            let closest = candidates.iter().map(|item| item.time_deleted).min();
            candidates.retain(|item| Some(item.time_deleted) == closest);
        }
        let is_expected = recorded.is_some() || !candidates.is_empty();
        match entry_of_version(candidates.into_iter(), revision) {
            Some(companion) => found.push(companion),
            None if is_expected => missing.push(path),
            None => {}
        }
    }
    (found, missing)
}

fn sidecar_left_the_bin(sidecar: &Path) -> FileFailure {
    FileFailure {
        path: sidecar.to_string_lossy().into_owned(),
        error: CommandError::new(
            ErrorCode::NothingToRestore,
            format!("{} was not found in the recycle bin", sidecar.display()),
        ),
    }
}

/// Restores a sidecar in a call separate from the image: `restore_all` checks collisions for
/// the whole set, so a recreated sidecar would fail the image restore.
fn restore_companion(companion: TrashItem) -> Option<FileFailure> {
    let sidecar = companion.original_path();
    let error = trash::os_limited::restore_all(std::iter::once(companion)).err()?;
    tracing::warn!("sidecar {} not restored: {error}", sidecar.display());
    Some(FileFailure {
        path: sidecar.to_string_lossy().into_owned(),
        error: CommandError::from(error).context("Failed to restore the sidecar"),
    })
}

/// Recycle bin entries among which `deletion` and its sidecars are looked up: those of its own
/// seconds, or the whole bin when the deletion is not among them.
fn bin_entries(
    deletion: &DeletionRef,
    recorded: Option<&TrashedSidecars>,
) -> Result<Vec<TrashItem>, trash::Error> {
    #[cfg(windows)]
    {
        let started_at = i64::try_from(deletion.started_at).unwrap_or(i64::MAX);
        let finished_at = recorded.map_or(0, |recorded| recorded.finished_at);
        let latest = i64::try_from(deletion.deleted_at.max(finished_at))
            .unwrap_or(i64::MAX)
            .saturating_add(COMPANION_WINDOW_SECS);
        let original = Path::new(&deletion.original_path);
        match crate::recycle_bin::deleted_within(original, started_at..=latest) {
            Ok(items) if deletion_in_trash(&items, deletion).is_some() => return Ok(items),
            Ok(_) => {}
            Err(error) => tracing::debug!("recycle bin records not read: {error}"),
        }
    }
    #[cfg(not(windows))]
    let _ = (deletion, recorded);
    trash::os_limited::list()
}

#[tauri::command]
pub fn get_deleted_items(state: tauri::State<'_, DeletedItemsState>) -> Vec<DeletedImageInfo> {
    state
        .0
        .read()
        .iter()
        .map(|deletion| deletion.info.clone())
        .collect()
}

fn remove_from_history(state: &tauri::State<'_, DeletedItemsState>, deletion: &DeletionRef) {
    state.0.write().retain(|i| !deletion.is(&i.info));
}

fn recorded_sidecars(
    state: &tauri::State<'_, DeletedItemsState>,
    deletion: &DeletionRef,
) -> Option<TrashedSidecars> {
    let items = state.0.read();
    let recorded = items.iter().find(|i| deletion.is(&i.info))?;
    Some(recorded.sidecars.clone())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    /// Version of the restored file, for deleting it again. `None` if it could not be read.
    pub revision: Option<FileRevision>,
    pub sidecar_failures: Vec<FileFailure>,
}

/// Restores exactly this deletion with its sidecars, or refuses with `NothingToRestore`. An `.xmp`
/// that appeared under the image's name meanwhile is refused with `FileExists`, as the image would
/// take it over.
#[tauri::command]
pub async fn restore_from_trash(
    state: tauri::State<'_, DeletedItemsState>,
    deletion: DeletionRef,
) -> CommandResult<Restored> {
    let recorded = recorded_sidecars(&state, &deletion);
    let wanted = deletion.clone();
    let restored = crate::blocking::spawn(move || restore_deletion(&wanted, recorded.as_ref()))
        .await
        .context("Task failed")??;

    remove_from_history(&state, &deletion);
    Ok(restored)
}

fn restore_deletion(
    deletion: &DeletionRef,
    recorded: Option<&TrashedSidecars>,
) -> CommandResult<Restored> {
    let original = Path::new(&deletion.original_path);
    let _edit = FileEditSet::begin(with_sidecar_names(original));
    let items = bin_entries(deletion, recorded).context("Failed to list trash")?;

    let item = deletion_in_trash(&items, deletion).ok_or_else(|| {
        CommandError::new(
            ErrorCode::NothingToRestore,
            format!(
                "The deletion of {} is no longer in the recycle bin",
                deletion.original_path
            ),
        )
    })?;
    refuse_unclaimed_sidecar(original)?;
    let (companions, missing) = companions_of(&items, item, recorded);
    let _own = crate::own_writes::begin(
        std::iter::once(item)
            .chain(companions.iter().copied())
            .map(TrashItem::original_path),
    );

    let revision = FileRevision::across_rename(Path::new(&item.id), || {
        trash::os_limited::restore_all(std::iter::once(item.clone()))
    })
    .context("Failed to restore")?;

    let sidecar_failures = companions
        .into_iter()
        .cloned()
        .filter_map(restore_companion)
        .chain(missing.iter().map(|path| sidecar_left_the_bin(path)))
        .collect();
    Ok(Restored {
        revision,
        sidecar_failures,
    })
}

#[tauri::command]
pub async fn restore_last_deleted(
    state: tauri::State<'_, DeletedItemsState>,
) -> CommandResult<TrashOutcome> {
    let last_item = {
        let items = state.0.read();
        items.last().map(|deletion| deletion.info.clone())
    };

    match last_item {
        Some(item) => {
            let restored = restore_from_trash(state, DeletionRef::of(&item)).await?;
            Ok(TrashOutcome {
                item,
                sidecar_failures: restored.sidecar_failures,
            })
        }
        None => Err(CommandError::new(
            ErrorCode::NothingToRestore,
            "No items to restore",
        )),
    }
}

#[tauri::command]
pub fn clear_deleted_history(state: tauri::State<'_, DeletedItemsState>) {
    state.0.write().clear();
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn deleted(path: &str, time_deleted: i64) -> TrashItem {
        let path = Path::new(path);
        TrashItem {
            id: format!("{}@{time_deleted}", path.display()).into(),
            name: path.file_name().unwrap_or_default().to_os_string(),
            original_parent: path.parent().unwrap_or(Path::new("")).to_path_buf(),
            time_deleted,
        }
    }

    fn deletion(path: &str, started_at: u64, deleted_at: u64) -> DeletionRef {
        DeletionRef {
            original_path: path.to_string(),
            started_at,
            deleted_at,
            revision: None,
        }
    }

    fn deleted_with_content(
        bin: &Path,
        name: &str,
        original: &str,
        content: &[u8],
    ) -> std::io::Result<TrashItem> {
        let path = bin.join(name);
        std::fs::write(&path, content)?;
        std::fs::File::options()
            .write(true)
            .open(&path)?
            .set_modified(std::time::UNIX_EPOCH)?;
        Ok(TrashItem {
            id: path.into_os_string(),
            ..deleted(original, 900)
        })
    }

    #[test]
    fn an_image_of_the_same_size_and_time_is_not_restored_in_place_of_a_purged_one() {
        let dir = tempfile::tempdir().expect("tempdir");
        let original = "C:\\photos\\IMG.png";
        let in_bin = |name: &str, content: &[u8]| {
            deleted_with_content(dir.path(), name, original, content).expect("write bin content")
        };
        let own = in_bin("$RAAAAAA.png", b"own");
        let other = in_bin("$RBBBBBB.png", b"two");
        let own = DeletionRef {
            revision: FileRevision::of(Path::new(&own.id)).ok(),
            ..deletion(original, 900, 900)
        };

        assert_eq!(deletion_in_trash(&[other], &own), None);
    }

    #[test]
    fn the_deleted_version_settles_sidecars_of_the_same_second() {
        let dir = tempfile::tempdir().expect("tempdir");
        let original = "C:\\photos\\IMG.nef.xmp";
        let in_bin = |name: &str, content: &[u8]| {
            deleted_with_content(dir.path(), name, original, content).expect("write bin content")
        };
        let items = [
            deleted("C:\\photos\\IMG.nef", 900),
            in_bin("$RAAAAAA.xmp", b"other marks"),
            in_bin("$RBBBBBB.xmp", b"marks"),
        ];
        let recorded = |revision| TrashedSidecars {
            files: vec![TrashedSidecar {
                path: original.into(),
                revision,
            }],
            finished_at: 900,
        };
        let own = FileRevision::of(Path::new(&items[2].id)).ok();

        assert_eq!(
            companions_of(&items, &items[0], Some(&recorded(own))),
            (vec![&items[2]], Vec::new())
        );
        for unsettled in [Some(&recorded(None)), None] {
            assert_eq!(
                companions_of(&items, &items[0], unsettled),
                (Vec::new(), vec![PathBuf::from(original)]),
                "an ambiguous sidecar must be reported, not guessed"
            );
        }
    }

    #[test]
    fn the_deleted_version_settles_deletions_of_the_same_second() {
        let dir = tempfile::tempdir().expect("tempdir");
        let in_bin = |name: &str, content: &[u8]| {
            deleted_with_content(dir.path(), name, "C:\\photos\\IMG.png", content)
                .expect("write bin content")
        };
        let items = [
            in_bin("$RAAAAAA.png", b"own"),
            in_bin("$RBBBBBB.png", b"other file"),
        ];
        let unknown = deletion("C:\\photos\\IMG.png", 900, 900);
        let own = DeletionRef {
            revision: FileRevision::of(Path::new(&items[0].id)).ok(),
            ..unknown.clone()
        };

        assert_eq!(deletion_in_trash(&items, &own), Some(&items[0]));
        assert_eq!(
            deletion_in_trash(&items[1..], &own),
            None,
            "with its own entry gone, another file must not be taken instead"
        );
        assert_eq!(
            deletion_in_trash(&items, &unknown),
            None,
            "an ambiguous deletion must be refused"
        );
    }

    #[test]
    fn a_later_deletion_of_the_same_path_is_not_restored_in_place_of_this_one() {
        let own = deletion("C:\\photos\\IMG.png", 899, 901);
        let items = [
            deleted("C:\\photos\\IMG.png", 900),
            deleted("C:\\photos\\IMG.png", 950),
        ];

        let main = deletion_in_trash(&items, &own).expect("own entry");
        assert_eq!(main.time_deleted, 900);
        assert!(
            deletion_in_trash(&items[1..], &own).is_none(),
            "with its own entry gone, a newer deletion must not be taken instead"
        );
    }

    #[test]
    fn only_the_sidecar_deleted_with_the_image_is_its_companion() {
        let items = [
            deleted("C:\\photos\\IMG.nef.xmp", 100),
            deleted("C:\\photos\\IMG.nef", 500),
            deleted("C:\\photos\\IMG.nef", 900),
            deleted("C:\\photos\\IMG.nef.xmp", 901),
            deleted("C:\\photos\\other.nef.xmp", 900),
        ];

        let main =
            deletion_in_trash(&items, &deletion("c:/photos/img.NEF", 900, 901)).expect("image");
        assert_eq!(main.time_deleted, 900);
        let (companions, _) = companions_of(&items, main, None);
        assert_eq!(
            companions
                .iter()
                .map(|item| (item.original_path(), item.time_deleted))
                .collect::<Vec<_>>(),
            [(Path::new("C:\\photos\\IMG.nef.xmp").to_path_buf(), 901)]
        );

        let earlier = items
            .iter()
            .find(|item| item.time_deleted == 500)
            .expect("earlier image");
        assert!(companions_of(&items, earlier, None).0.is_empty());
    }

    #[test]
    fn a_sidecar_deleted_just_before_the_image_is_not_its_companion() {
        let items = [
            deleted("C:\\photos\\IMG.xmp", 899),
            deleted("C:\\photos\\IMG.nef", 900),
        ];

        let main =
            deletion_in_trash(&items, &deletion("C:\\photos\\IMG.nef", 900, 900)).expect("image");
        assert!(companions_of(&items, main, None).0.is_empty());
    }

    #[test]
    fn a_recorded_deletion_restores_exactly_its_own_sidecars() {
        let items = [
            deleted("C:\\photos\\IMG.nef", 900),
            deleted("C:\\photos\\IMG.nef.xmp", 905),
            deleted("C:\\photos\\IMG.xmp", 901),
            deleted("C:\\photos\\IMG.nef.xmp", 920),
        ];
        let main =
            deletion_in_trash(&items, &deletion("C:\\photos\\IMG.nef", 900, 906)).expect("image");
        let own = PathBuf::from("C:\\photos\\IMG.nef.xmp");
        let recorded = TrashedSidecars {
            files: vec![TrashedSidecar {
                path: own.clone(),
                revision: None,
            }],
            finished_at: 906,
        };

        let (companions, missing) = companions_of(&items, main, Some(&recorded));

        assert_eq!(
            companions
                .iter()
                .map(|item| (item.original_path(), item.time_deleted))
                .collect::<Vec<_>>(),
            [(own.clone(), 905)]
        );
        assert!(missing.is_empty());

        let (companions, missing) = companions_of(&items[..1], main, Some(&recorded));
        assert!(companions.is_empty());
        assert_eq!(
            missing,
            [own],
            "a recorded sidecar that left the bin is reported"
        );
    }

    #[test]
    fn a_base_name_sidecar_deleted_with_the_image_is_its_companion() {
        let items = [
            deleted("C:\\photos\\IMG.nef", 900),
            deleted("C:\\photos\\IMG.nef.xmp", 900),
            deleted("C:\\photos\\IMG.xmp", 901),
        ];

        let main =
            deletion_in_trash(&items, &deletion("C:\\photos\\IMG.nef", 900, 901)).expect("image");
        let mut restored: Vec<_> = companions_of(&items, main, None)
            .0
            .iter()
            .map(|item| item.original_path())
            .collect();
        restored.sort();
        assert_eq!(
            restored,
            [
                Path::new("C:\\photos\\IMG.nef.xmp").to_path_buf(),
                Path::new("C:\\photos\\IMG.xmp").to_path_buf(),
            ]
        );
    }

    #[test]
    fn trashing_takes_a_base_name_sidecar_only_from_its_sole_owner() {
        let dir = tempfile::tempdir().expect("tempdir");
        let raw = dir.path().join("IMG.nef");
        std::fs::write(&raw, b"raw").expect("write raw");
        let sidecar = dir.path().join("IMG.xmp");
        std::fs::write(&sidecar, b"marks").expect("write sidecar");
        let marks = FileRevision::of(&sidecar).expect("sidecar revision");
        let remove = |target: &Path| {
            std::fs::remove_file(target).map_err(|error| trash::Error::Unknown {
                description: error.to_string(),
            })
        };

        let shared = dir.path().join("IMG.jpg");
        std::fs::write(&shared, b"jpeg").expect("write second owner");
        trash_image_with(&shared.to_string_lossy(), None, remove).expect("trash shared");
        assert!(sidecar.exists(), "the shared sidecar must remain");

        let trashed = trash_image_with(&raw.to_string_lossy(), None, remove).expect("trash raw");
        assert_eq!(
            trashed.sidecars.files,
            [TrashedSidecar {
                path: sidecar.clone(),
                revision: Some(marks),
            }]
        );
        assert!(!raw.exists());
        assert!(
            !sidecar.exists(),
            "the sidecar of the only image must go with it"
        );
    }

    #[test]
    fn trashing_refuses_a_file_edited_since_its_revision() {
        let dir = tempfile::tempdir().expect("tempdir");
        let image = dir.path().join("photo.png");
        std::fs::write(&image, b"pixels").expect("write image");
        let revision = FileRevision::of(&image).expect("revision");
        std::fs::write(&image, b"other pixels").expect("edit image");

        let expected = Some((&revision, OwnEdits::Accept));
        let error = trash_image_with(&image.to_string_lossy(), expected, |target| {
            std::fs::remove_file(target).map_err(|error| trash::Error::Unknown {
                description: error.to_string(),
            })
        })
        .err()
        .expect("an edited file must not be trashed");

        assert_eq!(error.code(), ErrorCode::FileOutdated);
        assert!(image.exists(), "the edited file must stay in place");
    }

    #[test]
    fn a_folder_under_an_image_name_is_not_trashed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let folder = dir.path().join("b.jpg");
        std::fs::create_dir(&folder).expect("create folder");
        std::fs::write(folder.join("inside.jpg"), b"pixels").expect("write inside");

        let error = trash_image_with(&folder.to_string_lossy(), None, |target| {
            std::fs::remove_dir_all(target).map_err(|error| trash::Error::Unknown {
                description: error.to_string(),
            })
        })
        .err()
        .expect("a folder must not be trashed as an image");

        assert_eq!(error.code(), ErrorCode::PathNotAllowed);
        assert!(folder.join("inside.jpg").exists());
    }

    /// A scanned duplicate rated since is no longer the scanned file, while undoing a copy
    /// still trashes a copy rated since.
    #[test]
    fn only_undo_accepts_a_file_rated_in_the_app_since_its_revision() {
        let dir = tempfile::tempdir().expect("tempdir");
        let image = dir.path().join("photo.png");
        image::RgbImage::from_pixel(4, 4, image::Rgb([1, 2, 3]))
            .save(&image)
            .expect("write image");
        let revision = FileRevision::of(&image).expect("revision");
        let rated = crate::marks::Marks {
            rating: 3,
            label: None,
        };
        crate::marks::write(&image.to_string_lossy(), &rated).expect("rate");
        let remove = |target: &Path| {
            std::fs::remove_file(target).map_err(|error| trash::Error::Unknown {
                description: error.to_string(),
            })
        };

        let refused = trash_image_with(
            &image.to_string_lossy(),
            Some((&revision, OwnEdits::Refuse)),
            remove,
        )
        .err()
        .expect("a scanned duplicate rated since must stay");
        assert_eq!(refused.code(), ErrorCode::FileOutdated);

        trash_image_with(
            &image.to_string_lossy(),
            Some((&revision, OwnEdits::Accept)),
            remove,
        )
        .expect("undo trashes a copy rated since");
        assert!(!image.exists());
    }

    #[test]
    fn a_sidecar_left_behind_by_trashing_is_reported() {
        let dir = tempfile::tempdir().expect("tempdir");
        let image = dir.path().join("photo.png");
        std::fs::write(&image, b"pixels").expect("write image");
        let sidecar = dir.path().join("photo.png.xmp");
        std::fs::write(&sidecar, b"marks").expect("write sidecar");

        let trashed = trash_image_with(&image.to_string_lossy(), None, |target| {
            if target == sidecar {
                return Err(trash::Error::CouldNotAccess {
                    target: target.to_string_lossy().into_owned(),
                });
            }
            std::fs::remove_file(target).map_err(|error| trash::Error::Unknown {
                description: error.to_string(),
            })
        })
        .expect("trash");

        assert!(!image.exists(), "the image must go to the recycle bin");
        assert!(
            trashed.sidecars.files.is_empty(),
            "the remaining sidecar is not part of the deletion"
        );
        assert_eq!(
            trashed
                .failures
                .iter()
                .map(|failure| failure.path.as_str())
                .collect::<Vec<_>>(),
            [sidecar.to_string_lossy()]
        );
    }

    #[test]
    #[ignore = "uses the real recycle bin"]
    fn a_fresh_deletion_is_found_without_listing_the_whole_bin() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dir = dir.path().canonicalize().expect("canonicalize");
        let image = dir.join("photo.png");
        std::fs::write(&image, b"pixels").expect("write image");
        let plain = image
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .to_string();
        let started_at = unix_now();
        trash_image_with(&plain, None, |target| trash::delete(target)).expect("trash");
        let own = deletion(&plain, started_at, unix_now());

        let seconds = i64::try_from(own.started_at).expect("start")
            ..=i64::try_from(own.deleted_at).expect("end");
        let recent =
            crate::recycle_bin::deleted_within(Path::new(&plain), seconds).expect("records");
        let found = deletion_in_trash(&recent, &own).expect("own entry").clone();
        let listed = trash::os_limited::list().expect("list");
        assert_eq!(deletion_in_trash(&listed, &own), Some(&found));

        trash::os_limited::restore_all([found]).expect("restore");
        assert_eq!(std::fs::read(&image).expect("read"), b"pixels");
    }

    #[test]
    #[ignore = "uses the real recycle bin"]
    fn a_restore_waits_for_a_foreign_sidecar_to_go_and_returns_the_restored_version() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dir = crate::utils::canonicalize_normalized(dir.path()).expect("canonicalize");
        let image = dir.join("photo.tif");
        std::fs::write(&image, b"pixels").expect("write image");
        let path = image.to_string_lossy().into_owned();
        let trashed = trash_image_with(&path, None, |target| trash::delete(target)).expect("trash");
        let own = DeletionRef {
            revision: trashed.revision,
            ..deletion(&path, trashed.started_at, trashed.deleted_at)
        };

        for name in ["photo.tif.xmp", "photo.xmp"] {
            let foreign = dir.join(name);
            std::fs::write(&foreign, b"foreign marks").expect("write foreign sidecar");
            let error = restore_deletion(&own, Some(&trashed.sidecars))
                .expect_err("the image must not take the sidecar over");
            assert_eq!(error.code(), ErrorCode::FileExists, "{name}");
            assert!(!image.exists());
            std::fs::remove_file(&foreign).expect("remove foreign sidecar");
        }

        let restored = restore_deletion(&own, Some(&trashed.sidecars)).expect("restore");
        assert_eq!(std::fs::read(&image).expect("read"), b"pixels");
        assert_eq!(restored.revision, FileRevision::of(&image).ok());
    }

    /// Thumbnails and scaled decoding run on Tokio blocking threads in the MTA, and deletes land
    /// on the same pool. `trash` panics on an apartment mismatch, which aborts a release build.
    #[test]
    fn trash_operations_survive_an_mta_thread() {
        crate::windows_thumbnail::ensure_com_initialized().expect("COM MTA");

        let result = trash::os_limited::is_empty();
        assert!(result.is_ok(), "listing the recycle bin failed: {result:?}");
    }
}
