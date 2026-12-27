import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import {
    besideCurrentImage,
    copyFilesWithToast,
    copyImageWithToast,
    cutFilesWithToast
} from './file-actions';
import { dismissToast, getToasts } from '#lib/stores/toast.svelte.js';

const gallery = vi.hoisted(() => ({
    currentImage: null as { path: string } | null,
    readOnly: false
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

vi.mock('#lib/stores/gallery.svelte.js', () => ({ galleryStore: gallery }));

vi.mock('#lib/stores/settings.svelte.js', () => ({
    settingsStore: {
        state: {
            behavior: {
                loopGallery: true,
                anonymizeCopyName: true,
                copyFormat: 'webp',
                copyWebpQuality: 75,
                copyWebpFormats: ['png'],
                copyWebpOnlySmaller: false,
                cutWithSidecars: false
            }
        }
    }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

describe('save dialog suggestion', () => {
    beforeEach(() => {
        gallery.currentImage = { path: 'Y:\\Images\\photo.jpg' };
        gallery.readOnly = false;
    });

    it('opens the dialog in the folder of the original', () => {
        expect(besideCurrentImage('photo_800x600.jpg')).toBe('Y:\\Images\\photo_800x600.jpg');
    });

    it('leaves a cache copy to the last folder of the dialog', () => {
        gallery.currentImage = { path: 'C:\\cache\\archive\\photo.jpg' };
        gallery.readOnly = true;

        expect(besideCurrentImage('photo.png')).toBe('photo.png');
    });
});

describe('clipboard commands', () => {
    beforeEach(() => {
        vi.mocked(invoke).mockReset();
        for (const { id } of getToasts()) dismissToast(id);
    });

    it.each([
        [
            'copy_image_to_clipboard',
            () => copyImageWithToast('D:/photo.png'),
            { path: 'D:/photo.png' }
        ],
        [
            'copy_files_to_clipboard',
            () => copyFilesWithToast(['D:/photo.png', 'D:/other.png']),
            { paths: ['D:/photo.png', 'D:/other.png'] }
        ]
    ])('%s gets the copy settings from the store', async (command, copy, files) => {
        await copy();

        expect(invoke).toHaveBeenCalledWith(command, {
            ...files,
            settings: {
                anonymizeCopyName: true,
                copyFormat: 'webp',
                copyWebpQuality: 75,
                copyWebpFormats: ['png'],
                copyWebpOnlySmaller: false
            }
        });
    });

    it('a long copy is announced until it ends', async () => {
        vi.useFakeTimers();
        const shown = () =>
            getToasts()
                .filter((toast) => !toast.dismissing)
                .map((toast) => toast.message);
        try {
            let finish: () => void = () => {};
            vi.mocked(invoke).mockReturnValueOnce(new Promise<void>((done) => (finish = done)));
            const copying = copyFilesWithToast(['D:/photo.png']);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(shown()).toEqual(['toast.copyingFiles']);

            finish();
            await copying;

            expect(shown()).toEqual(['toast.copiedFilesToClipboard']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a cut takes the sidecars as the store says at that moment', async () => {
        await cutFilesWithToast(['D:/photo.png']);
        settingsStore.state.behavior.cutWithSidecars = true;
        await cutFilesWithToast(['D:/photo.png']);

        expect(vi.mocked(invoke).mock.calls).toEqual([
            ['cut_files_to_clipboard', { paths: ['D:/photo.png'], withSidecars: false }],
            ['cut_files_to_clipboard', { paths: ['D:/photo.png'], withSidecars: true }]
        ]);
    });
});
