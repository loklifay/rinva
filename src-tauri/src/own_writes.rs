//! Writes made by the application itself.
//!
//! A path is marked before the write and stays own for a short time after it, while the file is
//! still that version, so the watcher ignores the echo. Shared write points such as
//! [`crate::atomic_write::TempFile`], rename and trash set the marks, not each command.

use crate::file_edit::FileRevision;
use crate::utils::path_compare_key;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

/// How long a path stays own after a write ends, leaving slack for a busy watcher thread. Inside
/// this window an event counts as foreign only if the file differs from what the write left.
const GRACE: Duration = Duration::from_secs(2);

/// What the last finished write left at a path.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Left {
    /// The file could not be read, so only the time window tells echoes apart.
    Unread,
    Missing,
    Revision(FileRevision),
}

impl Left {
    fn of(path: &Path) -> Self {
        match FileRevision::of_existing(path) {
            Ok(Some(revision)) => Self::Revision(revision),
            Ok(None) => Self::Missing,
            Err(_) => Self::Unread,
        }
    }
}

#[derive(Clone, Copy)]
struct Mark {
    /// Number of writes to this path in progress.
    active: usize,
    released: Instant,
    left: Left,
}

impl Mark {
    fn is_live(&self, now: Instant) -> bool {
        self.active > 0 || now.saturating_duration_since(self.released) <= GRACE
    }

    /// `current` reads the file only for a finished write inside [`GRACE`].
    fn is_echo(&self, now: Instant, current: impl FnOnce() -> Left) -> bool {
        if self.active > 0 {
            return true;
        }
        self.is_live(now) && (self.left == Left::Unread || current() == self.left)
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
        let left: Vec<Left> = self
            .keys
            .iter()
            .map(|key| Left::of(Path::new(key)))
            .collect();
        let now = Instant::now();
        let mut registry = REGISTRY.lock();
        for (key, left) in self.keys.iter().zip(left) {
            if let Some(mark) = registry.marks.get_mut(key) {
                mark.active = mark.active.saturating_sub(1);
                mark.released = now;
                mark.left = left;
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
                left: Left::Unread,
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
    let mark = REGISTRY.lock().marks.get(&path_compare_key(path)).copied();
    mark.is_some_and(|mark| mark.is_echo(now, || Left::of(path)))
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
            left: Left::Unread,
        };
        let later = mark.released + GRACE + Duration::from_millis(1);
        assert!(!mark.is_live(later));
        assert!(Mark { active: 1, ..mark }.is_live(later));
    }

    #[test]
    fn a_foreign_edit_right_after_an_own_write_is_not_an_echo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("own_writes_foreign.jpg");
        std::fs::write(&path, b"own").expect("write own version");

        let own = begin([&path]);
        drop(own);
        assert!(is_own(&path), "the version the write left is an echo");

        std::fs::write(&path, b"foreign version").expect("write foreign version");
        assert!(!is_own(&path), "another version inside the grace window");

        let running = begin([&path]);
        assert!(is_own(&path), "any version while the write runs");
        drop(running);
    }

    #[test]
    fn expired_marks_are_swept_at_most_once_per_grace() {
        let start = Instant::now();
        let expired = || Mark {
            active: 0,
            released: start,
            left: Left::Unread,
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
