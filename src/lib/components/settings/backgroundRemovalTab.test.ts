import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import {
    deleteModel,
    downloadModel,
    readModelsFolder
} from '#lib/services/tauri/backgroundService.js';
import { cancelBatch } from '#lib/services/batch-cancel.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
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
    return {
        settingsStore: {
            state: structuredClone(defaultSettings),
            addBackgroundRemovalDownloadedModel: vi.fn(),
            removeBackgroundRemovalDownloadedModel: vi.fn(),
            updateBackgroundRemoval: vi.fn(),
            flush: vi.fn().mockResolvedValue(true),
            onReplaced: () => () => {}
        }
    };
});

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }
}));

const { modelsFolder } = vi.hoisted(() => ({
    modelsFolder: (directory: string, downloaded: boolean) => ({
        directory,
        catalog: [
            {
                id: 'u2net',
                name: 'U2Net',
                sizeBytes: 1,
                downloadUrl: '',
                description: '',
                downloaded,
                localPath: downloaded ? `${directory}\\u2net.onnx` : null
            }
        ],
        downloaded: []
    })
}));

vi.mock('#lib/services/tauri/backgroundService.js', () => ({
    readModelsFolder: vi.fn().mockResolvedValue(modelsFolder('C:\\models', false)),
    isLocalProcessingAvailable: vi.fn().mockResolvedValue(true),
    downloadModel: vi.fn(),
    deleteModel: vi.fn()
}));

vi.mock('#lib/services/batch-cancel.js', () => ({
    nextBatchId: () => 7,
    cancelBatch: vi.fn()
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

    function mountTab(): HTMLElement {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(BackgroundRemovalTab, { target });
        flushSync();
        return target;
    }

    it('keeps the progress and cancel of a download after the tab is reopened', async () => {
        let progress!: (event: { payload: { modelId: string; progress: number } }) => void;
        vi.mocked(listen).mockImplementation(async (_event, handler) => {
            progress = handler as typeof progress;
            return () => {};
        });
        let finish!: (path: string) => void;
        vi.mocked(downloadModel).mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            })
        );

        let target = mountTab();
        const download = await vi.waitFor(() => {
            const button = target.querySelector<HTMLButtonElement>(
                'button[title="settings.bgRemovalDownload"]'
            );
            expect(button).not.toBeNull();
            return button!;
        });
        download.click();
        await vi.waitFor(() => expect(downloadModel).toHaveBeenCalledWith(7, 'u2net'));
        progress({ payload: { modelId: 'u2net', progress: 40 } });

        unmount(instance!);
        instance = undefined;
        document.body.innerHTML = '';
        target = mountTab();

        const bar = await vi.waitFor(() => {
            const element = target.querySelector('[role="progressbar"]');
            expect(element?.getAttribute('aria-valuenow')).toBe('40');
            return element!;
        });
        bar.parentElement!.querySelector('button')!.click();
        expect(cancelBatch).toHaveBeenCalledWith(7);

        const loads = vi.mocked(readModelsFolder).mock.calls.length;
        finish('C:\\models\\u2net.onnx');
        await vi.waitFor(() => {
            expect(target.querySelector('[role="progressbar"]')).toBeNull();
            expect(readModelsFolder).toHaveBeenCalledTimes(loads + 1);
        });
    });

    it('a folder that was not saved leaves the list and the choice on the previous one', async () => {
        vi.mocked(readModelsFolder).mockResolvedValue(modelsFolder('C:\\old', true));
        vi.mocked(open).mockResolvedValue('D:\\new');
        let finishSaving!: (saved: boolean) => void;
        vi.mocked(settingsStore.flush).mockReturnValueOnce(
            new Promise((resolve) => (finishSaving = resolve))
        );
        const target = mountTab();
        const button = (title: string) =>
            target.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
        await vi.waitFor(() =>
            expect(button('settings.bgRemovalDeleteModel')?.disabled).toBe(false)
        );

        button('settings.bgRemovalChangeDir')!.click();
        await vi.waitFor(() =>
            expect(button('settings.bgRemovalDeleteModel')?.disabled).toBe(true)
        );
        expect(settingsStore.updateBackgroundRemoval).toHaveBeenLastCalledWith({
            modelsDirectory: 'D:\\new'
        });
        button('settings.bgRemovalDeleteModel')!.click();
        finishSaving(false);
        await vi.waitFor(() =>
            expect(button('settings.bgRemovalDeleteModel')?.disabled).toBe(false)
        );

        expect(deleteModel).not.toHaveBeenCalled();
        expect(settingsStore.updateBackgroundRemoval).toHaveBeenLastCalledWith({
            modelsDirectory: null
        });
        expect(target.textContent).toContain('C:\\old');
        expect(target.textContent).not.toContain('D:\\new');
    });
});
