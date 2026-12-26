import { logError } from '#lib/services/diagnostics.js';
import { unsavedWork } from '#lib/services/unsaved-work.js';
import { revealChange, type RevealOrigin } from '#lib/services/themeReveal.js';
import { accentBase, deriveAccent, type ResolvedTheme } from '#lib/services/accent.js';
import { rememberKeywords as rememberInDictionary } from '#lib/services/keyword-dictionary.js';
import type {
    AppSettings,
    AppIconStyle,
    DesignerPanelPoint,
    DesignerPanelPositions,
    Theme,
    BackgroundSettings,
    WheelMode,
    SortBy,
    SortOrder,
    GroupBy,
    AppearanceSettings,
    BehaviorSettings,
    ColorPickerSettings,
    ShortcutSettings,
    MagnifierSettings,
    ScaleMode,
    CropSettings,
    ViewMode,
    GallerySettings,
    MiniMapSettings,
    TrashSettings,
    DuplicateSettings,
    AccentSettings,
    ConvertSettings,
    BackgroundRemovalSettings,
    DesignerSettings,
    DesignerShortcutSettings,
    DesignerCanvasBackgroundType,
    ToolbarSettings,
    ToolbarItemConfig,
    ToolbarZone,
    SettingsFields
} from '#lib/types/index.js';
import { defaultSettings, SETTINGS_REVISION } from '#lib/types/index.js';
import {
    getAction,
    isSeparator,
    isValidPriority,
    buildPreset,
    type ToolbarPresetId
} from '#lib/toolbar/index.js';
import {
    loadSettings as loadSettingsApi,
    saveSettings as saveSettingsApi,
    resetSettings as resetSettingsApi,
    exportSettings as exportSettingsApi,
    importSettings as importSettingsApi,
    setResidentMode as setResidentModeApi,
    setAppIcon as setAppIconApi,
    setSvgExplorerThumbnails as setSvgExplorerThumbnailsApi,
    encryptSecret,
    type ExistingDestination
} from '#lib/services/tauri/index.js';
import { takeBootSettings } from '#lib/boot.js';
import { clampScalePercent, INTERFACE_SCALE_RANGE, MODE_SCALE_RANGE } from '#lib/interfaceScale.js';
import { pathKey } from '#lib/paths.js';
import { overlayChanges } from './settingsOverlay.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { setLocale, t } from '#lib/i18n/index.js';
import { get } from 'svelte/store';

/** Behavior fields written as is; the others are normalized or have side effects. */
type PlainBehaviorSettings = Pick<
    BehaviorSettings,
    | 'ctrlWheelToggle'
    | 'swipeNavigation'
    | 'swipeNavigationInvert'
    | 'thumbnailInteraction'
    | 'hideOnFocusLoss'
    | 'zoomOnNavigate'
    | 'anonymizeCopyName'
    | 'copyFormat'
    | 'copyWebpQuality'
    | 'copyWebpFormats'
    | 'copyWebpOnlySmaller'
    | 'copyWebpAdvanced'
    | 'cutWithSidecars'
    | 'showRatings'
    | 'showLabels'
    | 'checkUpdatesOnStartup'
>;

/** View fields written as is. */
type PlainAppearanceSettings = Pick<
    AppearanceSettings,
    | 'showThumbnailsDefault'
    | 'lastThumbnailsVisible'
    | 'settingsNavCollapsed'
    | 'detailsPanelPosition'
    | 'settingsScale'
    | 'breadcrumbsVisibility'
>;

export type ApiKeyField = 'removeBgApiKey' | 'carvePhotosApiKey';

/** Width limits of the details panel, in CSS pixels. */
export const DETAILS_PANEL_WIDTH = { min: 280, max: 560 } as const;

function revisionOf(version: string): number {
    const parsed = Number.parseInt(version, 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Migrations Rust cannot do because it drops unknown fields. Each must be idempotent.
 */
const MIGRATIONS: Array<{ to: number; apply: (settings: AppSettings) => boolean }> = [
    { to: 2, apply: migrateToRevision2 },
    { to: 3, apply: migrateToRevision3 }
];

/** Replaces the old default designer workspace with the new one. */
function migrateToRevision3(settings: AppSettings): boolean {
    if (settings.designer.workspaceColor.toLowerCase() !== '#0a0a0c') return false;
    settings.designer.workspaceColor = defaultSettings.designer.workspaceColor;
    return true;
}

/**
 * F11 splits into two actions. The old "fullscreen" binding maximized the window, so it moves
 * to maximize. The background of this revision is split by the Rust parser.
 */
function migrateToRevision2(settings: AppSettings): boolean {
    const shortcutsRaw = settings.shortcuts as unknown as Record<string, string>;
    if (shortcutsRaw.maximize !== undefined) return false;
    shortcutsRaw.maximize = shortcutsRaw.fullscreen ?? defaultSettings.shortcuts.maximize;
    shortcutsRaw.fullscreen = defaultSettings.shortcuts.fullscreen;
    return true;
}

function migrate(settings: AppSettings): boolean {
    const revision = revisionOf(settings.version);
    let changed = false;

    for (const migration of MIGRATIONS) {
        if (revision < migration.to && migration.apply(settings)) changed = true;
    }

    if (revision !== SETTINGS_REVISION) {
        settings.version = String(SETTINGS_REVISION);
        changed = true;
    }

    return changed;
}

/**
 * Shortcuts are stored as a map because Rust has no per-key defaults. Keys absent from the
 * schema are dropped.
 */
function syncShortcutMap(settings: AppSettings): boolean {
    let changed = false;

    const sync = <T extends object>(loaded: T, defaults: T): T => {
        const loadedMap = loaded as unknown as Record<string, string | undefined>;
        const defaultMap = defaults as unknown as Record<string, string>;
        const synced: Record<string, string> = {};

        const keys = Object.keys(defaultMap);
        for (const key of keys) {
            synced[key] = loadedMap[key] ?? defaultMap[key];
        }

        const loadedKeys = Object.keys(loadedMap);
        if (loadedKeys.length !== keys.length || loadedKeys.some((k) => !(k in synced))) {
            changed = true;
        }
        return synced as unknown as T;
    };

    settings.shortcuts = sync(settings.shortcuts, defaultSettings.shortcuts);
    settings.designer.shortcuts = sync(
        settings.designer.shortcuts,
        defaultSettings.designer.shortcuts
    );

    return changed;
}

const RECENT_FOLDERS_LIMIT = 10;

function withRecent(list: readonly string[], folder: string): string[] {
    const key = pathKey(folder);
    const rest = list.filter((item) => pathKey(item) !== key);
    return [folder, ...rest].slice(0, RECENT_FOLDERS_LIMIT);
}

function createSettingsStore() {
    let state = $state<AppSettings>(structuredClone(defaultSettings));
    let loaded = $state(false);
    let saveTimeout: ReturnType<typeof setTimeout> | null = null;
    /**
     * Tail of the write queue; the file is written whole, so writes must not overtake each
     * other. `flush()` awaits it.
     */
    let writeQueue: Promise<void> = Promise.resolve();
    /** Raised by every local change. The file holds `savedRevision`, so they differ while unsaved. */
    let editRevision = 0;
    let savedRevision = 0;

    function markSaved(revision: number) {
        savedRevision = Math.max(savedRevision, revision);
        unsavedWork.set('settings', savedRevision !== editRevision);
    }

    function syncResidentMode(enabled: boolean) {
        const labels = get(t);
        setResidentModeApi(enabled, labels('tray.open'), labels('tray.quit')).catch((e) => {
            logError('Failed to toggle resident mode', e);
        });
    }

    /**
     * The only place the settings language reaches the UI. The tray is rebuilt after a locale
     * change because native menu labels are read from the dictionary at creation.
     */
    async function applyLanguage() {
        let applied = true;
        try {
            applied = await setLocale(state.appearance.language);
        } catch (e) {
            logError('Failed to apply language', e);
        }
        if (applied) syncResidentMode(state.window.residentMode);
    }

    /** Repeating the same value changes nothing; this runs on every load. */
    function syncAppIcon(style: AppIconStyle) {
        setAppIconApi(style).catch((e) => {
            logError('Failed to set app icon', e);
        });
    }

    /**
     * The backend checks the registry at startup, so an unchanged value needs no call. On failure
     * the setting returns to `previous`, the registration that is in effect.
     */
    function syncSvgExplorerThumbnails(previous: boolean) {
        const enabled = state.window.svgExplorerThumbnails;
        if (enabled === previous) return;
        setSvgExplorerThumbnailsApi(enabled).catch((e) => {
            logError('Failed to toggle SVG Explorer thumbnails', e);
            toast.error(
                get(t)(
                    enabled ? 'toast.svgThumbnailsEnableFailed' : 'toast.svgThumbnailsDisableFailed'
                )
            );
            if (state.window.svgExplorerThumbnails !== enabled) return;
            state.window.svgExplorerThumbnails = previous;
            debouncedSave();
        });
    }

    /**
     * The mode the user chose. Opening a file by association changes the on-screen mode, but
     * the chosen one is saved.
     */
    let chosenViewMode: ViewMode | null = null;

    /** API keys in storage are already encrypted; the frontend never sees plaintext. */
    function snapshotForSave(settings: AppSettings): AppSettings {
        const clone = $state.snapshot(settings) as AppSettings;
        clone.viewMode = chosenViewMode ?? clone.viewMode;
        return clone;
    }

    function queueSave(): Promise<void> {
        writeQueue = writeQueue.then(async () => {
            if (savedRevision === editRevision) return;
            const revision = editRevision;
            try {
                await saveSettingsApi(snapshotForSave(state));
                markSaved(revision);
            } catch (e) {
                logError('Failed to save settings', e);
                toast.error(get(t)('toast.settingsSaveFailed'));
            }
        });
        return writeQueue;
    }

    function debouncedSave() {
        editRevision += 1;
        unsavedWork.set('settings', true);
        if (saveTimeout) {
            clearTimeout(saveTimeout);
        }
        saveTimeout = setTimeout(() => {
            // Cleared before queuing so the callback cannot clobber the next timer's handle.
            saveTimeout = null;
            void queueSave();
        }, 1000);
    }

    /** Counts the values given to each key: encryption takes time, and only the latest one lands. */
    const apiKeyGeneration: Record<ApiKeyField, number> = {
        removeBgApiKey: 0,
        carvePhotosApiKey: 0
    };
    /** Settles when no key is being encrypted. `flush()` awaits it. */
    let encrypting: Promise<void> | null = null;

    /** Keys still being encrypted belong to settings that are being replaced. */
    function forgetPendingApiKeys() {
        apiKeyGeneration.removeBgApiKey += 1;
        apiKeyGeneration.carvePhotosApiKey += 1;
    }

    async function storeApiKey(field: ApiKeyField, plain: string | null) {
        const generation = ++apiKeyGeneration[field];
        const superseded = () => apiKeyGeneration[field] !== generation;
        let cipher: string | null = null;
        if (plain) {
            try {
                cipher = await encryptSecret(plain);
            } catch (e) {
                if (superseded()) return;
                throw e;
            }
        }
        if (superseded()) return;
        state.backgroundRemoval[field] = cipher;
        debouncedSave();
    }

    /**
     * Drops items with an unknown id and duplicates, which would break the panel render
     * (`getAction()` is undefined). `true` means the settings must be rewritten.
     */
    function sanitizeToolbar(toolbar: ToolbarSettings): boolean {
        let changed = false;
        const seen: string[] = [];

        for (const zone of ['left', 'center', 'right'] as const) {
            const items = toolbar[zone];
            if (!Array.isArray(items)) {
                toolbar[zone] = structuredClone(defaultSettings.toolbar[zone]);
                changed = true;
                continue;
            }

            const kept = items.filter((item) => {
                if (!item || typeof item.id !== 'string') return false;
                if (seen.includes(item.id)) return false;
                if (!isSeparator(item.id) && !getAction(item.id)) return false;
                seen.push(item.id);
                return true;
            });

            if (kept.length !== items.length) {
                toolbar[zone] = kept;
                changed = true;
            }

            for (const item of toolbar[zone]) {
                if (item.priority !== undefined && !isValidPriority(item.priority)) {
                    delete item.priority;
                    changed = true;
                }
            }
        }

        return changed;
    }

    /** The system theme followed while the setting is `system`. */
    let systemTheme: MediaQueryList | null = null;

    function onSystemThemeChange() {
        applyTheme(state.appearance.theme);
    }

    function applyTheme(theme: Theme) {
        const root = document.documentElement;

        if (theme === 'system') {
            if (!systemTheme) {
                systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
                systemTheme.addEventListener('change', onSystemThemeChange);
            }
            root.setAttribute('data-theme', systemTheme.matches ? 'dark' : 'light');
        } else {
            systemTheme?.removeEventListener('change', onSystemThemeChange);
            systemTheme = null;
            root.setAttribute('data-theme', theme);
        }

        // The accent is derived from the resolved theme.
        applyAccent();
    }

    /**
     * Sets accent variants on `<html>`. The mono choice clears them; its colors are
     * declared in `app.css` for both themes.
     */
    function applyAccent() {
        const root = document.documentElement;
        const props = ['--accent', '--accent-hover', '--accent-text', '--accent-rgb'];
        const base = accentBase(state.appearance.accent);

        if (!base) {
            for (const prop of props) root.style.removeProperty(prop);
            return;
        }

        const theme: ResolvedTheme = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
        const derived = deriveAccent(base, theme, state.appearance.accent.exact);
        root.style.setProperty('--accent', derived.accent);
        root.style.setProperty('--accent-hover', derived.accentHover);
        root.style.setProperty('--accent-text', derived.accentText);
        root.style.setProperty('--accent-rgb', derived.accentRgb);
    }

    /** Makes settings read from Rust current: migrates them and applies what lives in markup. */
    function adopt(settings: AppSettings) {
        const fromNewerBuild = revisionOf(settings.version) > SETTINGS_REVISION;

        let needsSave = migrate(settings);

        if (sanitizeToolbar(settings.toolbar)) needsSave = true;
        if (syncShortcutMap(settings)) needsSave = true;
        // Any save drops the fields this build does not know, so only a user's change writes.
        if (fromNewerBuild) needsSave = false;

        state = settings;
        loaded = true;
        applyTheme(state.appearance.theme);
        syncAppIcon(state.appearance.appIcon);

        if (needsSave) {
            debouncedSave();
        }
    }

    /** Stores that keep their own copy of settings take the new values here. */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal subscribers, not read by markup
    const replacedListeners = new Set<(settings: AppSettings) => void>();

    function notifyReplaced() {
        for (const listener of replacedListeners) listener(state);
    }

    /**
     * For commands that write the settings file in Rust and return the result. Edits made after
     * the call are laid over the result, earlier ones stay pending on failure.
     */
    function replaceFromBackend(write: () => Promise<AppSettings>): Promise<void> {
        const replacedRevision = editRevision;
        const before = snapshotForSave(state);
        const replaced = writeQueue.then(async () => {
            const settings = await write();
            forgetPendingApiKeys();
            markSaved(replacedRevision);
            const later = editRevision === replacedRevision ? null : snapshotForSave(state);
            chosenViewMode = null;
            adopt(settings);
            if (later && overlayChanges(before, later, state)) {
                applyTheme(state.appearance.theme);
                syncAppIcon(state.appearance.appIcon);
            }
            notifyReplaced();
        });
        writeQueue = replaced.catch(() => {});
        return replaced;
    }

    async function load() {
        try {
            adopt(takeBootSettings() ?? (await loadSettingsApi()));
        } catch (e) {
            logError('Failed to load settings', e);
            state = structuredClone(defaultSettings);
            loaded = true;
            applyTheme(state.appearance.theme);
            syncAppIcon(state.appearance.appIcon);
        }
        // The frontend sets the tray icon because its menu labels live in the dictionaries.
        await applyLanguage();
    }

    return {
        get state() {
            return state;
        },

        get loaded() {
            return loaded;
        },

        load,

        /** Called after an import or a reset, not after the load or single edits. */
        onReplaced(listener: (settings: AppSettings) => void): () => void {
            replacedListeners.add(listener);
            return () => {
                replacedListeners.delete(listener);
            };
        },

        /**
         * Rejects when the file cannot be imported. The backend checks the .svg thumbnail
         * provider only at startup, so after an import the frontend does.
         */
        async importFrom(path: string): Promise<void> {
            const svgThumbnails = state.window.svgExplorerThumbnails;
            await replaceFromBackend(() => importSettingsApi(path));
            await applyLanguage();
            syncSvgExplorerThumbnails(svgThumbnails);
        },

        /** Writes what the user sees, including changes still waiting for the autosave. */
        async exportTo(path: string, existing: ExistingDestination): Promise<void> {
            await exportSettingsApi(path, existing, snapshotForSave(state));
        },

        async save() {
            try {
                await saveSettingsApi(snapshotForSave(state));
            } catch (e) {
                logError('Failed to save settings', e);
                toast.error(get(t)('toast.settingsSaveFailed'));
            }
        },

        resetFields(fields: SettingsFields) {
            const svgThumbnails = state.window.svgExplorerThumbnails;
            for (const section of Object.keys(fields) as (keyof SettingsFields)[]) {
                const defaults: Record<string, unknown> = {
                    ...structuredClone(defaultSettings[section])
                };
                Object.assign(
                    state[section],
                    Object.fromEntries(
                        (fields[section] ?? []).map((name) => [name, defaults[name]])
                    )
                );
            }
            if (fields.appearance) {
                applyTheme(state.appearance.theme);
                syncAppIcon(state.appearance.appIcon);
            }
            if (fields.appearance?.includes('language')) void applyLanguage();
            if (fields.backgroundRemoval) forgetPendingApiKeys();
            if (fields.window) {
                syncResidentMode(state.window.residentMode);
                syncSvgExplorerThumbnails(svgThumbnails);
            }
            // Counted as an edit first, so a listener can flush it.
            debouncedSave();
            notifyReplaced();
        },

        async reset() {
            const svgThumbnails = state.window.svgExplorerThumbnails;
            try {
                await replaceFromBackend(resetSettingsApi);
                // The tray and thumbnail provider live outside markup and are removed explicitly.
                void applyLanguage();
                syncSvgExplorerThumbnails(svgThumbnails);
            } catch (e) {
                logError('Failed to reset settings', e);
                toast.error(get(t)('toast.settingsResetFailed'));
            }
        },

        /** With `origin` the new theme spreads as a circle from that window point. */
        setTheme(theme: Theme, origin?: RevealOrigin) {
            state.appearance.theme = theme;
            if (origin) revealChange(() => applyTheme(theme), origin);
            else applyTheme(theme);
            debouncedSave();
        },

        setAppIcon(style: AppIconStyle) {
            state.appearance.appIcon = style;
            syncAppIcon(style);
            debouncedSave();
        },

        setLanguage(lang: string) {
            state.appearance.language = lang;
            void applyLanguage();
            debouncedSave();
        },

        setWindowedBackground(bg: BackgroundSettings) {
            state.appearance.windowedBackground = bg;
            debouncedSave();
        },

        setFullscreenBackground(bg: BackgroundSettings) {
            state.appearance.fullscreenBackground = bg;
            debouncedSave();
        },

        setGalleryPreviewBackground(bg: BackgroundSettings) {
            state.appearance.galleryPreviewBackground = bg;
            debouncedSave();
        },

        setWheelMode(mode: WheelMode) {
            state.behavior.wheelMode = mode;
            debouncedSave();
        },

        setLoopGallery(value: boolean) {
            state.behavior.loopGallery = value;
            debouncedSave();
        },

        setStartMaximized(value: boolean) {
            state.window.startMaximized = value;
            debouncedSave();
        },

        setAutoHidePanel(value: boolean) {
            state.window.autoHidePanelInFullscreen = value;
            debouncedSave();
        },

        /** Called only from `galleryStore.applyOrdering`. */
        setSorting(sortBy: SortBy, sortOrder: SortOrder, groupBy: GroupBy, groupOrder: SortOrder) {
            state.behavior.sortBy = sortBy;
            state.behavior.sortOrder = sortOrder;
            state.behavior.groupBy = groupBy;
            state.behavior.groupOrder = groupOrder;
            debouncedSave();
        },

        setResidentMode(value: boolean) {
            state.window.residentMode = value;
            syncResidentMode(value);
            debouncedSave();
        },

        setSvgExplorerThumbnails(value: boolean) {
            const previous = state.window.svgExplorerThumbnails;
            state.window.svgExplorerThumbnails = value;
            syncSvgExplorerThumbnails(previous);
            debouncedSave();
        },

        setSlideshowInterval(interval: number) {
            state.slideshow.interval = Math.max(1000, Math.min(60000, interval));
            debouncedSave();
        },

        setSlideshowShuffle(value: boolean) {
            state.slideshow.shuffle = value;
            debouncedSave();
        },

        setThumbnailSize(size: number) {
            state.appearance.thumbnailSize = Math.max(30, Math.min(200, size));
            debouncedSave();
        },

        /** Fields without normalization or side effects; edited in place like {@link updateGallery}. */
        updateBehavior(settings: Partial<PlainBehaviorSettings>) {
            Object.assign(state.behavior, settings);
            debouncedSave();
        },

        /** Fields without normalization or side effects; edited in place like {@link updateGallery}. */
        updateAppearance(settings: Partial<PlainAppearanceSettings>) {
            Object.assign(state.appearance, settings);
            debouncedSave();
        },

        updateColorPicker(settings: Partial<ColorPickerSettings>) {
            Object.assign(state.colorPicker, settings);
            debouncedSave();
        },

        updateWindowSize(width: number, height: number) {
            if (state.window.rememberSize) {
                state.window.lastWidth = width;
                state.window.lastHeight = height;
                debouncedSave();
            }
        },

        setMaxZoomPercent(value: number) {
            state.appearance.maxZoomPercent = Math.max(300, Math.min(1200, value));
            debouncedSave();
        },

        setWindowOpacity(value: number) {
            state.appearance.windowOpacity = Math.max(30, Math.min(100, value));
            debouncedSave();
        },

        setFullscreenOpacity(value: number) {
            state.appearance.fullscreenOpacity = Math.max(0, Math.min(100, value));
            debouncedSave();
        },

        setImageInfoOpacity(value: number) {
            state.appearance.imageInfoOpacity = Math.max(0, Math.min(100, value));
            debouncedSave();
        },

        setShortcut(action: keyof ShortcutSettings, shortcut: string) {
            state.shortcuts[action] = shortcut;
            debouncedSave();
        },

        resetShortcuts() {
            state.shortcuts = structuredClone(defaultSettings.shortcuts);
            debouncedSave();
        },

        /**
         * Edited on the frontend: it rewrites the whole settings file, so a Rust-side write
         * would be overwritten.
         */
        addRecentFolder(folder: string) {
            if (state.recentFolders[0] === folder) return;
            state.recentFolders = withRecent(state.recentFolders, folder);
            debouncedSave();
        },

        addRecentDestination(folder: string) {
            if (state.recentDestinations[0] === folder) return;
            state.recentDestinations = withRecent(state.recentDestinations, folder);
            debouncedSave();
        },

        /** Adds the words of saved captions to the suggestion dictionary. */
        rememberKeywords(words: readonly string[]) {
            if (words.length === 0) return;
            state.keywordDictionary = rememberInDictionary(
                state.keywordDictionary,
                words,
                Math.floor(Date.now() / 1000)
            );
            debouncedSave();
        },

        removeRecentFolder(folder: string) {
            const key = pathKey(folder);
            const rest = state.recentFolders.filter((item) => pathKey(item) !== key);
            if (rest.length === state.recentFolders.length) return;

            state.recentFolders = rest;
            debouncedSave();
        },

        setMagnifierZoom(value: number) {
            state.magnifier.zoom = Math.max(1.5, Math.min(10, value));
            debouncedSave();
        },

        setMagnifierSize(value: number) {
            state.magnifier.size = Math.max(100, Math.min(750, value));
            debouncedSave();
        },

        updateMagnifier(settings: Partial<MagnifierSettings>) {
            state.magnifier = { ...state.magnifier, ...settings };
            debouncedSave();
        },

        setDetailsPanelWidth(width: number) {
            if (!Number.isFinite(width)) return;
            state.appearance.detailsPanelWidth = Math.round(
                Math.min(DETAILS_PANEL_WIDTH.max, Math.max(DETAILS_PANEL_WIDTH.min, width))
            );
            debouncedSave();
        },

        setInterfaceScale(value: number) {
            state.appearance.interfaceScale = clampScalePercent(value, INTERFACE_SCALE_RANGE);
            debouncedSave();
        },

        setModeScale(mode: ScaleMode, value: number) {
            state.appearance.modeScale[mode] = clampScalePercent(value, MODE_SCALE_RANGE);
            debouncedSave();
        },

        updateCrop(settings: Partial<CropSettings>) {
            state.crop = { ...state.crop, ...settings };
            debouncedSave();
        },

        setViewMode(mode: ViewMode) {
            chosenViewMode = null;
            state.viewMode = mode;
            debouncedSave();
        },

        /** The file was opened by association; the default mode is unchanged. */
        showViewerForOpenedFile() {
            if (state.viewMode === 'viewer') return;
            chosenViewMode ??= state.viewMode;
            state.viewMode = 'viewer';
        },

        setGalleryScale(value: number) {
            state.gallery.scale = Math.max(50, Math.min(200, value));
            debouncedSave();
        },

        setGalleryBackgroundOpacity(value: number) {
            state.gallery.backgroundOpacity = Math.max(0, Math.min(100, value));
            debouncedSave();
        },

        setGalleryBorderRadius(value: number) {
            state.gallery.borderRadius = Math.max(-1, Math.min(24, value));
            debouncedSave();
        },

        setGalleryBorderWidth(value: number) {
            state.gallery.borderWidth = Math.max(0, Math.min(6, value));
            debouncedSave();
        },

        /**
         * Fields without normalization, written in place so subscribers of unchanged fields
         * do not fire.
         */
        updateGallery(settings: Partial<GallerySettings>) {
            Object.assign(state.gallery, settings);
            debouncedSave();
        },

        toggleViewMode() {
            state.viewMode = state.viewMode === 'viewer' ? 'gallery' : 'viewer';
            debouncedSave();
        },

        toggleMiniMap() {
            state.miniMap.enabled = !state.miniMap.enabled;
            debouncedSave();
        },

        updateMiniMap(settings: Partial<MiniMapSettings>) {
            state.miniMap = { ...state.miniMap, ...settings };
            debouncedSave();
        },

        setTrashMaxItems(value: number) {
            state.trash.maxItems = Math.max(1, Math.min(10, value));
            debouncedSave();
        },

        updateTrash(settings: Partial<TrashSettings>) {
            state.trash = { ...state.trash, ...settings };
            debouncedSave();
        },

        setDuplicateSimilarityThreshold(value: number) {
            state.duplicates.similarityThreshold = Math.max(50, Math.min(100, value));
            debouncedSave();
        },

        setDuplicateMinFileSize(value: number) {
            state.duplicates.minFileSize = Math.max(0, value);
            debouncedSave();
        },

        updateDuplicates(settings: Partial<DuplicateSettings>) {
            state.duplicates = { ...state.duplicates, ...settings };
            debouncedSave();
        },

        setAccent(accent: AccentSettings) {
            state.appearance.accent = accent;
            applyAccent();
            debouncedSave();
        },

        setConvertJpegQuality(value: number) {
            state.convert.jpegQuality = Math.max(1, Math.min(100, value));
            debouncedSave();
        },

        setConvertWebpQuality(value: number) {
            state.convert.webpQuality = Math.max(1, Math.min(100, value));
            debouncedSave();
        },

        setConvertPngCompression(value: number) {
            state.convert.pngCompression = Math.max(0, Math.min(9, value));
            debouncedSave();
        },

        setConvertSvgExportSize(width: number, height: number) {
            state.convert.svgExportWidth = Math.max(1, width);
            state.convert.svgExportHeight = Math.max(1, height);
            debouncedSave();
        },

        updateConvert(settings: Partial<ConvertSettings>) {
            state.convert = { ...state.convert, ...settings };
            debouncedSave();
        },

        addBackgroundRemovalDownloadedModel(modelId: string) {
            if (!state.backgroundRemoval.downloadedModels.includes(modelId)) {
                state.backgroundRemoval.downloadedModels = [
                    ...state.backgroundRemoval.downloadedModels,
                    modelId
                ];
                debouncedSave();
            }
        },

        removeBackgroundRemovalDownloadedModel(modelId: string) {
            state.backgroundRemoval.downloadedModels =
                state.backgroundRemoval.downloadedModels.filter((id) => id !== modelId);
            debouncedSave();
        },

        /**
         * The key is stored encrypted and decrypted only by Rust when calling the provider.
         * An empty string means no key.
         */
        setBackgroundRemovalApiKey(field: ApiKeyField, plain: string | null): Promise<void> {
            const stored = storeApiKey(field, plain);
            const settled: Promise<void> = Promise.allSettled([encrypting, stored]).then(() => {
                if (encrypting === settled) encrypting = null;
            });
            encrypting = settled;
            return stored;
        },

        updateBackgroundRemoval(settings: Partial<BackgroundRemovalSettings>) {
            state.backgroundRemoval = { ...state.backgroundRemoval, ...settings };
            debouncedSave();
        },

        /** Fields without normalization; edited in place like {@link updateGallery}. */
        updateDesigner(settings: Partial<DesignerSettings>) {
            Object.assign(state.designer, settings);
            debouncedSave();
        },

        setDesignerCanvasBackgroundType(type: DesignerCanvasBackgroundType) {
            state.designer.canvasBackground.type = type;
            debouncedSave();
        },

        setDesignerCanvasBackgroundOpacity(value: number) {
            state.designer.canvasBackgroundOpacity = Math.max(0, Math.min(100, value));
            debouncedSave();
        },

        setDesignerWorkspaceOpacity(value: number) {
            state.designer.workspaceOpacity = Math.max(0, Math.min(100, value));
            debouncedSave();
        },

        /** Below 30 % panel labels become unreadable over the image. */
        setDesignerPanelOpacity(value: number) {
            state.designer.panelOpacity = Math.max(30, Math.min(100, value));
            debouncedSave();
        },

        setDesignerPanelPosition(
            panel: keyof DesignerPanelPositions,
            point: DesignerPanelPoint | null
        ) {
            state.designer.panelPositions = { ...state.designer.panelPositions, [panel]: point };
            debouncedSave();
        },

        setDesignerRightPanelWidth(value: number) {
            state.designer.rightPanelWidth = Math.round(Math.max(220, Math.min(520, value)));
            debouncedSave();
        },

        setDesignerGpuMemoryLimitMb(value: number) {
            state.designer.gpuMemoryLimitMb = Math.max(256, Math.min(8192, value));
            debouncedSave();
        },

        setDesignerAutoHideDelay(value: number) {
            state.designer.autoHideDelay = Math.max(100, Math.min(2000, value));
            debouncedSave();
        },

        setDesignerBrushSizeStep(value: number) {
            state.designer.brushSizeStep = Math.max(1, Math.min(50, value));
            debouncedSave();
        },

        setDesignerBrushSmoothing(value: number) {
            state.designer.brushSmoothing = Math.max(0, Math.min(100, value));
            debouncedSave();
        },

        setDesignerHistoryMemoryLimitMb(value: number) {
            state.designer.historyMemoryLimitMb = Math.max(100, Math.min(2000, value));
            debouncedSave();
        },

        setDesignerZoomSpeed(value: number) {
            state.designer.zoomSpeed = Math.max(0.1, Math.min(5.0, value));
            debouncedSave();
        },

        setDesignerMarchingAntsSpeed(value: number) {
            state.designer.marchingAntsSpeed = Math.max(0.1, Math.min(5.0, value));
            debouncedSave();
        },

        setDesignerShortcut(action: keyof DesignerShortcutSettings, shortcut: string) {
            state.designer.shortcuts[action] = shortcut;
            debouncedSave();
        },

        resetDesignerShortcuts() {
            state.designer.shortcuts = structuredClone(defaultSettings.designer.shortcuts);
            debouncedSave();
        },

        setToolbarZone(zone: ToolbarZone, items: ToolbarItemConfig[]) {
            state.toolbar[zone] = items;
            debouncedSave();
        },

        /** Compared by content; layout operations always return new arrays. */
        setToolbarLayout(zones: Record<ToolbarZone, ToolbarItemConfig[]>) {
            let changed = false;

            for (const zone of ['left', 'center', 'right'] as const) {
                const next = zones[zone];
                const current = state.toolbar[zone];
                const same =
                    next.length === current.length &&
                    next.every(
                        (item, i) =>
                            item.id === current[i].id &&
                            item.visible === current[i].visible &&
                            item.priority === current[i].priority
                    );
                if (!same) {
                    state.toolbar[zone] = next;
                    changed = true;
                }
            }

            if (changed) debouncedSave();
        },

        setToolbarIconSize(value: number) {
            state.toolbar.iconSize = Math.max(14, Math.min(28, value));
            debouncedSave();
        },

        setToolbarGap(value: number) {
            state.toolbar.gap = Math.max(0, Math.min(16, value));
            debouncedSave();
        },

        updateToolbar(settings: Partial<ToolbarSettings>) {
            state.toolbar = { ...state.toolbar, ...settings };
            debouncedSave();
        },

        /** A preset sets only the zone contents; the user's styling is kept. */
        applyToolbarPreset(preset: ToolbarPresetId) {
            const next = buildPreset(preset);
            state.toolbar = {
                ...next,
                iconSize: state.toolbar.iconSize,
                gap: state.toolbar.gap,
                position: state.toolbar.position,
                autoHide: state.toolbar.autoHide
            };
            debouncedSave();
        },

        resetToolbar() {
            state.toolbar = structuredClone(defaultSettings.toolbar);
            debouncedSave();
        },

        /**
         * Also retries a write that failed earlier. `false` means the edits made before the call
         * are not in the file.
         */
        async flush(): Promise<boolean> {
            if (encrypting) await encrypting;
            if (saveTimeout) {
                clearTimeout(saveTimeout);
                saveTimeout = null;
            }
            const target = editRevision;
            if (savedRevision !== target) void queueSave();
            await writeQueue;
            return savedRevision >= target;
        }
    };
}

export const settingsStore = createSettingsStore();
