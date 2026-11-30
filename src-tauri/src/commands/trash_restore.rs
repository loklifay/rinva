use crate::commands::batch::FileFailure;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::FileRevision;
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
    pub deleted_at: u64,
    pub size: u64,
}

#[derive(Default)]
pub struct DeletedItemsState(RwLock<Vec<Deletion>>);

/// History entry plus the sidecars this deletion actually trashed. Restore uses them to tell
/// its own sidecar from a same-named one deleted separately; the frontend never sees them.
struct Deletion {
    info: DeletedImageInfo,
    companions: Vec<std::path::PathBuf>,
}

/// With `expected`, another version of the file is refused, as in [`trash_image`].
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

    let (name, size, trashed) = tokio::task::spawn_blocking(move || {
        let path_obj = Path::new(&path_clone);
        let name = path_obj
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
            .to_string();
        let size = std::fs::metadata(&path_clone).map(|m| m.len()).unwrap_or(0);

        let trashed = trash_image_with(&path_clone, expected.as_ref(), |target| {
            trash::delete(target)
        })?;
        Ok::<_, CommandError>((name, size, trashed))
    })
    .await
    .context("Task failed")??;

    // Taken after the sidecars are trashed: restore uses it as the upper bound of the window.
    let info = DeletedImageInfo {
        original_path: path,
        name,
        thumbnail,
        deleted_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        size,
    };

    let key = path_compare_key(Path::new(&info.original_path));
    let mut items = state.0.write();
    items.retain(|i| path_compare_key(Path::new(&i.info.original_path)) != key);
    items.push(Deletion {
        info: info.clone(),
        companions: trashed.companions,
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

/// Returns the sidecars left in place ([`trash_companion`]). Runs under the file edit queue
/// ([`crate::file_edit::FileEdit`]) so an earlier edit cannot publish the file back. With
/// `expected`, another version of the file is refused before anything is trashed.
pub(crate) fn trash_image(
    path: &str,
    expected: Option<&FileRevision>,
) -> CommandResult<Vec<FileFailure>> {
    Ok(trash_image_with(path, expected, |target| trash::delete(target))?.failures)
}

/// Result of [`trash_image_with`]: sidecars trashed after the image and those left in place.
struct Trashed {
    companions: Vec<std::path::PathBuf>,
    failures: Vec<FileFailure>,
}

/// [`trash_image`] with an injectable delete. Sidecars are collected before the image goes, as
/// `<stem>.xmp` is its own only while it is the sole image with that stem, and are trashed
/// strictly after it; [`companions_of`] relies on that order.
fn trash_image_with(
    path: &str,
    expected: Option<&FileRevision>,
    delete: impl Fn(&Path) -> Result<(), trash::Error>,
) -> CommandResult<Trashed> {
    let _edit = crate::file_edit::FileEdit::begin(path);
    if let Some(expected) = expected {
        expected.ensure_current(Path::new(path))?;
    }
    let _own = crate::own_writes::begin([path]);
    let companions = crate::xmp::companions(path);
    delete(Path::new(path)).context("Failed to delete")?;
    let mut trashed = Trashed {
        companions: Vec::new(),
        failures: Vec::new(),
    };
    for (sidecar, _) in companions {
        match trash_companion(&sidecar, &delete) {
            Some(failure) => trashed.failures.push(failure),
            None => trashed.companions.push(sidecar),
        }
    }
    Ok(trashed)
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

/// The most recent deletion with this original path.
fn newest_deleted<'a>(items: &'a [TrashItem], path: &Path) -> Option<&'a TrashItem> {
    let key = path_compare_key(path);
    items
        .iter()
        .filter(|item| path_compare_key(&item.original_path()) == key)
        .max_by_key(|item| item.time_deleted)
}

/// What the history knows about an image deletion.
struct KnownDeletion<'a> {
    /// Sidecars this deletion trashed.
    companions: &'a [PathBuf],
    /// Second the deletion ended, after all sidecars.
    finished_at: i64,
}

/// Sidecars trashed by the same deletion as `main`, one per name. A same-named sidecar deleted
/// before the image is foreign ([`trash_image_with`]); the closest candidate wins, as the trash
/// has one-second precision. With a history entry only its sidecars up to the deletion end
/// qualify; without one, both [`SidecarNaming`] names within [`COMPANION_WINDOW_SECS`].
fn companions_of<'a>(
    items: &'a [TrashItem],
    main: &TrashItem,
    known: Option<&KnownDeletion<'_>>,
) -> Vec<&'a TrashItem> {
    let image = main.original_path().to_string_lossy().into_owned();
    let (keys, latest): (std::collections::BTreeSet<String>, i64) = match known {
        Some(known) => (
            known
                .companions
                .iter()
                .map(|path| path_compare_key(path))
                .collect(),
            known.finished_at,
        ),
        None => (
            [SidecarNaming::FullName, SidecarNaming::BaseName]
                .into_iter()
                .map(|naming| path_compare_key(&naming.path_for(&image)))
                .collect(),
            main.time_deleted + COMPANION_WINDOW_SECS,
        ),
    };
    keys.into_iter()
        .filter_map(|key| {
            items
                .iter()
                .filter(|item| {
                    path_compare_key(&item.original_path()) == key
                        && (main.time_deleted..=latest).contains(&item.time_deleted)
                })
                .min_by_key(|item| item.time_deleted)
        })
        .collect()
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

#[tauri::command]
pub fn get_deleted_items(state: tauri::State<'_, DeletedItemsState>) -> Vec<DeletedImageInfo> {
    state
        .0
        .read()
        .iter()
        .map(|deletion| deletion.info.clone())
        .collect()
}

fn remove_from_history(state: &tauri::State<'_, DeletedItemsState>, original_path: &str) {
    let key = path_compare_key(Path::new(original_path));
    let mut items = state.0.write();
    items.retain(|i| path_compare_key(Path::new(&i.info.original_path)) != key);
}

/// Sidecars and end time of the latest recorded deletion of this path.
fn recorded_deletion(
    state: &tauri::State<'_, DeletedItemsState>,
    original_path: &str,
) -> Option<(Vec<PathBuf>, i64)> {
    let key = path_compare_key(Path::new(original_path));
    let items = state.0.read();
    let deletion = items
        .iter()
        .rfind(|i| path_compare_key(Path::new(&i.info.original_path)) == key)?;
    Some((
        deletion.companions.clone(),
        i64::try_from(deletion.info.deleted_at).ok()?,
    ))
}

/// Returns the sidecars that failed to restore with the image.
#[tauri::command]
pub async fn restore_from_trash(
    state: tauri::State<'_, DeletedItemsState>,
    original_path: String,
) -> CommandResult<Vec<FileFailure>> {
    let original_path_clone = original_path.clone();
    let recorded = recorded_deletion(&state, &original_path);

    let sidecar_failures = tokio::task::spawn_blocking(move || {
        let items = trash::os_limited::list().context("Failed to list trash")?;

        let item = newest_deleted(&items, Path::new(&original_path_clone))
            .ok_or_else(|| "File not found in trash".to_string())?;
        // A deletion after the recorded end is foreign, e.g. from Explorer.
        let known = recorded
            .as_ref()
            .filter(|(_, finished_at)| item.time_deleted <= *finished_at)
            .map(|(companions, finished_at)| KnownDeletion {
                companions,
                finished_at: *finished_at,
            });
        let companions: Vec<TrashItem> = companions_of(&items, item, known.as_ref())
            .into_iter()
            .cloned()
            .collect();
        let _own = crate::own_writes::begin(
            std::iter::once(item.original_path())
                .chain(companions.iter().map(TrashItem::original_path)),
        );

        trash::os_limited::restore_all(std::iter::once(item.clone()))
            .context("Failed to restore")?;

        Ok::<_, CommandError>(
            companions
                .into_iter()
                .filter_map(restore_companion)
                .collect(),
        )
    })
    .await
    .context("Task failed")??;

    remove_from_history(&state, &original_path);
    Ok(sidecar_failures)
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
            let sidecar_failures = restore_from_trash(state, item.original_path.clone()).await?;
            Ok(TrashOutcome {
                item,
                sidecar_failures,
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

    #[test]
    fn only_the_sidecar_deleted_with_the_image_is_its_companion() {
        let items = [
            deleted("C:\\photos\\IMG.nef.xmp", 100),
            deleted("C:\\photos\\IMG.nef", 500),
            deleted("C:\\photos\\IMG.nef", 900),
            deleted("C:\\photos\\IMG.nef.xmp", 901),
            deleted("C:\\photos\\other.nef.xmp", 900),
        ];

        let main = newest_deleted(&items, Path::new("c:/photos/img.NEF")).expect("image");
        assert_eq!(main.time_deleted, 900);
        let companions = companions_of(&items, main, None);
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
        assert!(companions_of(&items, earlier, None).is_empty());
    }

    #[test]
    fn a_sidecar_deleted_just_before_the_image_is_not_its_companion() {
        let items = [
            deleted("C:\\photos\\IMG.xmp", 899),
            deleted("C:\\photos\\IMG.nef", 900),
        ];

        let main = newest_deleted(&items, Path::new("C:\\photos\\IMG.nef")).expect("image");
        assert!(companions_of(&items, main, None).is_empty());
    }

    #[test]
    fn a_recorded_deletion_restores_exactly_its_own_sidecars() {
        let items = [
            deleted("C:\\photos\\IMG.nef", 900),
            deleted("C:\\photos\\IMG.nef.xmp", 905),
            deleted("C:\\photos\\IMG.xmp", 901),
            deleted("C:\\photos\\IMG.nef.xmp", 920),
        ];
        let main = newest_deleted(&items, Path::new("C:\\photos\\IMG.nef")).expect("image");
        let trashed = [PathBuf::from("C:\\photos\\IMG.nef.xmp")];
        let known = KnownDeletion {
            companions: &trashed,
            finished_at: 906,
        };

        let companions = companions_of(&items, main, Some(&known));

        assert_eq!(
            companions
                .iter()
                .map(|item| (item.original_path(), item.time_deleted))
                .collect::<Vec<_>>(),
            [(trashed[0].clone(), 905)]
        );
    }

    #[test]
    fn a_base_name_sidecar_deleted_with_the_image_is_its_companion() {
        let items = [
            deleted("C:\\photos\\IMG.nef", 900),
            deleted("C:\\photos\\IMG.nef.xmp", 900),
            deleted("C:\\photos\\IMG.xmp", 901),
        ];

        let main = newest_deleted(&items, Path::new("C:\\photos\\IMG.nef")).expect("image");
        let mut restored: Vec<_> = companions_of(&items, main, None)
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
        assert_eq!(trashed.companions, std::slice::from_ref(&sidecar));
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

        let error = trash_image_with(&image.to_string_lossy(), Some(&revision), |target| {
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
            trashed.companions.is_empty(),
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

    /// Thumbnails and scaled decoding run on Tokio blocking threads in the MTA, and deletes land
    /// on the same pool. `trash` panics on an apartment mismatch, which aborts a release build.
    #[test]
    fn trash_operations_survive_an_mta_thread() {
        crate::windows_thumbnail::ensure_com_initialized().expect("COM MTA");

        let result = trash::os_limited::is_empty();
        assert!(result.is_ok(), "listing the recycle bin failed: {result:?}");
    }
}
