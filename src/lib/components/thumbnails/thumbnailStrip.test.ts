import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ThumbnailStrip from './ThumbnailStrip.svelte';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import type { ImageEntry } from '#lib/types/index.js';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

vi.mock('#lib/services/thumbnail-loader.js', async (original) => ({
    ...(await original<typeof import('#lib/services/thumbnail-loader.js')>()),
    requestThumbnails: (entries: { path: string }[], size: number, ready: ReadyCallback) => {
        requested.push(...entries.map(({ path }) => path));
        for (const { path } of entries) ready({ path, size, url: `data:${path}` });
    }
}));

type ReadyCallback = (delivery: { path: string; size: number; url: string }) => void;
const requested = vi.hoisted(() => [] as string[]);

const WIDTH = 880;
/** Tile side plus the gap. */
const STEP = 88;

function entry(index: number): ImageEntry {
    const name = `${String(index).padStart(3, '0')}.jpg`;
    return {
        path: `C:/photos/${name}`,
        name,
        extension: 'jpg',
        size: 1,
        modified: 1,
        created: 1,
        isRaw: false,
        isArchive: false
    };
}

const images = Array.from({ length: 200 }, (_, index) => entry(index));

function centered(index: number): number {
    return index * STEP - WIDTH / 2 + STEP / 2;
}

describe('thumbnail strip position', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let scrolls: ScrollToOptions[] = [];

    beforeEach(() => {
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe() {}
                disconnect() {}
            }
        );
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH);
        scrolls = [];
        Element.prototype.scrollTo = function (this: Element, options?: unknown) {
            scrolls.push(options as ScrollToOptions);
            this.scrollLeft = (options as ScrollToOptions).left ?? 0;
        } as typeof Element.prototype.scrollTo;
        settingsStore.state.appearance.thumbnailSize = STEP - 8;
        settingsStore.state.behavior.thumbnailInteraction = 'scroll';
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = images;
        galleryStore.state.currentIndex = 100;
        galleryStore.state.pendingPath = null;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        galleryStore.state.currentIndex = 0;
        galleryStore.state.pendingPath = null;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function render() {
        instance = mount(ThumbnailStrip, { target });
        flushSync();
    }

    function strip(): HTMLElement {
        const element = target.querySelector<HTMLElement>('.thumbnail-strip');
        if (!element) throw new Error('no strip');
        return element;
    }

    it('opens at the current file and renders its tile at once', () => {
        render();

        expect(scrolls).toEqual([{ left: centered(100), behavior: 'auto' }]);
        const offsets = [...target.querySelectorAll<HTMLElement>('.thumbnail-wrapper')].map(
            (tile) => tile.style.left
        );
        expect(offsets).toContain(`${12 + 100 * STEP}px`);
    });

    it('moves to the opened file when its entry arrives', () => {
        galleryStore.state.pendingPath = images[100].path;
        render();
        expect(target.querySelector('.thumbnail-wrapper')).toBeNull();

        galleryStore.state.pendingPath = null;
        flushSync();

        expect(strip().scrollLeft).toBe(centered(100));
    });

    it('stays on the file when the final order moves it', () => {
        galleryStore.state.images = [images[100], ...images.slice(0, 50)];
        galleryStore.state.currentIndex = 0;
        render();

        galleryStore.state.images = images;
        galleryStore.state.currentIndex = 100;
        flushSync();

        expect(scrolls.at(-1)).toEqual({ left: centered(100), behavior: 'auto' });
    });

    it('a list change does not undo a scroll by hand', () => {
        render();
        strip().dispatchEvent(new WheelEvent('wheel', { deltaY: 3000, cancelable: true }));
        const scrolled = strip().scrollLeft;

        galleryStore.state.images = images.slice(1);
        galleryStore.state.currentIndex = 99;
        flushSync();

        expect(strip().scrollLeft).toBe(scrolled);
    });

    it('only the tile of a file rewritten within the same second asks for a new thumbnail', () => {
        render();
        requested.length = 0;

        galleryStore.state.images = images.map((image, index) =>
            index === 100 ? { ...image } : image
        );
        flushSync();

        expect(requested).toEqual([images[100].path]);
    });

    it('a step scrolls smoothly', () => {
        render();
        galleryStore.next();
        flushSync();

        expect(scrolls.at(-1)).toEqual({ left: centered(101), behavior: 'smooth' });
    });

    it('a jump to a file out of view moves to it', () => {
        render();
        galleryStore.goToPath(images[20].path);
        flushSync();

        expect(strip().scrollLeft).toBe(centered(20));
    });

    it('a jump to a visible tile keeps the strip still', () => {
        render();
        galleryStore.goToPath(images[103].path);
        flushSync();

        expect(strip().scrollLeft).toBe(centered(100));
    });
});
