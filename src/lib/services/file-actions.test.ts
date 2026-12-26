import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import {
    besideCurrentImage,
    copyFileWithToast,
    copyImageWithToast,
    cutFilesWithToast
} from './file-actions';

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
    beforeEach(() => vi.mocked(invoke).mockReset());

    it.each([
        ['copy_image_to_clipboard', copyImageWithToast],
        ['copy_file_to_clipboard', copyFileWithToast]
    ])('%s gets the copy settings from the store', async (command, copy) => {
        await copy('D:/photo.png');

        expect(invoke).toHaveBeenCalledWith(command, {
            path: 'D:/photo.png',
            settings: {
                anonymizeCopyName: true,
                copyFormat: 'webp',
                copyWebpQuality: 75,
                copyWebpFormats: ['png'],
                copyWebpOnlySmaller: false
            }
        });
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
