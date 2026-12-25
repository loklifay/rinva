use crate::app_dirs;
use crate::commands::file_ops::{ExistingDestination, write_chosen_file};
use crate::models::AppSettings;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::error::{CommandError, CommandResult, ErrorCode, ErrorContext};

fn get_settings_path() -> CommandResult<PathBuf> {
    let config_dir = app_dirs::config_dir().ok_or("Could not determine config directory")?;

    if !config_dir.exists() {
        fs::create_dir_all(&config_dir).context("Failed to create config directory")?;
    }

    Ok(config_dir.join("settings.json"))
}

pub fn load_settings_sync() -> AppSettings {
    match get_settings_path() {
        Ok(path) => load_settings_at(&path),
        Err(_) => AppSettings::default(),
    }
}

/// Takes the path as a parameter so tests do not touch the real profile. Never modifies `path`:
/// reading takes no lock, so a writer may have already replaced the file that was read.
pub fn load_settings_at(path: &std::path::Path) -> AppSettings {
    let content = match fs::read(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return AppSettings::default(),
        Err(e) => {
            tracing::error!("Failed to read settings, using defaults: {}", e);
            UNREAD_PROFILES.lock().insert(path.to_path_buf());
            return AppSettings::default();
        }
    };

    let parsed = parse_settings(&content);
    if let Some(backup) = backup_path(path, &parsed)
        && let Err(e) = preserve_copy(&backup, &content)
    {
        tracing::error!("Failed to preserve settings at {}: {}", backup.display(), e);
    }
    parsed.unwrap_or_else(|e| {
        tracing::error!("Settings file is corrupt, using defaults: {}", e);
        AppSettings::default()
    })
}

/// Profiles replaced by defaults in this session because the file could not be read.
static UNREAD_PROFILES: std::sync::LazyLock<
    parking_lot::Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::LazyLock::new(Default::default);

/// Where the bytes of a profile go if this build cannot write all of it back: a corrupt one or
/// one of a newer build.
fn backup_path(path: &Path, parsed: &serde_json::Result<AppSettings>) -> Option<PathBuf> {
    match parsed {
        Ok(settings) => newer_revision(settings)
            .map(|revision| path.with_extension(format!("json.r{revision}.bak"))),
        Err(_) => Some(corrupt_backup_path(path)),
    }
}

fn corrupt_backup_path(path: &Path) -> PathBuf {
    path.with_extension("json.bak")
}

/// Copies a profile whose settings this session does not hold. An error means it must not be
/// replaced.
fn preserve_before_replacing(path: &Path) -> CommandResult<()> {
    let content = match fs::read(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(CommandError::from(e).context("Failed to read the current settings")),
    };
    let unread = UNREAD_PROFILES.lock().contains(path);
    let backup = backup_path(path, &parse_settings(&content))
        .or_else(|| unread.then(|| corrupt_backup_path(path)));
    if let Some(backup) = backup {
        preserve_copy(&backup, &content)?;
    }
    UNREAD_PROFILES.lock().remove(path);
    Ok(())
}

/// The revision of a profile written by a newer build. Versions that are not a number predate
/// revisions.
fn newer_revision(settings: &AppSettings) -> Option<u32> {
    settings
        .version
        .parse::<u32>()
        .ok()
        .filter(|revision| *revision > crate::models::SETTINGS_REVISION)
}

/// Moves fields of old revisions that deserialization would drop, then parses the result.
pub fn parse_settings(content: &[u8]) -> serde_json::Result<AppSettings> {
    settings_from_json(serde_json::from_slice(content)?)
}

fn settings_from_json(mut raw: serde_json::Value) -> serde_json::Result<AppSettings> {
    split_legacy_background(&mut raw);
    serde_json::from_value(raw)
}

/// Missing sections read as defaults, so any JSON object would import as a reset without this.
fn is_whole_profile(raw: &serde_json::Value) -> bool {
    ["appearance", "behavior"]
        .iter()
        .all(|section| raw.get(section).is_some_and(serde_json::Value::is_object))
}

/// Revision 1 had a single `appearance.transparentBackground` for both window modes.
fn split_legacy_background(raw: &mut serde_json::Value) {
    let Some(appearance) = raw
        .get_mut("appearance")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return;
    };
    let Some(legacy) = appearance.remove("transparentBackground") else {
        return;
    };
    for key in ["windowedBackground", "fullscreenBackground"] {
        appearance.entry(key).or_insert_with(|| legacy.clone());
    }
}

/// Copies the bytes that were read, not the file on disk, so the copy matches what was parsed.
fn preserve_copy(backup: &Path, content: &[u8]) -> CommandResult<()> {
    if fs::read(backup).is_ok_and(|existing| existing == content) {
        return Ok(());
    }
    crate::atomic_write::write_file_atomic(
        backup,
        crate::atomic_write::Durability::Synced,
        |writer| {
            writer
                .write_all(content)
                .map_err(|e| CommandError::from(e).context("Failed to write settings backup"))
        },
    )
}

#[tauri::command]
pub async fn load_settings() -> CommandResult<AppSettings> {
    crate::blocking::spawn(load_settings_sync)
        .await
        .context("Task failed")
}

#[tauri::command]
pub async fn save_settings(settings: AppSettings) -> CommandResult<()> {
    let _guard = SETTINGS_RMW_LOCK.lock().await;
    write_settings(settings).await
}

/// Writes without taking [`SETTINGS_RMW_LOCK`]; the caller already holds it, and the lock is
/// not reentrant.
async fn write_settings(settings: AppSettings) -> CommandResult<()> {
    crate::blocking::spawn(move || write_settings_file(&get_settings_path()?, &settings)).await?
}

pub async fn write_settings_at(
    path: std::path::PathBuf,
    settings: AppSettings,
) -> CommandResult<()> {
    crate::blocking::spawn(move || write_settings_file(&path, &settings)).await?
}

fn write_settings_file(path: &std::path::Path, settings: &AppSettings) -> CommandResult<()> {
    let content = serde_json::to_string_pretty(settings).context("Failed to serialize settings")?;
    preserve_before_replacing(path)?;
    write_settings_content(path, &content)
}

fn write_settings_content(path: &std::path::Path, content: &str) -> CommandResult<()> {
    crate::atomic_write::write_file_atomic(
        path,
        crate::atomic_write::Durability::Synced,
        |writer| {
            writer
                .write_all(content.as_bytes())
                .map_err(|e| CommandError::from(e).context("Failed to write settings"))
        },
    )
}

#[tauri::command]
#[must_use]
pub fn get_copy_webp_groups() -> Vec<crate::models::settings::CopyWebpGroup> {
    crate::models::settings::COPY_WEBP_GROUPS.to_vec()
}

#[tauri::command]
pub async fn reset_settings() -> CommandResult<AppSettings> {
    let settings = AppSettings::default();
    save_settings(settings.clone()).await?;
    Ok(settings)
}

/// Serializes settings file writes.
static SETTINGS_RMW_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Settings JSON is a few KiB. The cap rejects unrelated huge files on import.
pub const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;

/// Takes the frontend's settings: the file on disk may still lack its pending autosave.
#[tauri::command]
pub async fn export_settings(
    dest_path: String,
    existing: ExistingDestination,
    settings: AppSettings,
) -> CommandResult<()> {
    crate::blocking::spawn(move || {
        let dest = crate::utils::resolve_output_path(&dest_path)?;
        export_settings_at(&dest, existing, &settings)
    })
    .await?
}

/// Refuses settings that [`import_settings`] would reject for their size.
pub fn export_settings_at(
    dest: &std::path::Path,
    existing: ExistingDestination,
    settings: &AppSettings,
) -> CommandResult<()> {
    let content = serde_json::to_string_pretty(settings).context("Failed to serialize settings")?;
    let size = content.len() as u64;
    if size > MAX_SETTINGS_BYTES {
        return Err(settings_too_large(size));
    }
    write_chosen_file(dest, existing, |writer| {
        writer
            .write_all(content.as_bytes())
            .context("Failed to write settings")
    })?;
    Ok(())
}

fn settings_too_large(size: u64) -> CommandError {
    CommandError::new(
        ErrorCode::FileTooLarge,
        format!("Settings file is {size} bytes (max {MAX_SETTINGS_BYTES})"),
    )
    .with("sizeBytes", size.to_string())
    .with("maxBytes", MAX_SETTINGS_BYTES.to_string())
}

#[tauri::command]
pub async fn import_settings(source_path: String) -> CommandResult<AppSettings> {
    let settings = crate::blocking::spawn(move || {
        read_imported_settings(&crate::utils::resolve_output_path(&source_path)?)
    })
    .await??;

    save_settings(settings.clone()).await?;
    Ok(settings)
}

/// Reads through one handle, so a file that grows after the size check is still refused.
pub fn read_imported_settings(source: &Path) -> CommandResult<AppSettings> {
    let file = fs::File::open(source).context("Failed to read settings file")?;
    let size = file
        .metadata()
        .context("Failed to read settings file")?
        .len();
    if size > MAX_SETTINGS_BYTES {
        return Err(settings_too_large(size));
    }
    let mut content = Vec::new();
    file.take(MAX_SETTINGS_BYTES + 1)
        .read_to_end(&mut content)
        .context("Failed to read settings file")?;
    let read = content.len() as u64;
    if read > MAX_SETTINGS_BYTES {
        return Err(settings_too_large(read));
    }
    let raw: serde_json::Value =
        serde_json::from_slice(&content).context("Failed to parse settings")?;
    if !is_whole_profile(&raw) {
        return Err(CommandError::new(
            ErrorCode::Internal,
            "The file is not a settings profile",
        ));
    }
    let mut settings = settings_from_json(raw).context("Failed to parse settings")?;
    if newer_revision(&settings).is_some() {
        // A cut-down profile saved as the newer one would replace its full copy on the next load.
        settings.version = crate::models::SETTINGS_REVISION.to_string();
    }
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use crate::models::{AppSettings, ToolbarItemConfig};

    #[test]
    fn app_settings_default_version() {
        let settings = AppSettings::default();
        assert_eq!(
            settings.version,
            crate::models::SETTINGS_REVISION.to_string()
        );
    }

    /// A file without `version` must read as older than the current revision, or the frontend
    /// migrations skip it.
    #[test]
    fn settings_without_version_read_as_an_older_revision() {
        let settings: AppSettings = serde_json::from_str("{}").expect("parsing an empty object");
        assert_eq!(settings.version, "1");
        assert!(
            settings.version.parse::<u32>().expect("a number") < crate::models::SETTINGS_REVISION
        );
    }

    #[test]
    fn app_settings_default_shortcuts_exist() {
        let settings = AppSettings::default();
        assert!(
            settings.shortcuts.contains_key("next"),
            "shortcuts should contain 'next'"
        );
        assert!(
            settings.shortcuts.contains_key("prev"),
            "shortcuts should contain 'prev'"
        );
        assert!(
            settings.shortcuts.contains_key("fullscreen"),
            "shortcuts should contain 'fullscreen'"
        );
    }

    #[test]
    fn app_settings_serde_roundtrip() {
        let settings = AppSettings::default();
        let json = serde_json::to_string(&settings).expect("serialize AppSettings");
        let deserialized: AppSettings =
            serde_json::from_str(&json).expect("deserialize AppSettings");
        assert_eq!(deserialized.version, settings.version);
        assert_eq!(deserialized.shortcuts.len(), settings.shortcuts.len());
        assert_eq!(
            deserialized.recent_folders.len(),
            settings.recent_folders.len()
        );
    }

    #[test]
    fn app_settings_deserialize_empty_json() {
        let deserialized: AppSettings =
            serde_json::from_str("{}").expect("deserialize empty JSON as AppSettings");
        assert_eq!(deserialized.version, "1");
        assert!(deserialized.shortcuts.contains_key("next"));
        assert!(deserialized.recent_folders.is_empty());
    }

    #[test]
    fn app_settings_recent_folders_empty_by_default() {
        let settings = AppSettings::default();
        assert!(settings.recent_folders.is_empty());
    }

    #[test]
    fn app_settings_default_toolbar_layout() {
        let settings = AppSettings::default();
        assert!(
            settings.toolbar.left.iter().any(|i| i.id == "settings"),
            "left zone should contain the settings button"
        );
        assert!(
            settings.toolbar.right.iter().any(|i| i.id == "zoomSlider"),
            "right zone should contain the zoom slider"
        );
        assert_eq!(settings.toolbar.icon_size, 18);
    }

    #[test]
    fn app_settings_without_toolbar_gets_default_layout() {
        let deserialized: AppSettings =
            serde_json::from_str("{}").expect("deserialize empty JSON as AppSettings");
        assert!(
            !deserialized.toolbar.center.is_empty(),
            "settings.json predating the toolbar section must migrate to defaults"
        );
    }

    #[test]
    fn app_settings_toolbar_survives_roundtrip() {
        let mut settings = AppSettings::default();
        settings.toolbar.left = vec![
            ToolbarItemConfig {
                id: "gallery".to_string(),
                visible: false,
                priority: Some(97),
            },
            ToolbarItemConfig {
                id: "separator:9".to_string(),
                visible: true,
                priority: None,
            },
        ];
        settings.toolbar.hide_disabled = true;

        let json = serde_json::to_string(&settings).expect("serialize AppSettings");
        let back: AppSettings = serde_json::from_str(&json).expect("deserialize AppSettings");

        assert_eq!(back.toolbar.left.len(), 2);
        assert_eq!(back.toolbar.left[0].id, "gallery");
        assert!(!back.toolbar.left[0].visible);
        assert_eq!(back.toolbar.left[0].priority, Some(97));
        assert_eq!(back.toolbar.left[1].id, "separator:9");
        assert_eq!(back.toolbar.left[1].priority, None);
        assert!(!json.contains(r#""priority":null"#));
        assert!(back.toolbar.hide_disabled);
    }
}
