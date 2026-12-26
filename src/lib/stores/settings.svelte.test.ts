import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ExistingDestination } from '#lib/services/tauri/index.js';
import type { AppSettings } from '#lib/types/index.js';

const loadSettingsMock = vi.fn().mockResolvedValue({});
const saveSettingsMock = vi.fn().mockResolvedValue(undefined);
const setSvgExplorerThumbnailsMock = vi.fn().mockResolvedValue(undefined);
const exportSettingsMock = vi.fn().mockResolvedValue(undefined);
const importSettingsMock = vi.fn();
const encryptSecretMock = vi.fn((plaintext: string) => Promise.resolve(plaintext));

/** Order in which the locale and the tray menu reach the outside world. */
const languageCalls: string[] = [];

vi.mock('#lib/services/tauri/index.js', () => ({
    loadSettings: (...args: unknown[]) => loadSettingsMock(...args),
    saveSettings: (...args: unknown[]) => saveSettingsMock(...args),
    resetSettings: vi.fn().mockResolvedValue({}),
    exportSettings: (...args: unknown[]) => exportSettingsMock(...args),
    importSettings: (...args: unknown[]) => importSettingsMock(...args),
    encryptSecret: (plaintext: string) => encryptSecretMock(plaintext),
    setResidentMode: vi.fn(async (enabled: boolean) => {
        languageCalls.push(`tray:${enabled}`);
    }),
    setAppIcon: vi.fn().mockResolvedValue(undefined),
    setSvgExplorerThumbnails: (...args: unknown[]) => setSvgExplorerThumbnailsMock(...args)
}));

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: vi.fn((cb: (v: unknown) => void) => {
            cb((k: string) => k);
            return () => {};
        })
    },
    setLocale: vi.fn(async (language: string) => {
        languageCalls.push(`locale:${language}`);
        return true;
    })
}));

vi.mock('svelte/store', () => ({
    get: vi.fn(() => (k: string) => k)
}));

describe('defaultSettings', () => {
    it('has all required top-level keys', async () => {
        const { defaultSettings } = await import('#lib/types/index.js');

        const requiredKeys = [
            'version',
            'appearance',
            'window',
            'behavior',
            'slideshow',
            'shortcuts',
            'recentFolders',
            'recentDestinations',
            'magnifier',
            'colorPicker',
            'crop',
            'gallery',
            'viewMode',
            'miniMap',
            'trash',
            'duplicates',
            'convert',
            'backgroundRemoval',
            'designer'
        ];

        for (const key of requiredKeys) {
            expect(defaultSettings).toHaveProperty(key);
        }
    });

    it('slideshow has correct defaults', async () => {
        const { defaultSettings } = await import('#lib/types/index.js');

        expect(defaultSettings.slideshow.interval).toBe(5000);
        expect(defaultSettings.slideshow.transition).toBe('fade');
        expect(defaultSettings.slideshow.loopSlideshow).toBe(true);
    });

    it('shortcuts contains slideshow key', async () => {
        const { defaultSettings } = await import('#lib/types/index.js');

        expect(defaultSettings.shortcuts).toHaveProperty('slideshow');
        expect(defaultSettings.shortcuts.slideshow).toBe('F5');
    });

    it('shortcuts has all expected actions', async () => {
        const { defaultSettings } = await import('#lib/types/index.js');

        const expectedActions = [
            'next',
            'prev',
            'first',
            'last',
            'zoomIn',
            'zoomOut',
            'zoomReset',
            'zoomActual',
            'rotateRight',
            'rotateLeft',
            'flipHorizontal',
            'flipVertical',
            'saveAs',
            'copy',
            'delete',
            'openInExplorer',
            'undo',
            'redo',
            'fullscreen',
            'info',
            'settings',
            'openFile',
            'toggleThumbnails',
            'rename',
            'copyPath',
            'changeFolder',
            'closeApp',
            'magnifier',
            'colorPicker',
            'crop',
            'miniMap',
            'search',
            'restoreLast',
            'findDuplicates',
            'removeBackground',
            'designer',
            'print',
            'compare',
            'slideshow'
        ];

        for (const action of expectedActions) {
            expect(defaultSettings.shortcuts).toHaveProperty(action);
        }
    });

    it('gallery defaults are within valid ranges', async () => {
        const { defaultSettings } = await import('#lib/types/index.js');

        expect(defaultSettings.gallery.scale).toBeGreaterThanOrEqual(50);
        expect(defaultSettings.gallery.scale).toBeLessThanOrEqual(200);
        expect(defaultSettings.gallery.minColumnWidth).toBeGreaterThan(0);
        expect(defaultSettings.gallery.gap).toBeGreaterThanOrEqual(0);
    });

    it('appearance has valid theme options', async () => {
        const { defaultSettings } = await import('#lib/types/index.js');

        expect(['light', 'dark', 'system']).toContain(defaultSettings.appearance.theme);
    });
});

describe('settingsStore', () => {
    let settingsStore: (typeof import('./settings.svelte'))['settingsStore'];

    beforeEach(async () => {
        vi.resetModules();
        vi.useFakeTimers();
        const mod = await import('./settings.svelte');
        settingsStore = mod.settingsStore;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('starts with default settings', () => {
        expect(settingsStore.state.slideshow.interval).toBe(5000);
        expect(settingsStore.state.appearance.theme).toBe('system');
    });

    it('setSlideshowInterval updates interval', () => {
        settingsStore.setSlideshowInterval(3000);
        expect(settingsStore.state.slideshow.interval).toBe(3000);
    });

    it('resetting fields leaves the others of the section alone', () => {
        const { swatches } = settingsStore.state.designer;
        settingsStore.setGalleryScale(150);
        settingsStore.setGalleryBorderWidth(5);
        settingsStore.setDesignerPanelOpacity(40);
        settingsStore.updateDesigner({ swatches: [...swatches, '#123456'] });

        settingsStore.resetFields({ gallery: ['borderWidth'], designer: ['panelOpacity'] });

        expect(settingsStore.state.gallery.borderWidth).not.toBe(5);
        expect(settingsStore.state.gallery.scale).toBe(150);
        expect(settingsStore.state.designer.panelOpacity).not.toBe(40);
        expect(settingsStore.state.designer.swatches).toContain('#123456');
    });

    it('resetting a field takes the value from the defaults, not from a neighboring call', () => {
        settingsStore.resetFields({ designer: ['canvasBackground'] });
        settingsStore.state.designer.canvasBackground.checkerboardSize = 99;
        settingsStore.resetFields({ designer: ['canvasBackground'] });

        expect(settingsStore.state.designer.canvasBackground.checkerboardSize).not.toBe(99);
    });

    describe('interface language', () => {
        // Reset and load also apply the theme, and the system theme is read from `matchMedia`,
        // which jsdom lacks.
        beforeEach(() => {
            languageCalls.length = 0;
            vi.stubGlobal('matchMedia', () => ({
                matches: false,
                addEventListener: () => {},
                removeEventListener: () => {}
            }));
        });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it('the tray menu is rebuilt in the new language', async () => {
            settingsStore.state.window.residentMode = true;

            settingsStore.setLanguage('en');
            await vi.runAllTimersAsync();

            expect(languageCalls).toEqual(['locale:en', 'tray:true']);
        });

        it('resetting the "Appearance" tab also restores the language', async () => {
            settingsStore.state.appearance.language = 'en';

            settingsStore.resetFields({ appearance: ['language'] });
            await vi.runAllTimersAsync();

            expect(languageCalls).toEqual(['locale:system', 'tray:false']);
        });

        it('import applies the language and the .svg thumbnail provider from the file', async () => {
            const { defaultSettings } = await import('#lib/types/index.js');
            const imported = structuredClone(defaultSettings);
            imported.appearance.language = 'ru';
            imported.window.svgExplorerThumbnails = true;
            importSettingsMock.mockResolvedValueOnce(imported);
            setSvgExplorerThumbnailsMock.mockClear();

            await settingsStore.importFrom('D:/backup.json');

            expect(languageCalls).toEqual(['locale:ru', 'tray:false']);
            expect(setSvgExplorerThumbnailsMock).toHaveBeenCalledWith(true);
        });
    });

    it('the interface follows the system theme only while the setting is "system"', () => {
        const system = Object.assign(new EventTarget(), { matches: false });
        vi.stubGlobal('matchMedia', () => system);
        const shown = () => document.documentElement.getAttribute('data-theme');
        const switchSystem = (dark: boolean) => {
            system.matches = dark;
            system.dispatchEvent(new Event('change'));
        };

        settingsStore.setTheme('system');
        switchSystem(true);
        expect(shown()).toBe('dark');

        settingsStore.setTheme('light');
        switchSystem(false);
        switchSystem(true);
        expect(shown()).toBe('light');

        settingsStore.setTheme('system');
        switchSystem(false);
        expect(shown()).toBe('light');
        vi.unstubAllGlobals();
    });

    it('setGalleryScale clamps values', () => {
        settingsStore.setGalleryScale(300);
        expect(settingsStore.state.gallery.scale).toBe(200);

        settingsStore.setGalleryScale(10);
        expect(settingsStore.state.gallery.scale).toBe(50);
    });

    it('setModeScale clamps only its own mode', () => {
        settingsStore.setModeScale('gallery', 400);
        expect(settingsStore.state.appearance.modeScale.gallery).toBe(150);
        expect(settingsStore.state.appearance.modeScale.viewer).toBe(100);
    });

    it('setGalleryBorderRadius clamps to valid range', () => {
        settingsStore.setGalleryBorderRadius(50);
        expect(settingsStore.state.gallery.borderRadius).toBe(24);

        settingsStore.setGalleryBorderRadius(-5);
        expect(settingsStore.state.gallery.borderRadius).toBe(-1);
    });

    it('toggleViewMode switches between viewer and gallery', () => {
        expect(settingsStore.state.viewMode).toBe('viewer');
        settingsStore.toggleViewMode();
        expect(settingsStore.state.viewMode).toBe('gallery');
        settingsStore.toggleViewMode();
        expect(settingsStore.state.viewMode).toBe('viewer');
    });

    it('setViewMode sets explicit mode', () => {
        settingsStore.setViewMode('designer');
        expect(settingsStore.state.viewMode).toBe('designer');
    });

    it('setShortcut updates specific shortcut', () => {
        settingsStore.setShortcut('next', 'Ctrl+Right');
        expect(settingsStore.state.shortcuts.next).toBe('Ctrl+Right');
    });

    it('toggleMiniMap toggles enabled', () => {
        const initial = settingsStore.state.miniMap.enabled;
        settingsStore.toggleMiniMap();
        expect(settingsStore.state.miniMap.enabled).toBe(!initial);
    });

    it('setLoopGallery updates loop setting', () => {
        settingsStore.setLoopGallery(false);
        expect(settingsStore.state.behavior.loopGallery).toBe(false);
    });
});

describe('recent folders history', () => {
    let settingsStore: (typeof import('./settings.svelte'))['settingsStore'];

    beforeEach(async () => {
        vi.resetModules();
        vi.useFakeTimers();
        const mod = await import('./settings.svelte');
        settingsStore = mod.settingsStore;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('puts the opened folder first', () => {
        settingsStore.addRecentFolder('D:\\one');
        settingsStore.addRecentFolder('D:\\two');

        expect(settingsStore.state.recentFolders).toEqual(['D:\\two', 'D:\\one']);
    });

    it('moves an already known folder up without duplicating it', () => {
        settingsStore.addRecentFolder('D:\\one');
        settingsStore.addRecentFolder('D:\\two');
        settingsStore.addRecentFolder('d:/one/');

        expect(settingsStore.state.recentFolders).toEqual(['d:/one/', 'D:\\two']);
    });

    it('remembers at most ten folders', () => {
        for (let i = 0; i < 12; i += 1) settingsStore.addRecentFolder(`D:\\photos\\${i}`);

        expect(settingsStore.state.recentFolders).toHaveLength(10);
        expect(settingsStore.state.recentFolders[0]).toBe('D:\\photos\\11');
    });

    it('removes a folder regardless of case and trailing separator', () => {
        settingsStore.addRecentFolder('D:\\one');
        settingsStore.addRecentFolder('D:\\two');
        settingsStore.removeRecentFolder('d:\\ONE\\');

        expect(settingsStore.state.recentFolders).toEqual(['D:\\two']);
    });

    it('leaves the list alone when there is nothing to remove', () => {
        settingsStore.addRecentFolder('D:\\one');
        settingsStore.removeRecentFolder('D:\\three');

        expect(settingsStore.state.recentFolders).toEqual(['D:\\one']);
    });

    it('destination folders accumulate separately from opened ones', () => {
        settingsStore.addRecentFolder('D:\\viewed');
        settingsStore.addRecentDestination('E:\\backup');
        settingsStore.addRecentDestination('e:/BACKUP/');

        expect(settingsStore.state.recentFolders).toEqual(['D:\\viewed']);
        expect(settingsStore.state.recentDestinations).toEqual(['e:/BACKUP/']);
    });
});

describe('deferred settings saving', () => {
    let settingsStore: (typeof import('./settings.svelte'))['settingsStore'];

    beforeEach(async () => {
        vi.resetModules();
        vi.useFakeTimers();
        saveSettingsMock.mockClear();
        saveSettingsMock.mockResolvedValue(undefined);
        const mod = await import('./settings.svelte');
        settingsStore = mod.settingsStore;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('flush writes out a change made on top of a running write', async () => {
        let releaseFirstWrite: () => void = () => {};
        saveSettingsMock.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    releaseFirstWrite = resolve;
                })
        );

        settingsStore.setSlideshowInterval(3000);
        await vi.advanceTimersByTimeAsync(1000);
        expect(saveSettingsMock).toHaveBeenCalledTimes(1);

        settingsStore.setSlideshowInterval(7000);
        releaseFirstWrite();

        await settingsStore.flush();

        expect(saveSettingsMock).toHaveBeenCalledTimes(2);
        const written = saveSettingsMock.mock.calls[1][0] as AppSettings;
        expect(written.slideshow.interval).toBe(7000);
    });

    it('flush waits for a write started by the timer', async () => {
        let releaseWrite: () => void = () => {};
        let finished = false;
        saveSettingsMock.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    releaseWrite = () => {
                        finished = true;
                        resolve();
                    };
                })
        );

        settingsStore.setSlideshowInterval(3000);
        await vi.advanceTimersByTimeAsync(1000);

        const flushed = settingsStore.flush();
        releaseWrite();
        await flushed;

        expect(finished).toBe(true);
        expect(saveSettingsMock).toHaveBeenCalledTimes(1);
    });

    it('edits count as unsaved work until a write succeeds', async () => {
        const { unsavedWork } = await import('#lib/services/unsaved-work.js');
        const send = vi.fn(async (_unsaved: boolean) => {});
        unsavedWork.connect(send);
        saveSettingsMock.mockRejectedValueOnce('disk full');

        settingsStore.setSlideshowInterval(3000);
        settingsStore.setSlideshowInterval(4000);
        await vi.advanceTimersByTimeAsync(1000);
        expect(send.mock.calls).toEqual([[false], [true]]);

        await settingsStore.flush();
        expect(send.mock.calls).toEqual([[false], [true], [false]]);
    });

    it('flush retries a failed write and reports a repeated failure', async () => {
        saveSettingsMock.mockRejectedValueOnce('disk full').mockRejectedValueOnce('disk full');

        settingsStore.setSlideshowInterval(3000);
        await vi.advanceTimersByTimeAsync(1000);

        expect(await settingsStore.flush()).toBe(false);
        expect(await settingsStore.flush()).toBe(true);
        expect(saveSettingsMock).toHaveBeenCalledTimes(3);
        const written = saveSettingsMock.mock.calls[2][0] as AppSettings;
        expect(written.slideshow.interval).toBe(3000);
    });

    it('a section update writes fields in place and is saved', async () => {
        const behavior = settingsStore.state.behavior;
        const loop = behavior.loopGallery;

        settingsStore.updateBehavior({ showRatings: false, zoomOnNavigate: 'keep' });
        await settingsStore.flush();

        expect(behavior.showRatings).toBe(false);
        expect(behavior.zoomOnNavigate).toBe('keep');
        expect(behavior.loopGallery).toBe(loop);
        const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
        expect(written.behavior.showRatings).toBe(false);
    });

    it('a failed .svg provider registration turns the setting back off', async () => {
        setSvgExplorerThumbnailsMock.mockRejectedValueOnce('rinva_svg_thumb.dll not found');

        settingsStore.setSvgExplorerThumbnails(true);
        await settingsStore.flush();
        await vi.runAllTimersAsync();

        expect(settingsStore.state.window.svgExplorerThumbnails).toBe(false);
        const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
        expect(written.window.svgExplorerThumbnails).toBe(false);
    });

    it('a reset calls the .svg provider only to turn it off', async () => {
        setSvgExplorerThumbnailsMock.mockClear();

        settingsStore.resetFields({ window: ['svgExplorerThumbnails'] });
        expect(setSvgExplorerThumbnailsMock).not.toHaveBeenCalled();

        settingsStore.setSvgExplorerThumbnails(true);
        setSvgExplorerThumbnailsMock.mockRejectedValueOnce('access denied');
        settingsStore.resetFields({ window: ['svgExplorerThumbnails'] });
        await vi.runAllTimersAsync();

        expect(setSvgExplorerThumbnailsMock.mock.calls).toEqual([[true], [false]]);
        expect(settingsStore.state.window.svgExplorerThumbnails).toBe(true);
    });

    describe('provider key', () => {
        let finishEncryption: (cipher: string) => void = () => {};

        beforeEach(() => {
            encryptSecretMock.mockImplementationOnce(
                () => new Promise((resolve) => (finishEncryption = resolve))
            );
        });

        it('a cleared key does not come back from a slower encryption', async () => {
            const saving = settingsStore.setBackgroundRemovalApiKey('removeBgApiKey', 'secret');
            await settingsStore.setBackgroundRemovalApiKey('removeBgApiKey', null);
            finishEncryption('cipher');
            await saving;
            await settingsStore.flush();

            expect(settingsStore.state.backgroundRemoval.removeBgApiKey).toBeNull();
            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.backgroundRemoval.removeBgApiKey).toBeNull();
        });

        it('flush writes a key that is still being encrypted', async () => {
            const saving = settingsStore.setBackgroundRemovalApiKey('carvePhotosApiKey', 'secret');
            const flushed = settingsStore.flush();
            finishEncryption('cipher');
            await saving;

            expect(await flushed).toBe(true);
            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.backgroundRemoval.carvePhotosApiKey).toBe('cipher');
        });
    });

    it('export writes a change still waiting for the autosave', async () => {
        settingsStore.setSlideshowInterval(3000);

        await settingsStore.exportTo('D:/backup.json', { replace: 'asked' });

        const [path, existing, exported] = exportSettingsMock.mock.calls.at(-1) as [
            string,
            ExistingDestination,
            AppSettings
        ];
        expect([path, existing]).toEqual(['D:/backup.json', { replace: 'asked' }]);
        expect(exported.slideshow.interval).toBe(3000);
    });

    describe('import', () => {
        beforeEach(() => {
            vi.stubGlobal('matchMedia', () => ({
                matches: false,
                addEventListener: () => {},
                removeEventListener: () => {}
            }));
            saveSettingsMock.mockClear();
            importSettingsMock.mockClear();
        });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        async function importedWith(change: (settings: AppSettings) => void) {
            const { defaultSettings } = await import('#lib/types/index.js');
            const imported = structuredClone(defaultSettings);
            change(imported);
            importSettingsMock.mockResolvedValueOnce(imported);
        }

        it('a pending autosave does not overwrite the imported settings', async () => {
            await importedWith((settings) => (settings.slideshow.interval = 7000));
            settingsStore.setSlideshowInterval(3000);

            await settingsStore.importFrom('D:/backup.json');
            await vi.runAllTimersAsync();

            expect(settingsStore.state.slideshow.interval).toBe(7000);
            expect(saveSettingsMock).not.toHaveBeenCalled();
        });

        it('an import and a section reset report the new settings, a single edit does not', async () => {
            await importedWith((settings) => (settings.behavior.groupBy = 'type'));
            const groupings: string[] = [];
            settingsStore.onReplaced(({ behavior }) => groupings.push(behavior.groupBy));

            settingsStore.setSorting('size', 'desc', 'size', 'asc');
            await settingsStore.importFrom('D:/backup.json');
            settingsStore.resetFields({ behavior: ['groupBy'] });

            expect(groupings).toEqual(['type', 'none']);
        });

        it('a failed import keeps the earlier edits waiting for a save', async () => {
            importSettingsMock.mockRejectedValueOnce('Failed to parse settings');
            settingsStore.setSlideshowInterval(3000);

            await expect(settingsStore.importFrom('D:/backup.json')).rejects.toBe(
                'Failed to parse settings'
            );
            await settingsStore.flush();

            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.slideshow.interval).toBe(3000);
        });

        it('the import waits for a save already in progress', async () => {
            await importedWith((settings) => (settings.slideshow.interval = 7000));
            let finishSave = () => {};
            saveSettingsMock.mockImplementationOnce(
                () => new Promise<void>((resolve) => (finishSave = resolve))
            );
            settingsStore.setSlideshowInterval(3000);
            await vi.advanceTimersByTimeAsync(1000);

            const importing = settingsStore.importFrom('D:/backup.json');
            settingsStore.setGalleryScale(150);
            await vi.advanceTimersByTimeAsync(0);
            expect(importSettingsMock).not.toHaveBeenCalled();

            finishSave();
            await importing;
            await settingsStore.flush();

            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.slideshow.interval).toBe(7000);
            expect(written.gallery.scale).toBe(150);
            expect(settingsStore.state.gallery.scale).toBe(150);
        });

        it('an edit made while the file is read is kept over the imported settings', async () => {
            const { defaultSettings } = await import('#lib/types/index.js');
            const imported = structuredClone(defaultSettings);
            imported.slideshow.interval = 7000;
            let finishRead: (settings: AppSettings) => void = () => {};
            importSettingsMock.mockImplementationOnce(
                () => new Promise<AppSettings>((resolve) => (finishRead = resolve))
            );

            const importing = settingsStore.importFrom('D:/backup.json');
            await vi.advanceTimersByTimeAsync(0);
            settingsStore.updateBehavior({ showRatings: !imported.behavior.showRatings });
            finishRead(imported);
            await importing;
            await settingsStore.flush();

            expect(settingsStore.state.behavior.showRatings).toBe(!imported.behavior.showRatings);
            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.slideshow.interval).toBe(7000);
            expect(written.behavior.showRatings).toBe(!imported.behavior.showRatings);
        });

        it('the mode of a file opened by association does not replace the imported mode', async () => {
            await importedWith((settings) => (settings.viewMode = 'viewer'));
            settingsStore.setViewMode('gallery');
            settingsStore.showViewerForOpenedFile();

            await settingsStore.importFrom('D:/backup.json');
            settingsStore.setGalleryScale(150);
            await settingsStore.flush();

            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.viewMode).toBe('viewer');
        });
    });
});

describe('F11 layout migration', () => {
    let settingsStore: (typeof import('./settings.svelte'))['settingsStore'];

    beforeEach(async () => {
        vi.resetModules();
        loadSettingsMock.mockReset();
        // Without a `matchMedia` stub, `load()` hits the catch and silently returns defaults.
        vi.stubGlobal('matchMedia', () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {}
        }));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function loadWith(shortcuts: Record<string, string>, version = '1.0') {
        const { defaultSettings } = await import('#lib/types/index.js');
        loadSettingsMock.mockResolvedValue({
            ...structuredClone(defaultSettings),
            version,
            shortcuts
        });
        settingsStore = (await import('./settings.svelte')).settingsStore;
        await settingsStore.load();
    }

    it('the old binding moves to window maximizing', async () => {
        await loadWith({ fullscreen: 'F11', next: 'ArrowRight' });

        expect(settingsStore.state.shortcuts.maximize).toBe('F11');
        expect(settingsStore.state.shortcuts.fullscreen).toBe('F12');
    });

    it('a key reassigned by the user keeps its action', async () => {
        await loadWith({ fullscreen: 'F9', next: 'ArrowRight' });

        expect(settingsStore.state.shortcuts.maximize).toBe('F9');
        expect(settingsStore.state.shortcuts.fullscreen).toBe('F12');
    });

    it('an already split layout is left alone', async () => {
        await loadWith({ maximize: 'F11', fullscreen: 'Ctrl+F12' });

        expect(settingsStore.state.shortcuts.maximize).toBe('F11');
        expect(settingsStore.state.shortcuts.fullscreen).toBe('Ctrl+F12');
    });

    // The user restored the old key after the rebuild.
    it('a file of the current revision is not rebuilt', async () => {
        const { SETTINGS_REVISION } = await import('#lib/types/index.js');
        await loadWith({ maximize: 'F11', fullscreen: 'F11' }, String(SETTINGS_REVISION));

        expect(settingsStore.state.shortcuts.fullscreen).toBe('F11');
    });

    it('after migration the revision is raised to the current one', async () => {
        const { SETTINGS_REVISION } = await import('#lib/types/index.js');
        await loadWith({ fullscreen: 'F11' });

        expect(settingsStore.state.version).toBe(String(SETTINGS_REVISION));
    });

    it('a file of a newer build is written only after a change by the user', async () => {
        const { SETTINGS_REVISION } = await import('#lib/types/index.js');
        saveSettingsMock.mockClear();
        vi.useFakeTimers();
        try {
            await loadWith({ next: 'D', futureAction: 'F7' }, String(SETTINGS_REVISION + 1));
            await vi.runAllTimersAsync();

            expect(saveSettingsMock).not.toHaveBeenCalled();

            settingsStore.setSlideshowInterval(3000);
            await settingsStore.flush();

            const written = saveSettingsMock.mock.calls.at(-1)?.[0] as AppSettings;
            expect(written.version).toBe(String(SETTINGS_REVISION));
        } finally {
            vi.useRealTimers();
        }
    });

    it('a file without a revision is treated as old and migrates', async () => {
        await loadWith({ fullscreen: 'F11' }, '');

        expect(settingsStore.state.shortcuts.maximize).toBe('F11');
        expect(settingsStore.state.shortcuts.fullscreen).toBe('F12');
    });

    describe('boot-payload', () => {
        beforeEach(() => {
            sessionStorage.clear();
        });

        afterEach(() => {
            delete window.__RINVA_BOOT__;
        });

        async function bootWith(interval: number) {
            const { defaultSettings } = await import('#lib/types/index.js');
            const settings = structuredClone(defaultSettings);
            settings.slideshow.interval = interval;
            window.__RINVA_BOOT__ = { file: null, warm: false, theme: 'dark', settings };
            settingsStore = (await import('./settings.svelte')).settingsStore;
        }

        async function fileWith(interval: number) {
            const { defaultSettings } = await import('#lib/types/index.js');
            const settings = structuredClone(defaultSettings);
            settings.slideshow.interval = interval;
            loadSettingsMock.mockResolvedValue(settings);
        }

        it('the first load() takes the payload and does not go to the backend', async () => {
            await bootWith(1111);
            await fileWith(2222);
            loadSettingsMock.mockClear();

            await settingsStore.load();

            expect(settingsStore.state.slideshow.interval).toBe(1111);
            expect(loadSettingsMock).not.toHaveBeenCalled();
        });

        it('the second load() reads the file: the payload is single-use', async () => {
            await bootWith(1111);
            await fileWith(2222);

            await settingsStore.load();
            await settingsStore.load();

            expect(settingsStore.state.slideshow.interval).toBe(2222);
        });

        // The window init script republishes the payload on `location.reload()`.
        it('the payload is not read after a page reload', async () => {
            await bootWith(1111);
            await fileWith(2222);
            await settingsStore.load();

            vi.resetModules();
            await bootWith(1111);
            await settingsStore.load();

            expect(settingsStore.state.slideshow.interval).toBe(2222);
        });
    });
});

describe('designer workspace color migration', () => {
    let settingsStore: (typeof import('./settings.svelte'))['settingsStore'];

    beforeEach(() => {
        vi.resetModules();
        loadSettingsMock.mockReset();
        vi.stubGlobal('matchMedia', () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {}
        }));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function loadWith(workspaceColor: string) {
        const { defaultSettings } = await import('#lib/types/index.js');
        const settings = structuredClone(defaultSettings);
        settings.version = '2';
        settings.designer.workspaceColor = workspaceColor;
        loadSettingsMock.mockResolvedValue(settings);
        settingsStore = (await import('./settings.svelte')).settingsStore;
        await settingsStore.load();
    }

    it('the previous default becomes black', async () => {
        await loadWith('#0A0A0C');

        expect(settingsStore.state.designer.workspaceColor).toBe('#000000');
    });

    it('a color chosen by the user is kept', async () => {
        await loadWith('#202830');

        expect(settingsStore.state.designer.workspaceColor).toBe('#202830');
    });
});

describe('panel item weight on load', () => {
    let settingsStore: (typeof import('./settings.svelte'))['settingsStore'];

    beforeEach(() => {
        vi.resetModules();
        loadSettingsMock.mockReset();
        vi.stubGlobal('matchMedia', () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {}
        }));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function loadWith(priorities: number[]) {
        const { defaultSettings } = await import('#lib/types/index.js');
        const settings = structuredClone(defaultSettings);
        settings.toolbar.right = ['zoomIn', 'zoomOut', 'zoomReset'].map((id, i) => ({
            id,
            visible: true,
            priority: priorities[i]
        }));
        loadSettingsMock.mockResolvedValue(settings);
        settingsStore = (await import('./settings.svelte')).settingsStore;
        await settingsStore.load();
    }

    it('keeps an integer weight of 0-100 and discards the rest', async () => {
        await loadWith([40, 140, 2.5]);

        expect(settingsStore.state.toolbar.right.map((item) => item.priority)).toEqual([
            40,
            undefined,
            undefined
        ]);
    });
});
