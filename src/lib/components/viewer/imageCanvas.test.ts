import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ImageCanvas from './ImageCanvas.svelte';
import { displayedRect } from './viewportMapping';
import { imageStore } from '#lib/stores/image.svelte.js';

// jsdom lacks matchMedia, which `svelte/motion` queries on load, and ResizeObserver.
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    class InertObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
});

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: {
        subscribe: (cb: (v: string) => void) => {
            cb('en');
            return () => {};
        }
    }
}));

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    loadImage: async (path: string) => {
        if (path.includes('unreadable')) throw new Error('decode failed');
        return { data: `asset:${path}`, width: 2000, height: 500, format: 'jpg' };
    }
}));

describe('image canvas', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(async () => {
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
            new DOMRect(0, 0, 500, 500)
        );
        target = document.createElement('div');
        document.body.append(target);
        await imageStore.load('C:/photos/panorama.jpg');
        instance = mount(ImageCanvas, { target });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        imageStore.clear();
        imageStore.setFitMode('contain');
        vi.restoreAllMocks();
    });

    function frame(): HTMLImageElement {
        return target.querySelector('.image') as HTMLImageElement;
    }

    it('"cover" lays out the whole frame, so a pan reaches the edge the tools compute', () => {
        imageStore.setFitMode('cover');
        flushSync();
        imageStore.setPan(500, 0);
        flushSync();

        const expected = displayedRect({
            imageWidth: 2000,
            imageHeight: 500,
            containerWidth: 500,
            containerHeight: 500,
            containerLeft: 0,
            containerTop: 0,
            fitMode: 'cover',
            zoom: 1,
            panX: 500,
            panY: 0
        });
        expect(frame().style.width).toBe(`${expected?.width}px`);
        expect(frame().style.height).toBe(`${expected?.height}px`);
        expect(frame().style.transform).toMatch(/^translate\(500px\b.*scale\(1\)$/);
    });

    it('the frame warmed at launch is released once the viewer has its own', () => {
        window.__RINVA_WARM__ = new Image();

        frame().dispatchEvent(new Event('load'));

        expect(window.__RINVA_WARM__).toBeUndefined();
    });

    it('the frame warmed at launch is released when its file fails to load', async () => {
        window.__RINVA_WARM__ = new Image();

        await imageStore.load('C:/photos/unreadable.png');
        flushSync();

        expect(window.__RINVA_WARM__).toBeUndefined();
    });

    it('other modes leave the size of a raster to CSS', () => {
        expect(frame().style.width).toBe('');
        expect(frame().classList.contains('sized')).toBe(false);
    });
});
