// Only modules needed by the integration tests in `tests/` are public.
pub mod app_dirs;
pub mod archive;
pub mod atomic_write;
pub mod clipboard;
pub mod commands;
mod content_epochs;
pub mod content_move;
pub mod date_taken;
pub mod error;
pub mod file_edit;
pub mod frames;
pub mod icc;
pub mod inpaint;
pub mod iptc;
pub mod key_turns;
pub mod lineart;
pub mod marks;
pub mod metadata;
pub mod models;
pub mod raw_preview;
pub mod read_only;
pub mod seam_carve;
pub mod single_instance;
pub mod straighten;
pub mod timelapse;
pub mod trace;
pub mod utils;
pub mod xmp;

mod app_icon;
mod blocking;
mod bmff;
mod bmff_metadata;
mod explorer_sort;
mod frame_geometry;
mod frame_rewrite;
mod grid_cut;
mod heif_images;
mod interface_zoom;
mod jpeg_segments;
mod keep_awake;
mod logging;
mod onnx_bridge;
mod open_requests;
mod own_writes;
mod pixel_source;
mod png_chunks;
mod resident;
mod resolution;
mod startup;
mod svg_thumbnail;
mod system_theme;
mod tiff_write;
mod wallpaper;
mod window_native;

#[cfg(windows)]
mod filetime;
#[cfg(windows)]
mod recycle_bin;
#[cfg(windows)]
mod windows_thumbnail;
#[cfg(windows)]
mod windows_wic;

use commands::*;
use tauri::{Emitter, Manager};

/// Brings the window forward for a forwarded file and signals the frontend to take it
/// ([`open_requests::take_open_files`]).
fn handle_file_open(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        startup::move_hidden_window_to_cursor_monitor(&window);
        // `notify_first_frame` shows the window; showing it earlier flashes white.
        if app.state::<startup::MainWindowShown>().shown() {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        let _ = window.emit(open_requests::OPEN_FILES_EVENT, ());
    }
}

/// Window geometry plugin, save only; [`startup::create_main_window`] restores it. In the portable
/// layout the file name is absolute, so [`std::path::Path::join`] discards `app_config_dir()`.
fn window_state_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let builder = tauri_plugin_window_state::Builder::default().skip_initial_state("main");
    match app_dirs::window_state_file() {
        Some(path) => builder.with_filename(path.to_string_lossy().into_owned()),
        None => builder,
    }
    .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logging::init();
    // Held until exit so the profile stays owned.
    let mut instance = match app_dirs::data_local_dir() {
        Some(root) => match single_instance::claim(&root, &single_instance::Request::current()) {
            single_instance::Launch::Primary(instance) => instance,
            single_instance::Launch::Forwarded => return,
        },
        None => single_instance::Instance::unguarded(),
    };
    let forwarded = instance.take_requests();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(window_state_plugin())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_menu_event(resident::on_menu_event)
        .on_tray_icon_event(resident::on_tray_icon_event)
        .invoke_handler(tauri::generate_handler![
            load_image,
            load_image_frame,
            get_marks,
            get_marks_batch,
            set_marks,
            get_metadata,
            get_metadata_batch,
            set_metadata,
            update_metadata,
            preview_date_taken,
            update_date_taken,
            load_images_batch,
            transform_image,
            get_pixel_color,
            release_pixel_sampling,
            get_color_profile,
            crop_image,
            list_images,
            list_images_streaming,
            list_archive_images,
            get_archive_extensions,
            get_directory_from_file,
            entries_for_paths,
            probe_listing_paths,
            get_supported_extensions,
            get_type_names,
            get_writable_extensions,
            check_directory_accessible,
            generate_thumbnail,
            stream_thumbnails,
            warm_thumbnails,
            cancel_batches,
            probe_image_dimensions,
            is_thumb_cache_available,
            clear_thumb_cache,
            volume_has_seek_penalty,
            move_file,
            copy_file,
            duplicate_file,
            suggest_free_name,
            destination_revision,
            rename_file,
            is_directory,
            get_file_dates,
            set_file_dates,
            copy_file_to_clipboard,
            copy_image_to_clipboard,
            copy_png_to_clipboard,
            cut_files_to_clipboard,
            read_clipboard_image,
            open_clipboard_image,
            clipboard_has_image,
            clipboard_sequence,
            save_image_as,
            resize_image,
            open_in_explorer,
            convert_image,
            get_frame_info,
            get_convert_source,
            get_frame_preview,
            trace_to_svg,
            get_svg_info,
            open_url,
            open_with_default,
            open_with_chooser,
            get_exif,
            get_basic_exif,
            get_capture_dates_batch,
            set_exif,
            load_settings,
            save_settings,
            reset_settings,
            get_copy_webp_groups,
            start_watching,
            stop_watching,
            watch_linked_files,
            delete_with_restore_info,
            get_deleted_items,
            restore_from_trash,
            restore_last_deleted,
            clear_deleted_history,
            scan_duplicates,
            delete_duplicates,
            is_local_processing_available,
            remove_background,
            preview_remove_background,
            download_model,
            list_available_models,
            list_downloaded_models,
            delete_model,
            get_models_dir,
            fill_region,
            colorize_lineart,
            content_aware_fill,
            remove_object,
            content_aware_move,
            content_aware_scale_layer,
            select_object,
            save_designer_image,
            measure_designer_image,
            release_designer_measure,
            begin_timelapse,
            add_timelapse_frame,
            finish_timelapse,
            abort_timelapse,
            save_designer_project,
            load_designer_project,
            save_actions_file,
            load_actions_file,
            save_designer_recovery,
            load_designer_recovery,
            designer_recovery_saved_at,
            clear_designer_recovery,
            set_aside_designer_recovery,
            physical_memory_bytes,
            save_designer_library,
            load_designer_library,
            get_printers,
            print_images,
            preview_print_page,
            encrypt_secret,
            export_settings,
            import_settings,
            batch_rename,
            startup::notify_first_frame,
            open_requests::take_open_files,
            resident::set_resident_mode,
            resident::resident_tray_active,
            resident::acknowledge_quit,
            resident::show_main_window,
            resident::quit_app,
            app_icon::set_app_icon,
            keep_awake::keep_awake_start,
            keep_awake::keep_awake_stop,
            wallpaper::set_wallpaper,
            wallpaper::restore_wallpaper,
            svg_thumbnail::set_svg_explorer_thumbnails,
            explorer_sort::get_explorer_sort,
            explorer_sort::get_natural_name_order,
            window_native::set_window_see_through,
            interface_zoom::set_interface_zoom,
            window_native::set_window_fullscreen,
            window_native::toggle_window_fullscreen,
            window_native::toggle_window_maximize,
            logging::get_logs_dir,
            app_dirs::get_storage_info,
            logging::log_frontend,
            check_for_update,
            install_update,
        ])
        .manage(commands::cancel::BatchCancelState::default())
        .manage(commands::timelapse::TimelapseState::default())
        .manage(commands::designer::MeasureSourceState::default())
        .manage(commands::background::ModelDownloadState::default())
        .manage(commands::trash_restore::DeletedItemsState::default())
        .manage(commands::watcher::WatcherState::default())
        .manage(commands::watcher::LinkedFilesWatcherState::default())
        .manage(commands::image::PreheatState::default())
        .manage(commands::update::PendingUpdate::default())
        .manage(startup::MainWindowShown::default())
        .manage(open_requests::OpenRequests::default())
        .manage(resident::TrayState::default())
        .manage(resident::QuitRequests::default())
        .manage(app_icon::AppIconState::default())
        .manage(keep_awake::KeepAwakeState::default())
        .manage(wallpaper::WallpaperState::default())
        .setup(move |app| {
            // Debug and past the single-instance check, so a normal launch creates no log file.
            tracing::debug!("application storage: {}", app_dirs::describe());
            let boot_files = open_requests::image_arguments(
                &std::env::args().collect::<Vec<_>>(),
                &std::env::current_dir().unwrap_or_default(),
            );
            let boot_file = boot_files.first().cloned();

            let settings = commands::settings::load_settings_sync();

            // The registry holds an absolute DLL path, so re-register after updates.
            #[cfg(windows)]
            {
                let enabled = settings.window.svg_explorer_thumbnails;
                std::thread::spawn(move || svg_thumbnail::reconcile(enabled));
            }

            startup::create_main_window(app, boot_file.as_deref(), &settings)?;
            open_requests::seed(app.handle(), boot_files);
            if let Some(forwarded) = forwarded {
                open_requests::receive(app.handle().clone(), forwarded);
            }
            app_icon::init(app.handle(), settings.appearance.app_icon);
            clipboard::watch(app.handle().clone());

            // Timer-driven, since in resident mode there may be no requests for weeks.
            tauri::async_runtime::spawn(async {
                tokio::time::sleep(commands::thumbnail::GC_STARTUP_DELAY).await;
                loop {
                    let _ = crate::blocking::spawn(|| {
                        commands::thumbnail::gc_thumb_cache();
                        commands::image::sweep_idle_caches();
                        archive::gc();
                    })
                    .await;
                    tokio::time::sleep(commands::thumbnail::GC_INTERVAL).await;
                }
            });

            // Decode runs in parallel with WebView2 startup; `load_image` picks up the result.
            if let Some(path) = boot_file {
                let task_path = path.clone();
                let handle = tauri::async_runtime::spawn(async move {
                    match crate::blocking::spawn(move || {
                        commands::image::load_image_sync(&task_path)
                    })
                    .await
                    {
                        Ok(result) => result,
                        Err(e) => Err(format!("Task join error: {}", e).into()),
                    }
                });
                app.state::<commands::image::PreheatState>()
                    .0
                    .lock()
                    .replace((path, handle));
            }
            Ok(())
        })
        .build(tauri::generate_context!());

    // Release builds have no console, so a startup failure is only visible in the log.
    match app {
        Ok(app) => app.run(|handle, event| {
            // Thumbnail cache writes are deferred; the queue is lost on exit unless flushed.
            if matches!(event, tauri::RunEvent::Exit) {
                file_edit::halt(file_edit::EXIT_WAIT).for_good();
                commands::thumbnail::flush_thumb_cache();
                handle.state::<keep_awake::KeepAwakeState>().release();
            }
        }),
        Err(e) => {
            tracing::error!("failed to start the application: {e}");
            std::process::exit(1);
        }
    }
}
