import { invoke } from '@tauri-apps/api/core';
import type { AppIconStyle, AppSettings } from '#lib/types/index.js';
import type { ExistingDestination } from './fileService';

export async function loadSettings(): Promise<AppSettings> {
    return await invoke<AppSettings>('load_settings');
}

export async function saveSettings(settings: AppSettings): Promise<void> {
    return await invoke('save_settings', { settings });
}

export async function resetSettings(): Promise<AppSettings> {
    return await invoke<AppSettings>('reset_settings');
}

export interface CopyWebpGroup {
    id: string;
    extensions: string[];
    defaultOn: boolean;
}

/** Format groups of the WebP copy; every readable extension but `webp` is in one of them. */
export async function getCopyWebpGroups(): Promise<CopyWebpGroup[]> {
    return await invoke<CopyWebpGroup[]>('get_copy_webp_groups');
}

/** Tray icon; its menu labels come from the frontend dictionary because Rust has no translations. */
export async function setResidentMode(
    enabled: boolean,
    openLabel: string,
    quitLabel: string
): Promise<void> {
    return await invoke('set_resident_mode', { enabled, openLabel, quitLabel });
}

/** Whether a tray icon exists, so a hidden window can be brought back. */
export async function residentTrayActive(): Promise<boolean> {
    return await invoke<boolean>('resident_tray_active');
}

/** Taskbar and tray icon. The backend tracks the taskbar theme. */
export async function setAppIcon(style: AppIconStyle): Promise<void> {
    return await invoke('set_app_icon', { style });
}

/** Prevents the system from turning off the display or sleeping; the backend releases this on exit. */
export async function setKeepAwake(enabled: boolean): Promise<void> {
    return await invoke(enabled ? 'keep_awake_start' : 'keep_awake_stop');
}

export async function quitApp(): Promise<void> {
    return await invoke('quit_app');
}

/** Received tray quit requests do not end the process by the backend's timeout. */
export async function acknowledgeQuit(request: number): Promise<void> {
    return await invoke('acknowledge_quit', { request });
}

export async function setUnsavedWork(unsaved: boolean): Promise<void> {
    return await invoke('set_unsaved_work', { unsaved });
}

/** Also brings the window back from the tray to the monitor under the cursor. */
export async function showMainWindow(): Promise<void> {
    return await invoke('show_main_window');
}

/**
 * .svg thumbnails in Explorer: registers or unregisters the COM DLL in the user registry.
 * A no-op outside Windows.
 */
export async function setSvgExplorerThumbnails(enabled: boolean): Promise<void> {
    return await invoke('set_svg_explorer_thumbnails', { enabled });
}

export async function exportSettings(
    destPath: string,
    existing: ExistingDestination,
    settings: AppSettings
): Promise<void> {
    return await invoke('export_settings', { destPath, existing, settings });
}

export async function importSettings(sourcePath: string): Promise<AppSettings> {
    return await invoke<AppSettings>('import_settings', { sourcePath });
}

/** An action set file (`.rinva-actions`); `parseActionsFile` validates its contents. */
export async function saveActionsFile(
    path: string,
    existing: ExistingDestination,
    contents: unknown
): Promise<void> {
    return await invoke('save_actions_file', { path, existing, contents });
}

export async function loadActionsFile(path: string): Promise<unknown> {
    return await invoke<unknown>('load_actions_file', { path });
}

/**
 * Encrypts a secret with DPAPI. There is no decrypt command: the plaintext API key never
 * returns to the WebView and is decrypted on the Rust side when calling the provider.
 */
export async function encryptSecret(plaintext: string): Promise<string> {
    return await invoke<string>('encrypt_secret', { plaintext });
}

/**
 * Tells the backend whether the window is see-through at the current opacity; while it
 * is, windows behind it must keep updating.
 */
export async function setWindowSeeThrough(seeThrough: boolean): Promise<void> {
    return await invoke('set_window_see_through', { seeThrough });
}

/** WebView zoom: scales the whole interface on top of Windows scaling. */
export async function setInterfaceZoom(zoom: number): Promise<void> {
    return await invoke('set_interface_zoom', { zoom });
}

/**
 * Used instead of the window's `setFullscreen`, which leaves a maximized window drawn
 * only above the taskbar.
 */
export async function setWindowFullscreen(fullscreen: boolean): Promise<void> {
    return await invoke('set_window_fullscreen', { fullscreen });
}

/** Returns the resulting state after toggling. */
export async function toggleWindowFullscreen(): Promise<boolean> {
    return await invoke<boolean>('toggle_window_fullscreen');
}

/** In fullscreen this exits it. Returns the resulting state. */
export async function toggleWindowMaximize(): Promise<boolean> {
    return await invoke<boolean>('toggle_window_maximize');
}
