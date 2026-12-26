import { describe, it, expect, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PrintItem } from '#lib/services/tauri/index.js';
import { overlayStore } from '#lib/stores/overlay.svelte.js';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

vi.mock('#lib/stores/gallery.svelte.js', () => {
    const state = $state({ images: [], current: 'C:/a.png' });
    return {
        galleryStore: {
            state,
            get currentImage() {
                return { path: state.current };
            }
        }
    };
});

vi.mock('#lib/stores/image.svelte.js', () => {
    const state = $state({
        path: 'C:/a.png',
        data: 'blob:a',
        width: 300,
        height: 200,
        rotation: 90,
        flipHorizontal: false,
        flipVertical: false,
        inverted: false,
        frameIndex: 0
    });
    return {
        imageStore: {
            state,
            shownRevision: '1.2.3.4',
            shownTransform: {
                rotation: 90,
                flipHorizontal: false,
                flipVertical: false,
                inverted: false
            },
            shows: (path: string) => state.path === path
        }
    };
});

vi.mock('#lib/stores/designerSession.svelte.js', () => ({ designerSession: { source: null } }));
vi.mock('#lib/services/action-batch.svelte.js', () => ({ actionBatchRequest: { paths: [] } }));

interface PrintProps {
    items: PrintItem[];
    previewData: string | null;
    imageWidth: number;
}

let dialog: PrintProps | null = null;
vi.mock('#lib/components/viewer/PrintDialog.svelte', () => ({
    default: (_anchor: unknown, props: PrintProps) => {
        dialog = props;
    }
}));

const { default: ModalManager } = await import('./ModalManager.svelte');
const { galleryStore } = await import('#lib/stores/gallery.svelte.js');
const { imageStore } = await import('#lib/stores/image.svelte.js');

describe('print job', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        overlayStore.set('print', false);
        if (instance) unmount(instance);
        instance = undefined;
        dialog = null;
        document.body.innerHTML = '';
    });

    function show(path: string) {
        (galleryStore.state as unknown as { current: string }).current = path;
        Object.assign(imageStore.state, { path, data: `blob:${path}`, rotation: 0 });
        Object.assign(imageStore.shownTransform, { rotation: 0 });
        flushSync();
    }

    async function openPrint(printPaths: string[] = []) {
        instance = mount(ModalManager, {
            target: document.body,
            props: { batchSelectedPaths: [], printPaths, onCloseDesigner: () => {} }
        });
        overlayStore.set('print', true);
        flushSync();
        await vi.waitFor(() => expect(dialog).not.toBeNull());
    }

    it('is the frame on screen while the next turn is on its way', async () => {
        imageStore.state.rotation = 180;

        await openPrint();

        expect(dialog?.items).toMatchObject([{ path: 'C:/a.png', rotation: 90 }]);
        imageStore.state.rotation = 90;
    });

    it('names the version of the open image, but not of a gallery selection', async () => {
        await openPrint();
        expect(dialog?.items).toMatchObject([{ path: 'C:/a.png', revision: '1.2.3.4' }]);

        overlayStore.set('print', false);
        if (instance) unmount(instance);
        dialog = null;
        await openPrint(['C:/a.png', 'C:/b.png']);

        expect(dialog).not.toBeNull();
        expect((dialog as PrintProps | null)?.items).toEqual([
            { path: 'C:/a.png' },
            { path: 'C:/b.png' }
        ]);
    });

    it('stays the image the dialog was opened for when the viewer moves to another', async () => {
        await openPrint();

        show('C:/b.png');

        expect(dialog?.items).toMatchObject([{ path: 'C:/a.png', rotation: 90 }]);
        expect(dialog?.previewData).toBe('blob:a');

        overlayStore.set('print', false);
        flushSync();
        overlayStore.set('print', true);
        flushSync();

        expect(dialog?.items).toMatchObject([{ path: 'C:/b.png', rotation: 0 }]);
        expect(dialog?.previewData).toBe('blob:C:/b.png');
    });
});
