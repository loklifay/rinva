import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { destinationRevision, loadImage } from '#lib/services/tauri/index.js';
import { deleteToTrash, restoreDeleted } from '#lib/services/trash.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { historyStore } from '#lib/stores/history.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import type { ImageEntry } from '#lib/types/index.js';
import { deleteShownImage } from './delete-shown';

vi.mock('#lib/services/tauri/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#lib/services/tauri/index.js')>()),
    destinationRevision: vi.fn(),
    loadImage: vi.fn()
}));

vi.mock('#lib/services/trash.js', () => ({ deleteToTrash: vi.fn(), restoreDeleted: vi.fn() }));

vi.mock('#lib/services/batch-cancel.js', () => ({ nextBatchId: () => 1, cancelBatch: vi.fn() }));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: { subscribe: () => () => {} }
}));

const [A, B, C] = ['C:\\photos\\a.png', 'C:\\photos\\b.png', 'C:\\photos\\c.png'];

function entry(path: string): ImageEntry {
    return {
        path,
        name: path.slice(path.lastIndexOf('\\') + 1),
        extension: 'png',
        size: 1,
        modified: 1,
        created: 1,
        isRaw: false,
        isArchive: false
    };
}

function frameOf(path: string) {
    return {
        data: `asset:${path}`,
        width: 4,
        height: 2,
        format: 'png',
        vector: false,
        revision: `shown:${path}`
    };
}

function deleted() {
    return vi
        .mocked(deleteToTrash)
        .mock.calls.map(([path, options]) => [path, options?.expected ?? null]);
}

describe('deleting the shown image', () => {
    const onBusy = vi.fn();

    beforeEach(async () => {
        vi.mocked(loadImage)
            .mockReset()
            .mockImplementation(async (path) => frameOf(path));
        vi.mocked(destinationRevision)
            .mockReset()
            .mockImplementation(async (path) => `disk:${path}`);
        vi.mocked(deleteToTrash)
            .mockReset()
            .mockImplementation(async (path) => ({
                originalPath: path,
                name: path,
                thumbnail: '',
                startedAt: 1,
                deletedAt: 1,
                size: 1,
                revision: null
            }));
        vi.mocked(restoreDeleted).mockReset();
        onBusy.mockReset();
        galleryStore.state.images = [A, B, C].map(entry);
        galleryStore.state.currentIndex = 0;
        await imageStore.load(A);
    });

    afterEach(() => {
        historyStore.clear();
        imageStore.clear();
        for (const path of [A, B, C]) imageStore.invalidateCache(path);
        galleryStore.state.images = [];
    });

    it('deletes only the version on screen and shows the next file', async () => {
        await deleteShownImage(onBusy);

        expect(deleted()).toEqual([[A, `shown:${A}`]]);
        expect(imageStore.shows(B)).toBe(true);
        expect(onBusy.mock.calls).toEqual([[true], [false]]);
    });

    it('a selected file whose frame is still loading is not deleted', async () => {
        vi.mocked(loadImage).mockReturnValue(new Promise(() => {}));
        galleryStore.state.currentIndex = 1;
        void imageStore.load(B);

        await deleteShownImage(onBusy);

        expect(deleted()).toEqual([]);
        expect(onBusy).not.toHaveBeenCalled();
    });

    it('a second request while one runs does nothing', async () => {
        await Promise.all([deleteShownImage(onBusy), deleteShownImage(onBusy)]);

        expect(deleted()).toEqual([[A, `shown:${A}`]]);
    });

    it('a file that failed to load is deleted in the version on the disk', async () => {
        vi.mocked(loadImage).mockRejectedValue(new Error('damaged'));
        galleryStore.state.currentIndex = 1;
        await imageStore.load(B);

        await deleteShownImage(onBusy);

        expect(deleted()).toEqual([[B, `disk:${B}`]]);
    });

    it('a refused delete rereads the changed file', async () => {
        vi.mocked(deleteToTrash).mockRejectedValueOnce({
            code: 'file.outdated',
            params: { name: 'a.png' },
            detail: 'outdated'
        });
        vi.mocked(loadImage).mockClear();

        await deleteShownImage(onBusy);

        expect(vi.mocked(loadImage).mock.calls.map(([path]) => path)).toEqual([A]);
        expect(galleryStore.currentImage?.path).toBe(A);
    });

    it('redo takes the restored version and refuses an unknown one', async () => {
        await deleteShownImage(onBusy);
        vi.mocked(restoreDeleted).mockResolvedValueOnce('restored').mockResolvedValueOnce(null);

        await historyStore.undo();
        expect(await historyStore.redo()).toBe(true);
        await historyStore.undo();
        expect(await historyStore.redo()).toBe(false);

        expect(deleted()).toEqual([
            [A, `shown:${A}`],
            [A, 'restored']
        ]);
    });
});
