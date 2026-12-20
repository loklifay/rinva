//! File log and panic hook.
//!
//! A release build uses the `windows` subsystem and has no console, so the file in LocalAppData is
//! the only diagnostics channel. With `panic = "abort"` the process dies immediately, so the writer
//! is synchronous: a background queue could lose the last line.

use crate::error::{CommandError, CommandResult, ErrorContext};
use parking_lot::{Mutex, MutexGuard};
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use tracing_subscriber::fmt::writer::{EitherWriter, MakeWriter, OptionalWriter};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

/// Rotation is daily, so this is also the history depth: a week of launches.
const MAX_LOG_FILES: usize = 7;

/// Log file name prefix; pruning touches only such files.
const LOG_FILE_PREFIX: &str = "rinva";

const SECONDS_PER_DAY: u64 = 24 * 60 * 60;

/// The `rinva` prefix also covers the library (`rinva_lib::…`). `fontdb=error` silences warnings
/// about unparseable font files, which every Windows triggers with `C:\WINDOWS\Fonts\mstmc.ttf`.
const DEFAULT_FILTER: &str = "rinva=info,warn,tao::platform_impl=error,fontdb=error";

/// Log directory, next to the thumbnail cache (`thumbs.redb`).
pub fn logs_dir() -> Option<PathBuf> {
    Some(crate::app_dirs::data_local_dir()?.join("logs"))
}

/// Daily file name: `rinva-<build version>-<YYYY.MM.DD>.log`. The version shows which build wrote
/// a submitted log and separates lines from before and after a mid-day update.
fn log_file_name(day: i64) -> String {
    let (year, month, date) = civil_from_days(day);
    format!(
        "{LOG_FILE_PREFIX}-{}-{year:04}.{month:02}.{date:02}.log",
        env!("CARGO_PKG_VERSION")
    )
}

fn days_since_epoch() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(since) => (since.as_secs() / SECONDS_PER_DAY) as i64,
        // A clock before 1970 gives a wrong date in the name but loses no records.
        Err(_) => 0,
    }
}

/// UTC calendar date from days since the epoch, matching the log timestamps. Howard Hinnant's
/// "chrono-Compatible Low-Level Date Algorithms"; the year starts in March, so leap days come last.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    // 719,468 days from 0000-03-01 to 1970-01-01.
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    // March-to-February month lengths repeat in a five-month pattern of 153 days.
    let month_index = (5 * day_of_year + 2) / 153;
    let date = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = if month <= 2 { year + 1 } else { year };
    (year, month as u32, date as u32)
}

/// Open file of one day; `day` tells when it must be replaced.
struct OpenDay {
    day: i64,
    file: File,
}

/// Opens the log file on the first record, not with the subscriber: a normal session writes
/// nothing, and an empty file per launch would push real logs out via [`MAX_LOG_FILES`] pruning.
struct LazyLogFile {
    directory: PathBuf,
    open: Mutex<Option<OpenDay>>,
}

impl LazyLogFile {
    fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            open: Mutex::new(None),
        }
    }

    fn open_day(&self, day: i64) -> Option<File> {
        std::fs::create_dir_all(&self.directory).ok()?;
        let name = log_file_name(day);
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.directory.join(&name))
            .ok()?;
        prune_old_logs(&self.directory, &name);
        Some(file)
    }
}

impl<'a> MakeWriter<'a> for LazyLogFile {
    type Writer = OptionalWriter<DayWriter<'a>>;

    /// The layer asks for a writer only for events that passed the filter (`fmt::Layer::on_event`).
    fn make_writer(&'a self) -> Self::Writer {
        let mut open = self.open.lock();
        let today = days_since_epoch();
        if open.as_ref().is_none_or(|current| current.day != today) {
            let Some(file) = self.open_day(today) else {
                return EitherWriter::none();
            };
            *open = Some(OpenDay { day: today, file });
        }
        EitherWriter::some(DayWriter(open))
    }
}

/// Writer for one event; holds the lock throughout so lines from other threads do not interleave.
struct DayWriter<'a>(MutexGuard<'a, Option<OpenDay>>);

impl Write for DayWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self.0.as_mut() {
            Some(open) => open.file.write(buf),
            None => Ok(buf.len()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self.0.as_mut() {
            Some(open) => open.file.flush(),
            None => Ok(()),
        }
    }
}

/// Whether the name follows the scheme of [`log_file_name`]. Any other file is not ours to delete.
fn is_log_file_name(name: &str) -> bool {
    let numbers = |text: &str, widths: Option<[usize; 3]>| {
        let parts: Vec<&str> = text.split('.').collect();
        parts.len() == 3
            && parts.iter().enumerate().all(|(index, part)| {
                !part.is_empty()
                    && part.bytes().all(|byte| byte.is_ascii_digit())
                    && widths.is_none_or(|widths| part.len() == widths[index])
            })
    };
    name.strip_prefix(LOG_FILE_PREFIX)
        .and_then(|name| name.strip_prefix('-'))
        .and_then(|name| name.strip_suffix(".log"))
        .and_then(|name| name.rsplit_once('-'))
        .is_some_and(|(version, date)| {
            let release = version.split(['-', '+']).next().unwrap_or_default();
            numbers(release, None) && numbers(date, Some([4, 2, 2]))
        })
}

/// Keeps `active` and the newest other log files, [`MAX_LOG_FILES`] in total, ordered by
/// modification time because the name starts with the build version.
fn prune_old_logs(directory: &Path, active: &str) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };

    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            is_log_file_name(&name) && name != active
        })
        .filter_map(|entry| {
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .collect();

    files.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
    for (_, path) in files.into_iter().skip(MAX_LOG_FILES - 1) {
        let _ = std::fs::remove_file(path);
    }
}

/// Installs the subscriber and the panic hook. Call once at the start of `run()`.
pub fn init() {
    let filter = parse_filter(std::env::var("RUST_LOG").ok().as_deref());

    let file_layer = logs_dir().map(|dir| {
        tracing_subscriber::fmt::layer()
            .with_writer(LazyLogFile::new(dir))
            .with_ansi(false)
    });

    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .with(file_layer)
        .init();

    install_panic_hook();
}

/// Target filter with `EnvFilter` syntax and `RUST_LOG`, without the `regex-automata` dependency
/// of the `env-filter` feature. An invalid `RUST_LOG` falls back to the default.
fn parse_filter(env: Option<&str>) -> tracing_subscriber::filter::Targets {
    use std::str::FromStr;

    env.and_then(|value| tracing_subscriber::filter::Targets::from_str(value).ok())
        .or_else(|| tracing_subscriber::filter::Targets::from_str(DEFAULT_FILTER).ok())
        .unwrap_or_else(|| {
            tracing_subscriber::filter::Targets::new()
                .with_default(tracing_subscriber::filter::LevelFilter::WARN)
        })
}

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // In release the backtrace is bare addresses (`strip = true`); `{info}` gives the location.
        tracing::error!(
            target: "rinva::panic",
            thread = std::thread::current().name().unwrap_or("<unnamed>"),
            "{info}\n{}",
            std::backtrace::Backtrace::force_capture()
        );
        previous(info);
    }));
}

/// Level of a record from the frontend.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FrontendLevel {
    Warn,
    Error,
}

/// Maximum frontend message length in characters.
const MAX_FRONTEND_MESSAGE: usize = 4096;

/// Writes a frontend failure to the shared log, for failures not worth showing to the user; the
/// WebView console is not visible.
#[tauri::command]
pub async fn log_frontend(level: FrontendLevel, message: String) {
    let message: String = message.chars().take(MAX_FRONTEND_MESSAGE).collect();
    match level {
        FrontendLevel::Warn => tracing::warn!(target: "rinva::ui", "{message}"),
        FrontendLevel::Error => tracing::error!(target: "rinva::ui", "{message}"),
    }
}

/// Log directory path for the "Open logs folder" settings item.
#[tauri::command]
pub async fn get_logs_dir() -> CommandResult<String> {
    let dir = logs_dir().ok_or("Failed to resolve the log directory")?;
    crate::blocking::spawn(move || {
        std::fs::create_dir_all(&dir).context("Failed to create the log directory")?;
        Ok::<String, CommandError>(dir.to_string_lossy().to_string())
    })
    .await
    .context("Task error")?
}

#[cfg(test)]
mod tests {
    use super::*;

    use tracing::Level;

    fn allows(filter: &tracing_subscriber::filter::Targets, target: &str, level: Level) -> bool {
        filter.would_enable(target, &level)
    }

    #[test]
    fn default_filter_keeps_rinva_at_info_and_the_rest_at_warn() {
        let filter = parse_filter(None);

        assert!(allows(&filter, "rinva_lib::commands::image", Level::INFO));
        assert!(!allows(&filter, "rinva_lib::commands::image", Level::DEBUG));
        assert!(allows(&filter, "wry::webview", Level::WARN));
        assert!(!allows(&filter, "wry::webview", Level::INFO));
        assert!(!allows(&filter, "tao::platform_impl::window", Level::WARN));
        assert!(allows(&filter, "tao::platform_impl::window", Level::ERROR));
        assert!(!allows(&filter, "fontdb", Level::WARN));
    }

    #[test]
    fn rust_log_overrides_the_default() {
        let filter = parse_filter(Some("rinva=debug"));

        assert!(allows(&filter, "rinva_lib::commands::image", Level::DEBUG));
        assert!(!allows(&filter, "wry::webview", Level::ERROR));
    }

    #[test]
    fn broken_rust_log_falls_back_to_the_default() {
        let filter = parse_filter(Some("rinva=notalevel"));

        assert!(allows(&filter, "rinva_lib::commands::image", Level::INFO));
        assert!(allows(&filter, "wry::webview", Level::WARN));
    }

    #[test]
    fn logs_dir_is_absolute_and_inside_app_data() {
        let dir = logs_dir().expect("ProjectDirs must resolve on a supported platform");
        assert_eq!(dir.file_name().and_then(|n| n.to_str()), Some("logs"));
        // Launched via a file association, the working directory is the opened image's folder.
        assert!(
            dir.is_absolute(),
            "the path must be absolute: {}",
            dir.display()
        );
        assert!(
            dir.components()
                .any(|c| c.as_os_str().eq_ignore_ascii_case("rinva")),
            "the log must live in the application data directory, got {}",
            dir.display()
        );
    }

    #[test]
    fn log_file_appears_only_with_the_first_record() {
        use std::io::Write;

        let root = tempfile::tempdir().expect("create tempdir");
        let dir = root.path().join("logs");
        let writer = LazyLogFile::new(dir.clone());

        assert!(
            !dir.exists(),
            "the log directory is created before the first write: {}",
            dir.display()
        );

        let mut file = writer.make_writer();
        file.write_all(b"panic marker\n").expect("write");
        file.flush().expect("flush");

        let written: Vec<_> = std::fs::read_dir(&dir)
            .expect("read logs dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(
            written.len(),
            1,
            "expected a single daily file: {written:?}"
        );
        assert_eq!(
            written[0],
            log_file_name(days_since_epoch()),
            "unexpected file name"
        );
        assert!(
            written[0].contains(env!("CARGO_PKG_VERSION")),
            "the build version must be visible in the name: {}",
            written[0]
        );
    }

    #[test]
    fn days_since_the_epoch_turn_into_a_calendar_date() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
        assert_eq!(civil_from_days(59), (1970, 3, 1));
        // 2000-02-29: a century year divisible by 400 is a leap year.
        assert_eq!(civil_from_days(11016), (2000, 2, 29));
        // 1900-03-01: a century year not divisible by 400 is not.
        assert_eq!(civil_from_days(-25508), (1900, 3, 1));
        assert_eq!(civil_from_days(20692), (2026, 8, 27));
    }

    #[test]
    fn pruning_keeps_the_newest_files_across_versions() {
        use std::time::{Duration, SystemTime};

        let root = tempfile::tempdir().expect("create tempdir");
        let dir = root.path();

        let names: Vec<String> = (0..MAX_LOG_FILES + 3)
            .map(|index| format!("rinva-0.0.{index}-2026.08.{:02}.log", index + 1))
            .collect();
        for (index, name) in names.iter().enumerate() {
            let path = dir.join(name);
            std::fs::write(&path, b"line").expect("write log");
            let stamp = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000 + index as u64 * 60);
            std::fs::set_times(&path, std::fs::FileTimes::new().set_modified(stamp))
                .expect("set mtime");
        }
        let strangers = [
            "readme.txt",
            "rinva-diagnostics-copy.log",
            "rinva-0.0.1-2026.08.01-copy.log",
        ];
        for name in strangers {
            let path = dir.join(name);
            std::fs::write(&path, b"not a log").expect("write stranger");
            std::fs::File::options()
                .write(true)
                .open(&path)
                .and_then(|file| file.set_modified(SystemTime::UNIX_EPOCH))
                .expect("set mtime");
        }

        // The clock may be behind the files on disk, so the active file is not always the newest.
        prune_old_logs(dir, &names[0]);

        let mut left: Vec<String> = std::fs::read_dir(dir)
            .expect("read dir")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();

        let mut expected: Vec<String> = names[names.len() - (MAX_LOG_FILES - 1)..].to_vec();
        expected.push(names[0].clone());
        expected.extend(strangers.map(str::to_string));
        expected.sort();

        assert_eq!(left, expected);
    }
}
