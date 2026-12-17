use crate::commands::batch::FileFailure;
use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};
use crate::file_edit::{FileRevision, OwnEdits};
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
    /// Second the deletion ended, after its sidecars.
    pub deleted_at: u64,
    pub size: u64,
}

/// Which deletion to restore: its path and the seconds bounding it ([`DeletedImageInfo`]).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletionRef {
    pub original_path: String,
    pub started_at: u64,
    pub deleted_at: u64,
}

impl DeletionRef {
    fn of(info: &DeletedImageInfo) -> Self {
        Self {
            original_path: info.original_path.clone(),
            started_at: info.started_at,
            deleted_at: info.deleted_at,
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
    companions: Vec<std::path::PathBuf>,
}

/// With `expected`, another version of the file is refused, as in [`trash_image`], but one made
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

    let (name, size, started_at, trashed) = crate::blocking::spawn(move || {
        let path_obj = Path::new(&path_clone);
        let name = path_obj
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
            .to_string();
        let size = std::fs::metadata(&path_clone).map(|m| m.len()).unwrap_or(0);

        let started_at = unix_now();
        let expected = expected
            .as_ref()
            .map(|revision| (revision, OwnEdits::Accept));
        let trashed = trash_image_with(&path_clone, expected, |target| trash::delete(target))?;
        Ok::<_, CommandError>((name, size, started_at, trashed))
    })
    .await
    .context("Task failed")??;

    let info = DeletedImageInfo {
        original_path: path,
        name,
        thumbnail,
        started_at,
        // Taken after the sidecars are trashed: restore uses it as the upper bound of the window.
        deleted_at: unix_now(),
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

/// Returns the sidecars left in place ([`trash_companion`]). Runs under the file edit queue so
/// an earlier edit cannot publish the file back. With `expected`, other versions are refused.
pub(crate) fn trash_image(
    path: &str,
    expected: Option<&FileRevision>,
) -> CommandResult<Vec<FileFailure>> {
    let expected = expected.map(|revision| (revision, OwnEdits::Refuse));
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
    expected: Option<(&FileRevision, OwnEdits)>,
    delete: impl Fn(&Path) -> Result<(), trash::Error>,
) -> CommandResult<Trashed> {
    let _edit = crate::file_edit::FileEdit::begin(path);
    if let Some((expected, own_edits)) = expected {
        expected.ensure_current(Path::new(path), own_edits)?;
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

/// The recycle bin entry of this deletion: its path, deleted within its seconds. A later deletion
/// of the same path, from Explorer or of a newer file, is someone else's.
fn deletion_in_trash<'a>(items: &'a [TrashItem], deletion: &DeletionRef) -> Option<&'a TrashItem> {
    let key = path_compare_key(Path::new(&deletion.original_path));
    let started_at = i64::try_from(deletion.started_at).ok()?;
    let deleted_at = i64::try_from(deletion.deleted_at).ok()?;
    items
        .iter()
        .filter(|item| {
            path_compare_key(&item.original_path()) == key
                && (started_at..=deleted_at).contains(&item.time_deleted)
        })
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

/// Recycle bin entries among which `deletion` and its sidecars are looked up: those of its own
/// seconds, or the whole bin when the deletion is not among them.
fn bin_entries(deletion: &DeletionRef) -> Result<Vec<TrashItem>, trash::Error> {
    #[cfg(windows)]
    {
        let started_at = i64::try_from(deletion.started_at).unwrap_or(i64::MAX);
        let latest = i64::try_from(deletion.deleted_at)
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
    let _ = deletion;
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

/// Sidecars and end time of this deletion, if the history still holds it.
fn recorded_deletion(
    state: &tauri::State<'_, DeletedItemsState>,
    deletion: &DeletionRef,
) -> Option<(Vec<PathBuf>, i64)> {
    let items = state.0.read();
    let recorded = items.iter().find(|i| deletion.is(&i.info))?;
    Some((
        recorded.companions.clone(),
        i64::try_from(recorded.info.deleted_at).ok()?,
    ))
}

/// Restores exactly this deletion with its sidecars, or refuses with `NothingToRestore` when
/// its entry has left the recycle bin. Returns the sidecars that failed to restore.
#[tauri::command]
pub async fn restore_from_trash(
    state: tauri::State<'_, DeletedItemsState>,
    deletion: DeletionRef,
) -> CommandResult<Vec<FileFailure>> {
    let recorded = recorded_deletion(&state, &deletion);
    let wanted = deletion.clone();

    let sidecar_failures = crate::blocking::spawn(move || {
        let items = bin_entries(&wanted).context("Failed to list trash")?;

        let item = deletion_in_trash(&items, &wanted).ok_or_else(|| {
            CommandError::new(
                ErrorCode::NothingToRestore,
                format!(
                    "The deletion of {} is no longer in the recycle bin",
                    wanted.original_path
                ),
            )
        })?;
        let known = recorded
            .as_ref()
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

    remove_from_history(&state, &deletion);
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
            let sidecar_failures = restore_from_trash(state, DeletionRef::of(&item)).await?;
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

    fn deletion(path: &str, started_at: u64, deleted_at: u64) -> DeletionRef {
        DeletionRef {
            original_path: path.to_string(),
            started_at,
            deleted_at,
        }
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

        let main =
            deletion_in_trash(&items, &deletion("C:\\photos\\IMG.nef", 900, 900)).expect("image");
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
        let main =
            deletion_in_trash(&items, &deletion("C:\\photos\\IMG.nef", 900, 906)).expect("image");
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

        let main =
            deletion_in_trash(&items, &deletion("C:\\photos\\IMG.nef", 900, 901)).expect("image");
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
        trash_image(&plain, None).expect("trash");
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

    /// Thumbnails and scaled decoding run on Tokio blocking threads in the MTA, and deletes land
    /// on the same pool. `trash` panics on an apartment mismatch, which aborts a release build.
    #[test]
    fn trash_operations_survive_an_mta_thread() {
        crate::windows_thumbnail::ensure_com_initialized().expect("COM MTA");

        let result = trash::os_limited::is_empty();
        assert!(result.is_ok(), "listing the recycle bin failed: {result:?}");
    }
}
