import { describe, it, expect, beforeEach, vi } from 'vitest';
import { galleryCache } from './galleryCache.svelte';

const retained: string[] = [];
const released: string[] = [];

vi.mock('#lib/services/thumbnail-cache.js', () => ({
    retainThumbUrl: (url: string) => retained.push(url),
    releaseThumbUrl: (url: string) => released.push(url)
}));

describe('gallery tile previews', () => {
    beforeEach(() => {
        galleryCache.clear();
        retained.length = 0;
        released.length = 0;
    });

    it('the same Blob under a new size only changes the size mark', () => {
        galleryCache.deliver('D:\\a.jpg', 'blob:a', 256);
        galleryCache.deliver('D:\\a.jpg', 'blob:a', 512);

        expect(retained).toEqual(['blob:a']);
        expect(released).toEqual([]);
        expect(galleryCache.isDelivered('D:\\a.jpg', 512)).toBe(true);
        expect(galleryCache.isDelivered('D:\\a.jpg', 256)).toBe(false);
    });

    it('changing the folder releases previews and forgets their sizes', () => {
        galleryCache.useDirectory('D:\\one');
        galleryCache.deliver('D:\\one\\a.jpg', 'blob:a', 256);

        galleryCache.useDirectory('D:\\two');

        expect(released).toEqual(['blob:a']);
        expect(galleryCache.isDelivered('D:\\one\\a.jpg', 256)).toBe(false);
    });

    it('an invisible tile is evicted and has to be requested again', () => {
        galleryCache.deliver('D:\\hidden.jpg', 'blob:hidden', 256);
        galleryCache.deliver('D:\\shown.jpg', 'blob:shown', 256);

        galleryCache.capThumbnails(new Set(['D:\\shown.jpg']), 1);

        expect(released).toEqual(['blob:hidden']);
        expect(galleryCache.isDelivered('D:\\hidden.jpg', 256)).toBe(false);
        expect(galleryCache.isDelivered('D:\\shown.jpg', 256)).toBe(true);
    });
});

describe('collapsed groups', () => {
    beforeEach(() => {
        galleryCache.clear();
    });

    it('are remembered separately for each grouping mode', () => {
        galleryCache.setGroupsCollapsed('date', ['today', 'yesterday'], true);
        galleryCache.setGroupsCollapsed('name', ['A'], true);
        galleryCache.setGroupsCollapsed('date', ['today'], false);

        expect([...galleryCache.collapsedGroups('date')]).toEqual(['yesterday']);
        expect([...galleryCache.collapsedGroups('name')]).toEqual(['A']);
    });

    it('changing the folder expands everything', () => {
        galleryCache.useDirectory('D:\\one');
        galleryCache.setGroupsCollapsed('date', ['today'], true);

        galleryCache.useDirectory('D:\\two');

        expect(galleryCache.collapsedGroups('date').size).toBe(0);
    });
});
