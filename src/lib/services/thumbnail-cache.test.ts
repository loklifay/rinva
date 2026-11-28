import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    addToThumbnailCache,
    getThumbnailFromCache,
    getAnyThumbnailFromCache,
    removeFromThumbnailCache,
    clearThumbnailCache,
    retainThumbUrl,
    releaseThumbUrl,
    discardThumbUrl
} from './thumbnail-cache';

beforeEach(() => {
    clearThumbnailCache();
});

describe('blob url refcount', () => {
    it('revokes only after all owners release', () => {
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        retainThumbUrl('blob:x');
        retainThumbUrl('blob:x');
        releaseThumbUrl('blob:x');
        expect(revoke).not.toHaveBeenCalled();
        releaseThumbUrl('blob:x');
        expect(revoke).toHaveBeenCalledWith('blob:x');

        vi.unstubAllGlobals();
    });

    it('discards a url nobody shares', () => {
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        discardThumbUrl('blob:y');
        expect(revoke).toHaveBeenCalledWith('blob:y');

        vi.unstubAllGlobals();
    });

    it('discard respects other owners', () => {
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        retainThumbUrl('blob:shared');
        retainThumbUrl('blob:shared');
        discardThumbUrl('blob:shared');
        expect(revoke).not.toHaveBeenCalled();

        vi.unstubAllGlobals();
    });

    it('unbalanced release never revokes', () => {
        const revoke = vi.fn();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        retainThumbUrl('blob:z');
        releaseThumbUrl('blob:z');
        revoke.mockClear();

        releaseThumbUrl('blob:z');
        expect(revoke).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalled();

        warn.mockRestore();
        vi.unstubAllGlobals();
    });

    it('cache eviction releases its ref', () => {
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        addToThumbnailCache('/a.png', 'blob:a', 64);
        clearThumbnailCache();
        expect(revoke).toHaveBeenCalledWith('blob:a');

        vi.unstubAllGlobals();
    });

    it('ignores non-blob urls', () => {
        const revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });

        retainThumbUrl('data:image/jpeg;base64,xxx');
        releaseThumbUrl('data:image/jpeg;base64,xxx');
        expect(revoke).not.toHaveBeenCalled();

        vi.unstubAllGlobals();
    });
});

describe('addToThumbnailCache / getThumbnailFromCache', () => {
    it('stores and retrieves a thumbnail', () => {
        addToThumbnailCache('/img.png', 'data:image/png;base64,...');
        const result = getThumbnailFromCache('/img.png');
        expect(result).toBeDefined();
        expect(result!.data).toBe('data:image/png;base64,...');
    });

    it('returns undefined for missing key', () => {
        expect(getThumbnailFromCache('/missing.png')).toBeUndefined();
    });

    it('uses size in cache key', () => {
        addToThumbnailCache('/img.png', 'small', 64);
        addToThumbnailCache('/img.png', 'large', 256);

        expect(getThumbnailFromCache('/img.png', 64)!.data).toBe('small');
        expect(getThumbnailFromCache('/img.png', 256)!.data).toBe('large');
    });

    it('without size, cache key is just path', () => {
        addToThumbnailCache('/img.png', 'nosize');
        expect(getThumbnailFromCache('/img.png')!.data).toBe('nosize');
        expect(getThumbnailFromCache('/img.png', 64)).toBeUndefined();
    });

    it('evicts oldest entry when cache is full', () => {
        for (let i = 0; i < 600; i++) {
            addToThumbnailCache(`/img${i}.png`, `data${i}`);
        }

        addToThumbnailCache('/overflow.png', 'overflow');
        expect(getThumbnailFromCache('/img0.png')).toBeUndefined();
        expect(getThumbnailFromCache('/overflow.png')!.data).toBe('overflow');
    });

    it('promotes entry on read (LRU behavior)', () => {
        for (let i = 0; i < 600; i++) {
            addToThumbnailCache(`/img${i}.png`, `data${i}`);
        }

        getThumbnailFromCache('/img1.png');

        addToThumbnailCache('/new.png', 'new');
        expect(getThumbnailFromCache('/img1.png')).toBeDefined();
    });
});

describe('getAnyThumbnailFromCache / removeFromThumbnailCache', () => {
    it('prefers the sizeless entry, then the least recently used size', () => {
        addToThumbnailCache('/img.png', 'small', 64);
        addToThumbnailCache('/img.png', 'large', 256);
        getThumbnailFromCache('/img.png', 64);
        expect(getAnyThumbnailFromCache('/img.png')!.data).toBe('large');

        addToThumbnailCache('/img.png', 'nosize');
        expect(getAnyThumbnailFromCache('/img.png')!.data).toBe('nosize');
    });

    it('removes every size of the path and nothing else', () => {
        addToThumbnailCache('/img.png', 'nosize');
        addToThumbnailCache('/img.png', 'small', 64);
        addToThumbnailCache('/img.png.bak', 'other', 64);

        removeFromThumbnailCache('/img.png');

        expect(getAnyThumbnailFromCache('/img.png')).toBeUndefined();
        expect(getThumbnailFromCache('/img.png.bak', 64)!.data).toBe('other');
    });

    it('forgets sizes evicted from the cache', () => {
        addToThumbnailCache('/first.png', 'first', 64);
        for (let i = 0; i < 600; i++) {
            addToThumbnailCache(`/img${i}.png`, `data${i}`);
        }

        expect(getAnyThumbnailFromCache('/first.png')).toBeUndefined();
    });
});

describe('clearThumbnailCache', () => {
    it('removes all entries', () => {
        addToThumbnailCache('/a.png', 'a');
        addToThumbnailCache('/b.png', 'b');
        clearThumbnailCache();
        expect(getThumbnailFromCache('/a.png')).toBeUndefined();
        expect(getThumbnailFromCache('/b.png')).toBeUndefined();
    });
});
