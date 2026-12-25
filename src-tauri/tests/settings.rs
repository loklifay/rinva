//! Parsing of `settings.json` as the application sees it.

use rinva_lib::commands::file_ops::ExistingDestination;
use rinva_lib::commands::settings::{
    load_settings_at, parse_settings, read_imported_settings, write_settings_at,
};
use rinva_lib::models::{AppSettings, LocalModelType, SortBy, Theme};

/// An unknown enum value arrives when the app is rolled back a version; without
/// `#[serde(other)]` the whole file would move to `.bak`.
#[test]
fn unknown_enum_variant_does_not_reset_the_file() {
    let json = r#"{
        "appearance": { "theme": "neon", "settingsScale": 125 },
        "behavior": { "sortBy": "megapixels" }
    }"#;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing must not fail");

    assert!(matches!(settings.appearance.theme, Theme::System));
    assert!(matches!(settings.behavior.sort_by, SortBy::Name));
    assert_eq!(
        settings.appearance.settings_scale, 125,
        "neighboring fields must survive an unknown variant"
    );
}

#[test]
fn settings_from_an_older_file_keep_user_values() {
    // A slice of a real 0.8.x settings.json: some sections, including toolbar, are missing.
    let json = r#"{
        "version": "0.8.3",
        "appearance": {
            "theme": "dark",
            "language": "ru",
            "thumbnailSize": 220,
            "maxZoomPercent": 800
        },
        "behavior": { "loopGallery": false, "ctrlWheelToggle": false },
        "recentFolders": ["D:\\Photos\\2024", "D:\\Photos\\2023"],
        "shortcuts": { "next": "D", "prev": "A" }
    }"#;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing an old file");
    let fresh = AppSettings::default();

    assert!(matches!(settings.appearance.theme, Theme::Dark));
    assert_eq!(settings.appearance.language, "ru");
    assert_eq!(settings.appearance.thumbnail_size, 220);
    assert_eq!(settings.appearance.max_zoom_percent, 800);
    assert!(!settings.behavior.loop_gallery);
    assert!(!settings.behavior.ctrl_wheel_toggle);
    assert_eq!(settings.recent_folders.len(), 2);

    assert_eq!(
        settings.shortcuts.get("next").map(String::as_str),
        Some("D"),
        "an overridden hotkey must be preserved"
    );

    assert_eq!(
        settings.appearance.settings_scale, fresh.appearance.settings_scale,
        "a missing field takes the default value"
    );
    assert!(
        !settings.toolbar.center.is_empty(),
        "a section absent from the old file arrives with the default layout"
    );
}

/// Autosave, import and reset write the same file; a shared temp file would interleave their
/// content and parsing would send the file to `.bak`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_saves_publish_one_whole_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("settings.json");
    let languages = ["ru", "en", "de", "fr", "es", "it", "pt", "pl"];

    for _ in 0..8 {
        let writers = languages.map(|language| {
            let path = path.clone();
            let mut settings = AppSettings::default();
            settings.appearance.language = language.to_string();
            // Inflates the write so the window between create and rename is noticeable.
            settings.recent_folders = (0..2000).map(|i| format!("D:/photos/{i}")).collect();
            tokio::spawn(async move { write_settings_at(path, settings).await })
        });

        for writer in writers {
            writer.await.expect("write task").expect("writing settings");
        }

        let written = load_settings_at(&path);
        assert!(
            languages.contains(&written.appearance.language.as_str()),
            "a mix of writes was published: language {:?}",
            written.appearance.language
        );
        assert_eq!(
            written.recent_folders.len(),
            2000,
            "the file was not published whole"
        );
        assert!(
            !path.with_extension("json.bak").exists(),
            "parsing failed and the file went to .bak"
        );
    }

    let leftovers: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read dir")
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.contains(".rinva_tmp"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "temporary files were left: {leftovers:?}"
    );
}

/// The next autosave would overwrite the only copy of the settings.
#[test]
fn corrupt_file_is_preserved_next_to_the_defaults() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("settings.json");
    std::fs::write(&path, b"{ this is not json").expect("write corrupt");

    let loaded = load_settings_at(&path);

    assert_eq!(loaded.version, AppSettings::default().version);
    assert_eq!(
        std::fs::read(&path).expect("read settings"),
        b"{ this is not json",
        "a reader must not move the file: a writer may have replaced it after the read"
    );
    assert_eq!(
        std::fs::read(path.with_extension("json.bak")).expect("read backup"),
        b"{ this is not json"
    );
}

/// An older build drops the fields it does not know on its first save.
#[test]
fn profile_of_a_newer_revision_is_copied_before_an_older_build_uses_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("settings.json");
    let content = br#"{ "version": "99", "futureSection": { "enabled": true } }"#;
    std::fs::write(&path, content).expect("write settings");

    let loaded = load_settings_at(&path);

    assert_eq!(loaded.version, "99");
    assert_eq!(
        std::fs::read(path.with_extension("json.r99.bak")).expect("read copy"),
        content
    );
    assert_eq!(std::fs::read(&path).expect("read settings"), content);
}

#[test]
fn import_refuses_json_that_is_not_a_profile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("import.json");

    for foreign in [
        r#"{ "photos": [] }"#,
        "{}",
        r#"{ "name": "app", "version": "1.0.0" }"#,
        r#"{ "appearance": [], "behavior": [] }"#,
        "[]",
    ] {
        std::fs::write(&path, foreign).expect("write foreign json");
        assert!(read_imported_settings(&path).is_err(), "{foreign}");
    }

    let old = r#"{
        "version": "0.8.3",
        "appearance": { "language": "ru" },
        "behavior": { "loopGallery": false }
    }"#;
    std::fs::write(&path, old).expect("write old profile");
    let imported = read_imported_settings(&path).expect("import an old profile");

    assert_eq!(imported.version, "0.8.3");
    assert_eq!(imported.appearance.language, "ru");
    assert!(!imported.behavior.loop_gallery);
}

#[tokio::test]
async fn importing_a_newer_profile_keeps_its_earlier_copy_whole() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("settings.json");
    let content = br#"{
        "version": "99",
        "appearance": { "language": "ru" },
        "behavior": {},
        "futureSection": { "enabled": true }
    }"#;
    std::fs::write(&path, content).expect("write settings");
    load_settings_at(&path);
    let backup = path.with_extension("json.r99.bak");

    let imported = read_imported_settings(&backup).expect("import the copy");
    write_settings_at(path.clone(), imported)
        .await
        .expect("writing settings");
    let reloaded = load_settings_at(&path);

    assert_eq!(reloaded.appearance.language, "ru");
    assert_eq!(std::fs::read(&backup).expect("read copy"), content);
}

#[cfg(windows)]
#[tokio::test]
async fn profile_locked_at_startup_is_copied_before_the_defaults_replace_it() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("settings.json");
    let content = br#"{ "version": "3", "appearance": { "language": "de" } }"#;
    std::fs::write(&path, content).expect("write settings");
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&path)
        .expect("lock settings");

    let loaded = load_settings_at(&path);
    assert_eq!(
        loaded.appearance.language,
        AppSettings::default().appearance.language
    );
    write_settings_at(path.clone(), loaded.clone())
        .await
        .expect_err("a file that cannot be read must not be replaced");

    drop(lock);
    write_settings_at(path.clone(), loaded)
        .await
        .expect("writing settings");
    assert_eq!(
        std::fs::read(path.with_extension("json.bak")).expect("read backup"),
        content
    );
}

#[tokio::test]
async fn profile_that_cannot_be_copied_is_not_replaced() {
    for (content, backup) in [
        (&b"{ this is not json"[..], "json.bak"),
        (&br#"{ "version": "99" }"#[..], "json.r99.bak"),
    ] {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        std::fs::write(&path, content).expect("write settings");
        // A directory takes the name of the copy.
        std::fs::create_dir(path.with_extension(backup)).expect("occupy the backup name");

        let loaded = load_settings_at(&path);
        write_settings_at(path.clone(), loaded)
            .await
            .expect_err("the only copy of the profile must not be replaced");

        assert_eq!(std::fs::read(&path).expect("read settings"), content);
    }
}

#[test]
fn profile_of_the_current_revision_is_not_copied() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("settings.json");
    let revision = rinva_lib::models::SETTINGS_REVISION;
    std::fs::write(&path, format!(r#"{{ "version": "{revision}" }}"#)).expect("write settings");

    load_settings_at(&path);

    let files: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read dir")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name())
        .collect();
    assert_eq!(files, ["settings.json"]);
}

/// Optional fields from JS are absent, not `null`.
#[test]
fn absent_optional_fields_deserialize_as_none() {
    let json = r#"{
        "window": {
            "startFullscreen": false,
            "autoHidePanelInFullscreen": true,
            "rememberSize": true,
            "residentMode": false
        }
    }"#;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing without Option fields");

    assert!(settings.window.last_width.is_none());
    assert!(settings.window.last_x.is_none());
}

/// Settings reach the frontend already parsed here; without the alias the value would vanish
/// before the frontend could migrate it.
#[test]
fn renamed_start_maximized_reads_the_old_key() {
    let json = r#"{ "window": { "startFullscreen": true } }"#;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing an old key");

    assert!(settings.window.start_maximized);
}

/// The struct has no field for the old background, so deserialization alone would drop it.
#[test]
fn single_background_of_revision_1_reaches_both_window_modes() {
    let json = br##"{
        "version": "1",
        "appearance": { "transparentBackground": { "type": "color", "color": "#123456" } }
    }"##;

    let settings = parse_settings(json).expect("parsing a revision 1 file");
    let written = serde_json::to_value(&settings).expect("writing settings");

    assert_eq!(
        written["appearance"]["windowedBackground"],
        serde_json::json!({ "type": "color", "color": "#123456" })
    );
    assert_eq!(
        written["appearance"]["fullscreenBackground"],
        serde_json::json!({ "type": "color", "color": "#123456" })
    );
}

#[test]
fn split_background_is_not_overwritten_by_the_old_one() {
    let json = br##"{
        "appearance": {
            "transparentBackground": { "type": "color", "color": "#123456" },
            "windowedBackground": { "type": "color", "color": "#abcdef" }
        }
    }"##;

    let settings = parse_settings(json).expect("parsing a partly migrated file");

    assert_eq!(settings.appearance.windowed_background.color, "#abcdef");
    assert_eq!(settings.appearance.fullscreen_background.color, "#123456");
}

/// Without the alias `#[serde(other)]` would silently switch the choice to RMBG 1.4.
#[test]
fn removed_rmbg_2_choice_moves_to_birefnet() {
    let json = r#"{ "backgroundRemoval": { "localModel": "rmbg-2.0" } }"#;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing an old model");

    assert!(matches!(
        settings.background_removal.local_model,
        LocalModelType::BiRefNet
    ));
    assert_eq!(
        serde_json::to_value(&settings.background_removal.local_model).expect("writing"),
        "birefnet"
    );
}

#[test]
fn unknown_saved_model_reads_as_the_default_one() {
    let json = r#"{ "backgroundRemoval": { "localModel": "my-net", "device": "gpu" } }"#;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing an unknown model");

    assert!(matches!(
        settings.background_removal.local_model,
        LocalModelType::Rmbg14
    ));
    assert_eq!(
        serde_json::to_value(&settings.background_removal.device).expect("writing"),
        "gpu"
    );
}

/// A command asked for a model it does not know must fail, not run RMBG 1.4 in its place.
#[test]
fn unknown_requested_model_is_refused() {
    assert!(serde_json::from_str::<LocalModelType>(r#""my-net""#).is_err());
    assert!(matches!(
        serde_json::from_str::<LocalModelType>(r#""u2net""#),
        Ok(LocalModelType::U2Net)
    ));
}

#[test]
fn default_shortcuts_separate_maximize_from_fullscreen() {
    let shortcuts = AppSettings::default().shortcuts;

    assert_eq!(shortcuts.get("maximize").map(String::as_str), Some("F11"));
    assert_eq!(shortcuts.get("fullscreen").map(String::as_str), Some("F12"));
}

/// Only the frontend knows the layer style sections; the backend must pass them through, or a
/// rollback would silently truncate styles in the library.
#[test]
fn library_style_keeps_sections_unknown_to_the_backend() {
    let json = r##"{
        "designer": {
            "libraryStyles": [{
                "id": "a",
                "name": "Shadow",
                "style": { "shadow": { "blur": 4 }, "bevel": { "depth": 3 } }
            }]
        }
    }"##;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing the style library");
    let written = serde_json::to_value(&settings).expect("writing settings");

    assert_eq!(
        written["designer"]["libraryStyles"][0]["style"]["bevel"]["depth"], 3,
        "a section the backend does not know is preserved as is"
    );
}

#[test]
fn action_steps_keep_fields_unknown_to_the_backend() {
    let json = r##"{
        "designer": {
            "actionSets": [{
                "id": "set",
                "name": "Set",
                "actions": [{
                    "id": "action",
                    "name": "Shrink",
                    "steps": [{ "version": 2, "id": "s", "command": { "kind": "warp", "mesh": [1, 2] } }]
                }]
            }]
        }
    }"##;

    let settings: AppSettings = serde_json::from_str(json).expect("parsing action sets");
    let written = serde_json::to_value(&settings).expect("writing settings");

    assert_eq!(
        written["designer"]["actionSets"][0]["actions"][0]["steps"][0]["command"]["mesh"][1],
        2
    );
}

#[test]
fn actions_file_round_trips_through_an_atomic_write() {
    use rinva_lib::commands::action_sets::{load_actions_file_at, save_actions_file_at};

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("Ретушь.rinva-actions");
    let contents = serde_json::json!({
        "format": "rinva-actions",
        "version": 1,
        "set": { "id": "a", "name": "Ретушь", "actions": [] }
    });

    let refuse = ExistingDestination::Refuse;
    save_actions_file_at(&path.to_string_lossy(), refuse, &contents).expect("save");

    assert_eq!(load_actions_file_at(&path).expect("load"), contents);
    let leftovers: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read dir")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name())
        .filter(|name| name != "Ретушь.rinva-actions")
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

#[test]
fn oversized_actions_file_is_refused_before_reading() {
    use rinva_lib::commands::action_sets::{MAX_ACTIONS_FILE_BYTES, load_actions_file_at};
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("huge.rinva-actions");
    std::fs::File::create(&path)
        .expect("create")
        .set_len(MAX_ACTIONS_FILE_BYTES + 1)
        .expect("grow");

    let error = load_actions_file_at(&path).expect_err("file too large");

    assert_eq!(error.code(), ErrorCode::FileTooLarge);
}

#[test]
fn actions_set_too_large_to_load_is_not_written() {
    use rinva_lib::commands::action_sets::{MAX_ACTIONS_FILE_BYTES, save_actions_file_at};
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("huge.rinva-actions");
    let padding = "x".repeat(usize::try_from(MAX_ACTIONS_FILE_BYTES).expect("fits usize"));
    let contents = serde_json::json!({ "format": "rinva-actions", "padding": padding });

    let refuse = ExistingDestination::Refuse;
    let error =
        save_actions_file_at(&path.to_string_lossy(), refuse, &contents).expect_err("too large");

    assert_eq!(error.code(), ErrorCode::FileTooLarge);
    assert!(!path.exists());
}

#[test]
fn settings_too_large_to_import_are_not_exported() {
    use rinva_lib::commands::settings::{MAX_SETTINGS_BYTES, export_settings_at};
    use rinva_lib::error::ErrorCode;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("rinva-settings.json");
    let mut settings = AppSettings::default();
    let folder = "D:/photos/".repeat(1024);
    let count = usize::try_from(MAX_SETTINGS_BYTES).expect("fits usize") / folder.len() + 1;
    settings.recent_folders = vec![folder; count];

    let error =
        export_settings_at(&path, ExistingDestination::Refuse, &settings).expect_err("too large");

    assert_eq!(error.code(), ErrorCode::FileTooLarge);
    assert!(!path.exists());
}

#[test]
fn an_export_replaces_only_the_file_the_dialog_asked_about() {
    use rinva_lib::commands::action_sets::save_actions_file_at;
    use rinva_lib::commands::settings::export_settings_at;
    use rinva_lib::error::ErrorCode;
    use rinva_lib::file_edit::FileRevision;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("rinva-settings.json");
    let settings = AppSettings::default();
    let contents = serde_json::json!({ "format": "rinva-actions" });
    std::fs::write(&path, b"asked about").expect("write");
    let asked = ExistingDestination::Replace(FileRevision::of(&path).expect("revision"));
    std::fs::write(&path, b"saved outside since").expect("replace");

    for existing in [asked, ExistingDestination::Refuse] {
        for result in [
            export_settings_at(&path, existing, &settings),
            save_actions_file_at(&path.to_string_lossy(), existing, &contents),
        ] {
            let error = result.expect_err("another file must stay");
            assert_eq!(error.code(), ErrorCode::FileExists);
        }
    }
    assert_eq!(
        std::fs::read(&path).expect("re-read"),
        b"saved outside since"
    );

    let current = ExistingDestination::Replace(FileRevision::of(&path).expect("revision"));
    export_settings_at(&path, current, &settings).expect("replace the file asked about");
    assert_ne!(
        std::fs::read(&path).expect("re-read"),
        b"saved outside since"
    );
}
