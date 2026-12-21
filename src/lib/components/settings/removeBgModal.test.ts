import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import {
    previewRemoveBackground,
    releaseRemovedBackground,
    removeBackground
} from '#lib/services/tauri/backgroundService.js';
import { cancelBatch } from '#lib/services/batch-cancel.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import type { BackgroundRemovalProvider } from '#lib/types/settings.js';
import RemoveBgModal from './RemoveBgModal.svelte';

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
            flush: vi.fn().mockResolvedValue(true)
        }
    };
});

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }
}));

vi.mock('#lib/stores/image.svelte.js', () => ({
    imageStore: {
        state: { data: 'photo.jpg', path: 'C:/photo.jpg', format: 'jpeg' },
        shows: (path: string) => path === 'C:/photo.jpg'
    }
}));

vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: { currentImage: { path: 'C:/photo.jpg', name: 'photo.jpg' } }
}));

vi.mock('#lib/services/file-actions.js', () => ({ besideCurrentImage: (name: string) => name }));

vi.mock('#lib/services/file-transfer.svelte.js', () => ({
    chooseSaveTarget: vi.fn(async () => ({ path: 'C:/photo_nobg.png', existing: 'refuse' })),
    writeResolvingConflict: vi.fn(
        async (
            _source: string,
            destination: { path: string; existing: string },
            write: (target: string, existing: string) => Promise<unknown>
        ) => {
            await write(destination.path, destination.existing);
            return destination.path;
        }
    )
}));

vi.mock('#lib/services/tauri/backgroundService.js', () => ({
    readModelsFolder: vi.fn().mockResolvedValue({
        directory: 'C:/models',
        catalog: [],
        downloaded: [{ id: 'u2net', name: 'U2Net', localPath: 'C:/models/u2net.onnx' }]
    }),
    isLocalProcessingAvailable: vi.fn().mockResolvedValue(true),
    previewRemoveBackground: vi.fn(),
    removeBackground: vi.fn(),
    releaseRemovedBackground: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/services/batch-cancel.js', () => ({
    nextBatchId: () => 7,
    cancelBatch: vi.fn()
}));

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const PREVIEW = { data: 'preview.png', revision: '1.2.3.4' };

describe('background removal dialog', () => {
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        settingsStore.state.backgroundRemoval.removeBgApiKey = 'cipher';
        settingsStore.state.backgroundRemoval.carvePhotosApiKey = 'cipher';
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        vi.clearAllMocks();
    });

    function button(label: string, scope = '.modal-footer'): HTMLButtonElement | undefined {
        return [...document.body.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find(
            (candidate) => candidate.textContent?.trim() === label
        );
    }

    async function enabled(label: string): Promise<HTMLButtonElement> {
        return vi.waitFor(() => {
            flushSync();
            const found = button(label);
            expect(found?.disabled).toBe(false);
            return found!;
        });
    }

    function open(provider: BackgroundRemovalProvider) {
        settingsStore.state.backgroundRemoval.provider = provider;
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(RemoveBgModal, { target, props: { open: true } });
        flushSync();
    }

    it.each(['local', 'remove-bg', 'carve-photos'] as const)(
        'offers to cancel the whole preview and the whole save with %s',
        async (provider) => {
            vi.mocked(previewRemoveBackground).mockReturnValue(new Promise(() => {}));
            open(provider);
            (await enabled('removeBg.apply')).click();
            await vi.waitFor(() => expect(previewRemoveBackground).toHaveBeenCalled());
            flushSync();
            button('common.cancel', '.processing-overlay')!.click();
            expect(cancelBatch).toHaveBeenCalledWith(7);

            unmount(instance!);
            vi.mocked(previewRemoveBackground).mockResolvedValue(PREVIEW);
            vi.mocked(removeBackground).mockReturnValue(new Promise(() => {}));
            open(provider);
            (await enabled('removeBg.apply')).click();
            (await enabled('removeBg.saveAs')).click();
            await vi.waitFor(() => expect(removeBackground).toHaveBeenCalled());
            flushSync();
            button('common.cancel', '.processing-overlay')!.click();
            expect(cancelBatch).toHaveBeenCalledTimes(2);
        }
    );

    it('sends nothing to a cloud provider while its key is not in the settings file', async () => {
        vi.mocked(previewRemoveBackground).mockResolvedValue(PREVIEW);
        vi.mocked(settingsStore.flush).mockResolvedValueOnce(false);
        open('remove-bg');

        (await enabled('removeBg.apply')).click();
        const retry = await enabled('removeBg.apply');
        expect(document.body.textContent).toContain('toast.settingsSaveFailed');
        expect(previewRemoveBackground).not.toHaveBeenCalled();

        retry.click();
        await enabled('removeBg.saveAs');
        expect(previewRemoveBackground).toHaveBeenCalledTimes(1);
    });

    it('asks for a new preview when the source changed after the shown one', async () => {
        vi.mocked(previewRemoveBackground).mockResolvedValue(PREVIEW);
        vi.mocked(removeBackground).mockRejectedValue({
            code: 'file.changed',
            params: { name: 'photo.jpg' },
            detail: 'changed'
        });
        open('remove-bg');
        (await enabled('removeBg.apply')).click();

        (await enabled('removeBg.saveAs')).click();

        await enabled('removeBg.apply');
        expect(button('removeBg.saveAs')).toBeUndefined();
        expect(removeBackground).toHaveBeenCalledWith(
            expect.objectContaining({
                previewed: PREVIEW.revision,
                outputPath: 'C:/photo_nobg.png'
            })
        );
        expect(releaseRemovedBackground).toHaveBeenCalledWith(7);
    });
});
