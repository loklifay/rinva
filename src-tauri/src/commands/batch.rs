//! Batch work over a list of paths. Edits apply the same step to every path and report per-file
//! failures as a list. Reads return one answer per path, at the same position.

use crate::commands::cancel::BatchCancelState;
use crate::error::{CommandError, CommandResult, ErrorContext};
use rayon::prelude::*;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};

/// Reads every path on the background pool, cancellable by `request_id`. The registration guard
/// must outlive the blocking task, or the task can no longer be cancelled.
pub(crate) async fn read_ordered<T, F>(
    cancel: &BatchCancelState,
    request_id: u64,
    paths: Vec<String>,
    read: F,
) -> CommandResult<Vec<T>>
where
    T: Default + Send + 'static,
    F: Fn(&str) -> T + Sync + Send + 'static,
{
    let guard = cancel.begin(request_id);
    let cancelled = guard.token();
    tokio::task::spawn_blocking(move || read_ordered_blocking(&paths, &cancelled, read))
        .await
        .context("Task failed")
}

/// Results match `paths` by index; a cancelled or archive path yields `T::default()`.
/// The batch shares one [`crate::xmp::StemIndex`]: one listing per directory for `<stem>.xmp`.
pub fn read_ordered_blocking<T: Default + Send>(
    paths: &[String],
    cancelled: &AtomicBool,
    read: impl Fn(&str) -> T + Sync,
) -> Vec<T> {
    let index = std::sync::Arc::new(crate::xmp::StemIndex::default());
    paths
        .par_iter()
        .map(|path| {
            if cancelled.load(Ordering::Relaxed) || crate::archive::is_archive_entry(path) {
                T::default()
            } else {
                crate::xmp::with_stem_index(&index, || read(path))
            }
        })
        .collect()
}

/// A file the batch edit skipped, and why.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFailure {
    pub path: String,
    pub error: CommandError,
}

/// What a batch edit did with its paths. Paths in neither list were not attempted: the batch was
/// cancelled before reaching them.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchEditOutcome {
    pub written: Vec<String>,
    pub failures: Vec<FileFailure>,
    pub cancelled: bool,
}

/// Runs [`for_each_file`] on a background task, cancellable by `request_id`.
pub(crate) async fn edit_each<F>(
    cancel: &BatchCancelState,
    request_id: u64,
    paths: Vec<String>,
    work: F,
) -> CommandResult<BatchEditOutcome>
where
    F: FnMut(&str) -> CommandResult<()> + Send + 'static,
{
    let guard = cancel.begin(request_id);
    let cancelled = guard.token();
    tokio::task::spawn_blocking(move || for_each_file(&paths, &cancelled, work))
        .await
        .context("Task failed")
}

/// Applies `work` to each path in turn. A failure on one file, including an archive entry, does
/// not stop the rest. Cancellation is checked between files, and each file write is atomic.
pub(crate) fn for_each_file(
    paths: &[String],
    cancelled: &AtomicBool,
    mut work: impl FnMut(&str) -> CommandResult<()>,
) -> BatchEditOutcome {
    let mut outcome = BatchEditOutcome::default();
    for path in paths {
        if cancelled.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            break;
        }
        match crate::read_only::deny_write(path).and_then(|()| work(path)) {
            Ok(()) => outcome.written.push(path.clone()),
            Err(error) => {
                tracing::warn!("batch edit skipped {path}: {error}");
                outcome.failures.push(FileFailure {
                    path: path.clone(),
                    error,
                });
            }
        }
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn a_failing_file_does_not_stop_the_rest() {
        let paths = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let mut touched = Vec::new();

        let outcome = for_each_file(&paths, &AtomicBool::new(false), |path| {
            touched.push(path.to_string());
            if path == "b" {
                return Err(CommandError::new(ErrorCode::FileAccessDenied, "locked"));
            }
            Ok(())
        });

        assert_eq!(touched, ["a", "b", "c"]);
        assert_eq!(outcome.written, ["a", "c"]);
        assert_eq!(outcome.failures.len(), 1);
        assert_eq!(outcome.failures[0].path, "b");
        assert_eq!(
            outcome.failures[0].error.code(),
            ErrorCode::FileAccessDenied
        );
        assert!(!outcome.cancelled);
    }

    #[test]
    fn a_cancelled_batch_touches_nothing_more_and_reports_what_it_wrote() {
        let paths = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let cancelled = AtomicBool::new(false);
        let mut touched = Vec::new();

        let outcome = for_each_file(&paths, &cancelled, |path| {
            touched.push(path.to_string());
            if path == "b" {
                cancelled.store(true, Ordering::Relaxed);
                return Err(CommandError::new(ErrorCode::FileAccessDenied, "locked"));
            }
            Ok(())
        });

        assert_eq!(touched, ["a", "b"]);
        assert_eq!(outcome.written, ["a"]);
        assert_eq!(outcome.failures.len(), 1);
        assert_eq!(outcome.failures[0].path, "b");
        assert!(outcome.cancelled);
    }
}
