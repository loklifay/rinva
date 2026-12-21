import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ModalManager from './ModalManager.svelte';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { overlayStore } from '#lib/stores/overlay.svelte.js';
import type { ImageEntry } from '#lib/types/index.js';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    loadImage: async (path: string) => ({
        data: `asset:${path}`,
        width: 10,
        height: 10,
        format: 'jpg'
    })
}));

vi.mock('./CompareView.svelte', () => import('./modalWindow.fixture.svelte'));
vi.mock('./PrintDialog.svelte', () => import('./modalWindow.fixture.svelte'));
vi.mock('#lib/components/slideshow/Slideshow.svelte', () => import('./modalWindow.fixture.svelte'));

function entry(path: string): ImageEntry {
    return {
        path,
        name: path.split('/').at(-1) ?? path,
        extension: 'jpg',
        size: 1,
        modified: 1,
        created: 1,
        isRaw: false,
        isArchive: false
    };
}

describe('viewer windows', () => {
    const a = 'C:/photos/a.jpg';
    const b = 'C:/photos/b.jpg';
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        galleryStore.state.images = [entry(a), entry(b)];
        galleryStore.state.currentIndex = 0;
        instance = mount(ModalManager, {
            target,
            props: { batchSelectedPaths: [], printPaths: [], onCloseDesigner: () => {} }
        });
        flushSync();
    });

    afterEach(() => {
        for (const layer of [...overlayStore.layers]) overlayStore.set(layer, false);
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        galleryStore.state.images = [];
        imageStore.clear();
    });

    function shown(): string | null | undefined {
        return target.querySelector('.window-stub')?.textContent;
    }

    async function open(layer: string) {
        overlayStore.set(layer, true);
        await vi.waitFor(() => {
            flushSync();
            expect(shown()).toBeDefined();
        });
    }

    it('the comparison keeps the file it opened on when the gallery selects another', async () => {
        await imageStore.load(a);
        await open('compare');

        galleryStore.removeImage(a);
        await imageStore.load(b);
        flushSync();

        expect(shown()).toBe(`${a}|asset:${a}`);
    });

    it('the comparison does not open on a frame of another file', () => {
        overlayStore.set('compare', true);
        flushSync();

        expect(overlayStore.anyOpen).toBe(false);
    });

    it.each(['slideshow', 'compare', 'print'])(
        'the last file going away closes %s for good',
        async (layer) => {
            galleryStore.state.images = [entry(a)];
            await imageStore.load(a);
            await open(layer);

            galleryStore.removeImage(a);
            flushSync();
            expect(overlayStore.anyOpen).toBe(false);

            galleryStore.state.images = [entry(b)];
            flushSync();
            expect(shown()).toBeUndefined();
        }
    );
});
