//! Content generations of paths, used in thumbnail and render cache keys.
//!
//! A cache key tells file versions apart by size and modification time with one-second
//! precision. Edits those do not reveal are learned from the app's own write points
//! ([`crate::own_writes`]) and the folder watcher, and the path gets a new generation that
//! enters the key.
//!
//! A generation is a timestamp strictly increasing within the process, not a counter, so a mark
//! need not know the previous value from the cache. The thumbnail writer (`commands::thumbnail`)
//! persists marks into the cache table in the same transaction as the thumbnail.

use crate::utils::path_compare_key;
use parking_lot::RwLock;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Default)]
struct State {
    /// Marks of this session; newer than anything in the cache.
    changed: HashMap<u128, u64>,
    /// Marks not yet persisted to the cache.
    unsaved: HashMap<u128, u64>,
    /// Marks of earlier sessions, read from the cache on first access.
    persisted: Option<HashMap<u128, u64>>,
}

static STATE: LazyLock<RwLock<State>> = LazyLock::new(RwLock::default);
static LAST_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Path identifier in the generation table. The path is taken in comparison form:
/// `C:\A.JPG` and `c:/a.jpg` are one file.
pub(crate) fn id_of(path: &Path) -> u128 {
    xxhash_rust::xxh3::xxh3_128(path_compare_key(path).as_bytes())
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

/// Records that the content of the paths changed, by an own write or a foreign edit.
pub(crate) fn mark_changed<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) {
    let mut state = STATE.write();
    for path in paths {
        let id = id_of(path.as_ref());
        let epoch = fresh_epoch();
        state.changed.insert(id, epoch);
        state.unsaved.insert(id, epoch);
    }
}

/// Content generation of a path; `0` means no edit invisible to size and time was seen.
pub(crate) fn current(path: &Path) -> u64 {
    epoch_of(path, crate::commands::thumbnail::stored_content_epochs)
}

/// [`current`] with an explicit source of earlier-session marks; `load` is called once per
/// process.
fn epoch_of(path: &Path, load: impl FnOnce() -> HashMap<u128, u64>) -> u64 {
    let id = id_of(path);
    {
        let state = STATE.read();
        if let Some(&epoch) = state.changed.get(&id) {
            return epoch;
        }
        if let Some(persisted) = &state.persisted {
            return persisted.get(&id).copied().unwrap_or(0);
        }
    }
    let mut state = STATE.write();
    if let Some(&epoch) = state.changed.get(&id) {
        return epoch;
    }
    state
        .persisted
        .get_or_insert_with(load)
        .get(&id)
        .copied()
        .unwrap_or(0)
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

    #[test]
    fn a_change_gives_a_new_epoch_for_every_spelling_of_the_path() {
        let path = Path::new("C:/photos/content_epochs_spelling.png");
        let before = epoch_of(path, HashMap::new);

        mark_changed([Path::new(r"c:\PHOTOS\content_epochs_spelling.PNG")]);
        let first = epoch_of(path, HashMap::new);
        mark_changed([path]);
        let second = epoch_of(path, HashMap::new);

        assert_ne!(before, first);
        assert!(second > first);
    }
}
