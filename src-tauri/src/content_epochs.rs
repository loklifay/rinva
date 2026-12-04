//! Content generations of image paths, part of thumbnail and render cache keys.
//!
//! A key tells versions apart by size and whole-second modification time. Other edits, learned
//! from own writes ([`crate::own_writes`]) and the watcher, give the path a new generation: a
//! timestamp increasing within the process. The thumbnail writer stores generations with its
//! thumbnails and drops one once no older thumbnail is left.

use crate::utils::{ext_of, is_supported_extension, path_compare_key};
use parking_lot::RwLock;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

/// Earlier-session marks kept in memory after a lookup. On overflow the cache is cleared: a
/// later lookup reads the table again.
const REMEMBERED_STORED: usize = 65_536;

#[derive(Default)]
struct State {
    /// Marks of this session; newer than anything in the cache.
    changed: HashMap<u128, u64>,
    /// Marks not yet persisted to the cache.
    unsaved: HashMap<u128, u64>,
    /// Marks of earlier sessions looked up so far. `0` records that the table has none. A row
    /// added to the table later belongs to a mark of this session, which [`State::changed`] holds.
    stored: HashMap<u128, u64>,
}

impl State {
    fn known(&self, id: u128) -> Option<u64> {
        self.changed
            .get(&id)
            .or_else(|| self.stored.get(&id))
            .copied()
    }

    fn remember_stored(&mut self, found: impl IntoIterator<Item = (u128, u64)>) {
        for (id, epoch) in found {
            if self.stored.len() >= REMEMBERED_STORED {
                self.stored.clear();
            }
            self.stored.insert(id, epoch);
        }
    }
}

static STATE: LazyLock<RwLock<State>> = LazyLock::new(RwLock::default);
static LAST_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Path identifier in the generation table. The path is taken in comparison form:
/// `C:\A.JPG` and `c:/a.jpg` are one file.
pub(crate) fn id_of(path: &Path) -> u128 {
    xxhash_rust::xxh3::xxh3_128(path_compare_key(path).as_bytes())
}

/// Seconds of the wall clock at which a generation was made.
pub(crate) fn epoch_secs(epoch: u64) -> u64 {
    epoch / 1_000_000_000
}

fn fresh_epoch() -> u64 {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_nanos()).unwrap_or(u64::MAX)
        });
    let next = |previous: u64| now.max(previous.saturating_add(1));
    next(LAST_EPOCH.update(Ordering::SeqCst, Ordering::SeqCst, next))
}

fn is_relevant(path: &Path) -> bool {
    is_supported_extension(&ext_of(path))
}

/// Records that the content of the paths changed, by an own write or a foreign edit.
pub(crate) fn mark_changed<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) {
    let ids: Vec<u128> = paths
        .into_iter()
        .filter(|path| is_relevant(path.as_ref()))
        .map(|path| id_of(path.as_ref()))
        .collect();
    if ids.is_empty() {
        return;
    }
    let mut state = STATE.write();
    for id in ids {
        let epoch = fresh_epoch();
        state.changed.insert(id, epoch);
        state.unsaved.insert(id, epoch);
    }
}

/// Content generation of a path; `0` means no edit invisible to size and time was seen.
pub(crate) fn current(path: &Path) -> u64 {
    epoch_of(path, crate::commands::thumbnail::stored_content_epochs)
}

/// Looks up the earlier-session marks of a batch in one cache read, so [`current`] for each path
/// does not open a transaction of its own.
pub(crate) fn prefetch<'a>(paths: impl IntoIterator<Item = &'a Path>) {
    prefetch_with(paths, crate::commands::thumbnail::stored_content_epochs);
}

/// `load` returns the stored marks of the ids in order, `0` for an absent one, or `None` if the
/// table cannot be read.
type LoadStored = fn(&[u128]) -> Option<Vec<u64>>;

fn prefetch_with<'a>(paths: impl IntoIterator<Item = &'a Path>, load: LoadStored) {
    let missing: Vec<u128> = {
        let state = STATE.read();
        paths
            .into_iter()
            .filter(|path| is_relevant(path))
            .map(id_of)
            .filter(|id| state.known(*id).is_none())
            .collect()
    };
    if missing.is_empty() {
        return;
    }
    // The table is read without the lock, so marks and lookups of other threads do not wait.
    if let Some(found) = load(&missing) {
        STATE
            .write()
            .remember_stored(missing.into_iter().zip(found));
    }
}

fn epoch_of(path: &Path, load: LoadStored) -> u64 {
    if !is_relevant(path) {
        return 0;
    }
    let id = id_of(path);
    if let Some(epoch) = STATE.read().known(id) {
        return epoch;
    }
    let Some(stored) = load(&[id]).and_then(|found| found.first().copied()) else {
        return 0;
    };
    let mut state = STATE.write();
    // A mark made while the table was read is newer than the stored one.
    if let Some(&epoch) = state.changed.get(&id) {
        return epoch;
    }
    state.remember_stored([(id, stored)]);
    stored
}

/// Marks due to be persisted to the cache. If the write fails, return them via
/// [`keep_unsaved`].
pub(crate) fn take_unsaved() -> Vec<(u128, u64)> {
    STATE.write().unsaved.drain().collect()
}

/// Returns marks that could not be persisted. A newer mark of the same path made meanwhile is
/// not overwritten.
pub(crate) fn keep_unsaved(epochs: Vec<(u128, u64)>) {
    let mut state = STATE.write();
    for (id, epoch) in epochs {
        state.unsaved.entry(id).or_insert(epoch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nothing_stored(ids: &[u128]) -> Option<Vec<u64>> {
        Some(vec![0; ids.len()])
    }

    #[test]
    fn a_change_gives_a_new_epoch_for_every_spelling_of_the_path() {
        let path = Path::new("C:/photos/content_epochs_spelling.png");
        let before = epoch_of(path, nothing_stored);

        mark_changed([Path::new(r"c:\PHOTOS\content_epochs_spelling.PNG")]);
        let first = epoch_of(path, nothing_stored);
        mark_changed([path]);
        let second = epoch_of(path, nothing_stored);

        assert_ne!(before, first);
        assert!(second > first);
    }

    #[test]
    fn only_image_paths_get_an_epoch() {
        let settings = Path::new("C:/app/content_epochs_settings.json");

        mark_changed([settings]);

        assert_eq!(epoch_of(settings, nothing_stored), 0);
        assert!(
            !STATE.read().unsaved.contains_key(&id_of(settings)),
            "a non-image mark is persisted"
        );
    }

    #[test]
    fn stored_epochs_are_read_by_id_and_remembered() {
        static LOOKUPS: AtomicU64 = AtomicU64::new(0);
        fn stored(ids: &[u128]) -> Option<Vec<u64>> {
            LOOKUPS.fetch_add(1, Ordering::SeqCst);
            Some(ids.iter().map(|_| 7).collect())
        }
        let first = Path::new("C:/photos/content_epochs_stored_a.png");
        let second = Path::new("C:/photos/content_epochs_stored_b.png");

        prefetch_with([first, second], stored);
        assert_eq!(epoch_of(first, stored), 7);
        assert_eq!(epoch_of(second, stored), 7);

        assert_eq!(LOOKUPS.load(Ordering::SeqCst), 1, "one read for the batch");
    }
}
