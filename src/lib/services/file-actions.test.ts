import { describe, it, expect, beforeEach, vi } from 'vitest';
import { besideCurrentImage } from './file-actions';

const gallery = vi.hoisted(() => ({
    currentImage: null as { path: string } | null,
    readOnly: false
}));

vi.mock('#lib/stores/gallery.svelte.js', () => ({ galleryStore: gallery }));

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
