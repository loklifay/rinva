//! Writes made by the application itself.
//!
//! The registry suppresses the folder watcher's echo of own writes: a path is marked before the
//! write and stays "own" for a short time after it. The frontend learns of own edits from the
//! writer. The marks are set by the shared write points ([`crate::atomic_write::TempFile`], name
//! reservation, rename, sidecar move, trash and date edits), not by each command.

use crate::utils::path_compare_key;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

/// How long a path stays own after a write ends, leaving slack for a busy watcher thread. A
/// foreign edit of the same file inside this window goes unnoticed.
const GRACE: Duration = Duration::from_secs(2);

struct Mark {
    /// Number of writes to this path in progress.
    active: usize,
    released: Instant,
}

impl Mark {
    fn is_live(&self, now: Instant) -> bool {
        self.active > 0 || now.saturating_duration_since(self.released) <= GRACE
    }
}

#[derive(Default)]
struct Registry {
    marks: HashMap<String, Mark>,
    /// Expired marks are swept at most once per [`GRACE`], so a write does not scan every mark.
    /// An expired mark left until then is ignored by [`Mark::is_live`].
    swept: Option<Instant>,
}

impl Registry {
    fn sweep_expired(&mut self, now: Instant) {
        if self
            .swept
            .is_some_and(|swept| now.saturating_duration_since(swept) < GRACE)
        {
            return;
        }
        self.marks.retain(|_, mark| mark.is_live(now));
        self.swept = Some(now);
    }
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);

/// Mark of an own write. The path stays own while the mark lives and for [`GRACE`] after it is
/// dropped.
#[must_use = "the mark is removed on drop, so without binding it to a variable it would not outlive the write"]
pub struct OwnWrite {
    keys: Vec<String>,
}

/// The end of a write also marks new content for the thumbnail cache ([`crate::content_epochs`]):
/// an own edit may keep size and modification time, and the watcher echo is suppressed.
impl Drop for OwnWrite {
    fn drop(&mut self) {
        crate::content_epochs::mark_changed(self.keys.iter().map(Path::new));
        let now = Instant::now();
        let mut registry = REGISTRY.lock();
        for key in &self.keys {
            if let Some(mark) = registry.marks.get_mut(key) {
                mark.active = mark.active.saturating_sub(1);
                mark.released = now;
            }
        }
    }
}

/// Marks paths before a write touches them; the event can outrun the return of the call that
/// caused it.
pub fn begin<P: AsRef<Path>>(paths: impl IntoIterator<Item = P>) -> OwnWrite {
    let now = Instant::now();
    let keys: Vec<String> = paths
        .into_iter()
        .map(|path| path_compare_key(path.as_ref()))
        .collect();
    let mut registry = REGISTRY.lock();
    registry.sweep_expired(now);
    for key in &keys {
        registry
            .marks
            .entry(key.clone())
            .and_modify(|mark| mark.active += 1)
            .or_insert(Mark {
                active: 1,
                released: now,
            });
    }
    OwnWrite { keys }
}

/// True if an event for this path is the echo of an own write. Temporary siblings of atomic writes
/// are recognized by the process marker in their name.
pub fn is_own(path: &Path) -> bool {
    if crate::atomic_write::is_own_temp_sibling(path) {
        return true;
    }
    let now = Instant::now();
    REGISTRY
        .lock()
        .marks
        .get(&path_compare_key(path))
        .is_some_and(|mark| mark.is_live(now))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_stays_own_while_written_and_shortly_after() {
        let path = Path::new("C:/photos/own_writes_live.jpg");
        assert!(!is_own(path));

        let first = begin([path]);
        let second = begin([Path::new("c:\\PHOTOS\\own_writes_live.JPG")]);
        drop(first);
        assert!(
            is_own(path),
            "the second write of the same path is still running"
        );
        drop(second);
        assert!(
            is_own(path),
            "right after the write the path is still our own"
        );
        assert!(!is_own(Path::new("C:/photos/own_writes_other.jpg")));
    }

    #[test]
    fn an_expired_mark_no_longer_counts() {
        let mark = Mark {
            active: 0,
            released: Instant::now(),
        };
        let later = mark.released + GRACE + Duration::from_millis(1);
        assert!(!mark.is_live(later));
        assert!(Mark { active: 1, ..mark }.is_live(later));
    }

    #[test]
    fn expired_marks_are_swept_at_most_once_per_grace() {
        let start = Instant::now();
        let expired = || Mark {
            active: 0,
            released: start,
        };
        let mut registry = Registry::default();
        let first_sweep = start + GRACE * 2;

        registry.marks.insert("a".into(), expired());
        registry.sweep_expired(first_sweep);
        assert!(registry.marks.is_empty());

        registry.marks.insert("b".into(), expired());
        registry.sweep_expired(first_sweep + GRACE / 2);
        assert!(registry.marks.contains_key("b"), "swept again too soon");

        registry.sweep_expired(first_sweep + GRACE);
        assert!(registry.marks.is_empty());
    }
}
