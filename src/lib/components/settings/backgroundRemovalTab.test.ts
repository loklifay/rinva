import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { listen } from '@tauri-apps/api/event';
import BackgroundRemovalTab from './tabs/BackgroundRemovalTab.svelte';

// Before imports: `svelte/motion` queries matchMedia on load and jsdom lacks it.
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    class InertObserver {
        observe() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
});

vi.mock('#lib/i18n/index.js', () => {
    const readable = <T>(value: T) => ({
        subscribe: (cb: (v: T) => void) => {
            cb(value);
            return () => {};
        }
    });
    return { t: readable((key: string) => key), locale: readable('ru') };
});

vi.mock('#lib/stores/settings.svelte.js', async () => {
    const { defaultSettings } = await import('#lib/types/settings.js');
    return { settingsStore: { state: structuredClone(defaultSettings) } };
});

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }
}));

vi.mock('#lib/services/tauri/backgroundService.js', () => ({
    listAvailableModels: vi.fn().mockResolvedValue([]),
    listDownloadedModels: vi.fn().mockResolvedValue([]),
    getModelsDir: vi.fn().mockResolvedValue('C:\\models'),
    isLocalProcessingAvailable: vi.fn().mockResolvedValue(true),
    downloadModel: vi.fn(),
    deleteModel: vi.fn()
}));

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

describe('background removal tab', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    it('drops a download progress subscription that resolves after leaving the tab', async () => {
        const unlisten = vi.fn();
        let subscribed!: (fn: () => void) => void;
        vi.mocked(listen).mockReturnValueOnce(
            new Promise((resolve) => {
                subscribed = resolve;
            })
        );

        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(BackgroundRemovalTab, { target });
        flushSync();
        unmount(instance);
        instance = undefined;

        subscribed(unlisten);
        await vi.waitFor(() => {
            expect(unlisten).toHaveBeenCalledTimes(1);
        });
    });
});
