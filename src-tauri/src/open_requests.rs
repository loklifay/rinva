//! Files requested to open from outside: Explorer association, command line, second instance.
//!
//! Explorer opens a multi-file selection as one process per file, and all but the first forward
//! their path to the first through [`crate::single_instance`]. Paths are therefore collected over a short
//! window and opened as one list. Explorer passes all paths in one call only to a COM handler, and
//! the verb's `MultiSelectModel` has no effect for an unregistered portable copy; the collection
//! window works in every launch model.

use parking_lot::Mutex;
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Processes of one selection arrive tens of milliseconds apart; the window also covers the cold
/// start of a second instance.
const BURST_WINDOW: Duration = Duration::from_millis(400);

/// Event that tells the frontend a request is waiting in [`take_open_files`].
pub const OPEN_FILES_EVENT: &str = "open-files";

/// Requests stay here until the frontend takes them, since an event emitted before the WebView
/// listens is lost.
#[derive(Default)]
struct Burst {
    files: Vec<String>,
    /// Incremented on every addition; only the most recently scheduled timer fires.
    generation: u64,
    /// The latest request the frontend has not taken: the first file of a burst or its finished list.
    pending: Option<Vec<String>>,
}

impl Burst {
    /// Returns whether the files start a burst, so the first one is offered at once.
    fn forward(&mut self, files: Vec<String>) -> bool {
        let starts_burst = self.files.is_empty();
        if starts_burst && let Some(first) = files.first() {
            self.pending = Some(vec![first.clone()]);
        }
        for file in files {
            if !contains(&self.files, &file) {
                self.files.push(file);
            }
        }
        self.generation += 1;
        starts_burst
    }

    /// Closes the burst if no file joined since `generation` and returns whether several files are
    /// ready as a list.
    fn finish(&mut self, generation: u64) -> bool {
        if self.generation != generation {
            return false;
        }
        let files = std::mem::take(&mut self.files);
        let several = files.len() > 1;
        if several {
            self.pending = Some(files);
        }
        several
    }

    fn take(&mut self) -> Option<Vec<String>> {
        self.pending.take()
    }
}

#[derive(Default)]
pub struct OpenRequests(Mutex<Burst>);

/// Image files among the arguments, as absolute paths. Relative ones are resolved against
/// `cwd`, which a second instance forwards.
pub fn image_arguments(args: &[String], cwd: &Path) -> Vec<String> {
    args.iter()
        .skip(1)
        .map(|arg| {
            let joined = cwd.join(arg);
            std::path::absolute(&joined).unwrap_or(joined)
        })
        .filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(crate::utils::is_supported_extension)
        })
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

/// Files the process itself was launched with. The boot payload already opens the first one, so
/// here it only starts the burst that forwarded files join.
pub fn seed(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let generation = {
        let state = app.state::<OpenRequests>();
        let mut burst = state.0.lock();
        let mut seeded = files;
        seeded.retain(|file| !contains(&burst.files, file));
        seeded.append(&mut burst.files);
        burst.files = seeded;
        burst.generation += 1;
        burst.generation
    };
    schedule_flush(app, generation);
}

/// Files forwarded by a second instance. The first file of a burst opens at once without waiting
/// for the window; if more files follow, the burst then opens as a list.
pub fn forward(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let (starts_burst, generation) = {
        let state = app.state::<OpenRequests>();
        let mut burst = state.0.lock();
        (burst.forward(files), burst.generation)
    };
    if starts_burst {
        crate::handle_file_open(app);
    }
    schedule_flush(app, generation);
}

/// Forwards the launches of later processes for the life of the application.
pub fn receive(app: AppHandle, requests: mpsc::Receiver<crate::single_instance::Request>) {
    let spawned = std::thread::Builder::new()
        .name("open-requests".into())
        .spawn(move || {
            for request in requests {
                let files = image_arguments(&request.args, Path::new(&request.cwd));
                let handle = app.clone();
                if let Err(error) = app.run_on_main_thread(move || forward(&handle, files)) {
                    tracing::warn!("failed to open forwarded files: {error}");
                }
            }
        });
    if let Err(error) = spawned {
        tracing::warn!("failed to start receiving forwarded files: {error}");
    }
}

fn contains(files: &[String], file: &str) -> bool {
    files.iter().any(|known| same_file(known, file))
}

/// Spellings that differ only in case may name two files of a case-sensitive folder, which only
/// the file system can tell: canonical paths carry the on-disk spelling.
fn same_file(known: &str, file: &str) -> bool {
    if known == file {
        return true;
    }
    let (known, file) = (Path::new(known), Path::new(file));
    if crate::utils::path_compare_key(known) != crate::utils::path_compare_key(file) {
        return false;
    }
    match (std::fs::canonicalize(known), std::fs::canonicalize(file)) {
        (Ok(known), Ok(file)) => known == file,
        _ => false,
    }
}

fn schedule_flush(app: &AppHandle, generation: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(BURST_WINDOW).await;
        let several = app.state::<OpenRequests>().0.lock().finish(generation);
        if several && let Err(error) = app.emit(OPEN_FILES_EVENT, ()) {
            tracing::warn!("failed to report a batch of files: {error}");
        }
    });
}

/// The waiting request: several files, or the first file of a burst. The frontend takes it
/// itself, since on a cold start it is ready before [`OPEN_FILES_EVENT`] has a listener.
#[tauri::command]
pub fn take_open_files(state: tauri::State<'_, OpenRequests>) -> Option<Vec<String>> {
    state.0.lock().take()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Argument zero is the executable itself.
    #[test]
    fn only_existing_images_are_taken_from_the_arguments() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let image = dir.path().join("a.png");
        let text = dir.path().join("notes.txt");
        std::fs::write(&image, b"png").expect("write image");
        std::fs::write(&text, b"text").expect("write text");
        let as_string = |path: &Path| path.to_string_lossy().to_string();

        let args = vec![
            as_string(&image),
            as_string(&image),
            "--flag".to_string(),
            as_string(&text),
            as_string(&dir.path().join("missing.jpg")),
        ];

        assert_eq!(image_arguments(&args, dir.path()), vec![as_string(&image)]);
    }

    #[test]
    fn a_relative_argument_is_resolved_against_the_sender_directory() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let sender = dir.path().join("sender");
        std::fs::create_dir(&sender).expect("create sender dir");
        let image = sender.join("a.png");
        std::fs::write(&image, b"png").expect("write image");

        let args = vec!["rinva.exe".to_string(), "a.png".to_string()];

        assert_eq!(
            image_arguments(&args, &sender),
            vec![image.to_string_lossy().to_string()]
        );
        assert!(image_arguments(&args, dir.path()).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn another_spelling_of_a_known_file_does_not_join_the_burst_twice() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let image = dir.path().join("a.png");
        let other = dir.path().join("b.png");
        std::fs::write(&image, b"png").expect("write image");
        std::fs::write(&other, b"png").expect("write other");
        let known = vec![image.to_string_lossy().to_string()];

        assert!(contains(&known, &known[0]));
        assert!(contains(
            &known,
            &known[0].to_uppercase().replace('\\', "/")
        ));
        assert!(!contains(&known, &other.to_string_lossy()));
    }

    #[test]
    fn a_single_forwarded_file_waits_until_the_frontend_takes_it() {
        let mut burst = Burst::default();

        assert!(burst.forward(vec!["C:/p/a.png".to_string()]));
        assert!(!burst.finish(burst.generation));

        assert_eq!(burst.take(), Some(vec!["C:/p/a.png".to_string()]));
        assert_eq!(burst.take(), None);
    }

    #[test]
    fn a_list_replaces_the_first_file_it_contains() {
        let mut burst = Burst::default();

        assert!(burst.forward(vec!["C:/p/a.png".to_string()]));
        assert!(!burst.forward(vec!["C:/p/b.png".to_string()]));
        assert!(burst.finish(burst.generation));

        assert_eq!(
            burst.take(),
            Some(vec!["C:/p/a.png".to_string(), "C:/p/b.png".to_string()])
        );
        assert_eq!(burst.take(), None);
    }

    #[test]
    fn a_later_burst_replaces_a_list_the_frontend_has_not_taken() {
        let mut burst = Burst::default();
        burst.forward(vec!["C:/p/a.png".to_string()]);
        burst.forward(vec!["C:/p/b.png".to_string()]);
        assert!(burst.finish(burst.generation));

        assert!(burst.forward(vec!["C:/p/c.png".to_string()]));
        assert!(!burst.finish(burst.generation));

        assert_eq!(burst.take(), Some(vec!["C:/p/c.png".to_string()]));
        assert_eq!(burst.take(), None);
    }

    #[test]
    fn a_later_list_replaces_a_list_the_frontend_has_not_taken() {
        let mut burst = Burst::default();
        burst.forward(vec!["C:/p/a.png".to_string(), "C:/p/b.png".to_string()]);
        assert!(burst.finish(burst.generation));

        burst.forward(vec!["C:/p/c.png".to_string()]);
        burst.forward(vec!["C:/p/d.png".to_string()]);
        assert!(burst.finish(burst.generation));

        assert_eq!(
            burst.take(),
            Some(vec!["C:/p/c.png".to_string(), "C:/p/d.png".to_string()])
        );
        assert_eq!(burst.take(), None);
    }

    #[test]
    fn a_case_folded_spelling_without_a_file_is_not_merged() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let missing = dir.path().join("a.png").to_string_lossy().to_string();

        assert!(!contains(
            std::slice::from_ref(&missing),
            &missing.to_uppercase()
        ));
    }
}
