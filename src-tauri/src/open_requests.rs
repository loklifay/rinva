//! Files requested to open from outside: Explorer association, command line, second instance.
//!
//! Explorer opens a multi-file selection as one process per file, and all but the first forward
//! their path to the first through [`crate::single_instance`]. Paths are therefore collected over a short
//! window and opened as one list. Explorer passes all paths in one call only to a COM handler, and
//! the verb's `MultiSelectModel` has no effect for an unregistered portable copy; the collection
//! window works in every launch model.

use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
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
    files: FileList,
    /// Incremented on every addition; only the most recently scheduled timer fires.
    generation: u64,
    /// The latest request the frontend has not taken: the first file of a burst or its finished list.
    pending: Option<Vec<String>>,
}

impl Burst {
    /// Returns whether the files start a burst, so the first one is offered at once.
    fn forward(&mut self, files: Vec<String>, canonical: &CanonicalPaths) -> bool {
        let starts_burst = self.files.paths.is_empty();
        if starts_burst && let Some(first) = files.first() {
            self.pending = Some(vec![first.clone()]);
        }
        self.join(files, canonical);
        starts_burst
    }

    fn join(&mut self, files: Vec<String>, canonical: &CanonicalPaths) {
        for file in files {
            self.files.insert(file, canonical);
        }
        self.generation += 1;
    }

    /// Closes the burst if no file joined since `generation` and returns whether several files are
    /// ready as a list.
    fn finish(&mut self, generation: u64) -> bool {
        if self.generation != generation {
            return false;
        }
        let files = std::mem::take(&mut self.files).paths;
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

/// Canonical paths by spelling. A spelling the file system could not resolve is absent.
type CanonicalPaths = HashMap<String, PathBuf>;

fn key_of(path: &str) -> String {
    crate::utils::path_compare_key(Path::new(path))
}

#[derive(Default)]
struct FileList {
    paths: Vec<String>,
    /// Spellings by comparison key. Spellings that differ only in case may name two files of a
    /// case-sensitive folder, which only their [`CanonicalPaths`] tell apart.
    spellings: HashMap<String, Vec<String>>,
}

impl FileList {
    fn insert(&mut self, file: String, canonical: &CanonicalPaths) {
        let known = self.spellings.entry(key_of(&file)).or_default();
        let repeated = known.iter().any(|spelling| {
            *spelling == file
                || canonical
                    .get(spelling)
                    .is_some_and(|path| canonical.get(&file) == Some(path))
        });
        if !repeated {
            known.push(file.clone());
            self.paths.push(file);
        }
    }

    /// The spellings that share a key with another one, among the listed files and `incoming`.
    fn ambiguous(&self, incoming: &[String]) -> HashSet<String> {
        let mut spellings: HashMap<String, HashSet<&str>> = HashMap::new();
        for file in incoming {
            let key = key_of(file);
            let known = self.spellings.get(&key).into_iter().flatten();
            spellings
                .entry(key)
                .or_insert_with(|| known.map(String::as_str).collect())
                .insert(file);
        }
        spellings
            .into_values()
            .filter(|same_key| same_key.len() > 1)
            .flatten()
            .map(str::to_owned)
            .collect()
    }
}

#[derive(Default)]
pub struct OpenRequests(Mutex<Burst>);

impl OpenRequests {
    /// What [`FileList::insert`] needs for `incoming`. The file system is read without the lock,
    /// which the window thread takes in [`take_open_files`].
    fn canonical_spellings(&self, incoming: &[String]) -> CanonicalPaths {
        let ambiguous = self.0.lock().files.ambiguous(incoming);
        ambiguous
            .into_iter()
            .filter_map(|path| {
                let canonical = std::fs::canonicalize(&path).ok()?;
                Some((path, canonical))
            })
            .collect()
    }
}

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
/// here it only starts the burst that forwarded files join. Runs before [`receive`].
pub fn seed(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let requests = app.state::<OpenRequests>();
    let canonical = requests.canonical_spellings(&files);
    let generation = {
        let mut burst = requests.0.lock();
        burst.join(files, &canonical);
        burst.generation
    };
    schedule_flush(app, generation);
}

/// Files forwarded by a second instance. The first file of a burst opens at once without waiting
/// for the window; if more files follow, the burst then opens as a list.
fn forward(app: &AppHandle, files: Vec<String>) {
    let requests = app.state::<OpenRequests>();
    let canonical = requests.canonical_spellings(&files);
    let (starts_burst, generation) = {
        let mut burst = requests.0.lock();
        (burst.forward(files, &canonical), burst.generation)
    };
    if starts_burst {
        on_main_thread(app, crate::handle_file_open);
    }
    schedule_flush(app, generation);
}

/// Files are checked on the receiving thread. Without files a launch only raises the window.
pub fn receive(app: AppHandle, requests: mpsc::Receiver<crate::single_instance::Request>) {
    let spawned = std::thread::Builder::new()
        .name("open-requests".into())
        .spawn(move || {
            for request in requests {
                let files = image_arguments(&request.args, Path::new(&request.cwd));
                if files.is_empty() {
                    if request.args.len() > 1 {
                        tracing::warn!("no argument of a forwarded launch is an available image");
                    }
                    on_main_thread(&app, crate::resident::show_window);
                } else {
                    forward(&app, files);
                }
            }
        });
    if let Err(error) = spawned {
        tracing::warn!("failed to start receiving forwarded files: {error}");
    }
}

fn on_main_thread(app: &AppHandle, action: fn(&AppHandle)) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || action(&handle)) {
        tracing::warn!("failed to handle a forwarded launch: {error}");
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
        let known = image.to_string_lossy().to_string();
        let other = other.to_string_lossy().to_string();
        let respelled = known.to_uppercase().replace('\\', "/");
        let requests = OpenRequests::default();

        join(&requests, &[&known, &respelled, &known]);
        join(&requests, &[&respelled, &other]);

        assert_eq!(requests.0.lock().files.paths, [known, other]);
    }

    #[test]
    fn a_large_selection_keeps_its_order_without_repeats() {
        let files: Vec<String> = (0..10_000)
            .map(|index| format!("C:/p/{index}.png"))
            .collect();
        let requests = OpenRequests::default();

        for half in files.chunks(5_000) {
            let half: Vec<&str> = half.iter().map(String::as_str).collect();
            join(&requests, &half);
            join(&requests, &half);
        }

        assert_eq!(requests.0.lock().files.paths, files);
    }

    fn join(requests: &OpenRequests, files: &[&str]) {
        let files: Vec<String> = files.iter().map(|file| file.to_string()).collect();
        let canonical = requests.canonical_spellings(&files);
        requests.0.lock().join(files, &canonical);
    }

    fn forward(burst: &mut Burst, files: &[&str]) -> bool {
        let files = files.iter().map(|file| file.to_string()).collect();
        burst.forward(files, &CanonicalPaths::new())
    }

    #[test]
    fn a_single_forwarded_file_waits_until_the_frontend_takes_it() {
        let mut burst = Burst::default();

        assert!(forward(&mut burst, &["C:/p/a.png"]));
        assert!(!burst.finish(burst.generation));

        assert_eq!(burst.take(), Some(vec!["C:/p/a.png".to_string()]));
        assert_eq!(burst.take(), None);
    }

    #[test]
    fn a_list_replaces_the_first_file_it_contains() {
        let mut burst = Burst::default();

        assert!(forward(&mut burst, &["C:/p/a.png"]));
        assert!(!forward(&mut burst, &["C:/p/b.png"]));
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
        forward(&mut burst, &["C:/p/a.png"]);
        forward(&mut burst, &["C:/p/b.png"]);
        assert!(burst.finish(burst.generation));

        assert!(forward(&mut burst, &["C:/p/c.png"]));
        assert!(!burst.finish(burst.generation));

        assert_eq!(burst.take(), Some(vec!["C:/p/c.png".to_string()]));
        assert_eq!(burst.take(), None);
    }

    #[test]
    fn a_later_list_replaces_a_list_the_frontend_has_not_taken() {
        let mut burst = Burst::default();
        forward(&mut burst, &["C:/p/a.png", "C:/p/b.png"]);
        assert!(burst.finish(burst.generation));

        forward(&mut burst, &["C:/p/c.png"]);
        forward(&mut burst, &["C:/p/d.png"]);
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
        let respelled = missing.to_uppercase();
        let requests = OpenRequests::default();

        join(&requests, &[&missing, &respelled]);

        assert_eq!(requests.0.lock().files.paths, [missing, respelled]);
    }
}
