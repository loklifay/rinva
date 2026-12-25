import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { destinationRevision, loadImage, saveImageAs } from '#lib/services/tauri/index.js';
import { confirmStore } from '#lib/stores/confirm.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { saveShownView } from './save-shown-view';

vi.mock('#lib/services/tauri/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#lib/services/tauri/index.js')>()),
    destinationRevision: vi.fn(),
    loadImage: vi.fn(),
    saveImageAs: vi.fn()
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

vi.mock('#lib/services/batch-cancel.js', () => ({ nextBatchId: () => 1, cancelBatch: vi.fn() }));

const PATH = 'C:\\photos\\a.png';
const VIEW = {
    rotation: 90,
    flipHorizontal: false,
    flipVertical: false,
    inverted: false,
    frameIndex: 0
};
const CHANGED = {
    code: 'file.exists',
    params: { name: 'a.png', revision: '1.2.3.5' },
    detail: 'taken'
};

function shownWith(revision: string | null) {
    vi.mocked(loadImage).mockResolvedValue({
        data: 'asset:a',
        width: 4,
        height: 2,
        format: 'png',
        vector: false,
        revision
    });
    return imageStore.load(PATH);
}

/** What each write was allowed to replace. */
function replaced() {
    return vi.mocked(saveImageAs).mock.calls.map(([, , existing]) => existing);
}

describe('saving the shown view over its file', () => {
    beforeEach(() => {
        vi.mocked(saveImageAs).mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        while (confirmStore.current) confirmStore.settle(false);
        imageStore.clear();
        imageStore.invalidateCache(PATH);
    });

    it('replaces only the version the frame was read from', async () => {
        await shownWith('1.2.3.4');

        expect(await saveShownView(PATH, VIEW)).toBe(true);

        expect(replaced()).toEqual([{ replace: '1.2.3.4' }]);
        expect(confirmStore.current).toBeNull();
    });

    it('a file changed since asks, and the view goes to the new version on consent', async () => {
        await shownWith('1.2.3.4');
        vi.mocked(saveImageAs).mockRejectedValueOnce(CHANGED);

        const saving = saveShownView(PATH, VIEW);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        expect(saveImageAs).toHaveBeenCalledTimes(1);
        confirmStore.settle(true);

        expect(await saving).toBe(true);
        expect(replaced()).toEqual([{ replace: '1.2.3.4' }, { replace: '1.2.3.5' }]);
    });

    it('consent covers only the version asked about: a newer one is a new question', async () => {
        await shownWith('1.2.3.4');
        vi.mocked(saveImageAs)
            .mockRejectedValueOnce(CHANGED)
            .mockRejectedValueOnce({
                ...CHANGED,
                params: { ...CHANGED.params, revision: '1.2.3.6' }
            });

        const saving = saveShownView(PATH, VIEW);
        for (const writes of [1, 2]) {
            await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
            expect(saveImageAs).toHaveBeenCalledTimes(writes);
            confirmStore.settle(true);
        }

        expect(await saving).toBe(true);
        expect(replaced()).toEqual([
            { replace: '1.2.3.4' },
            { replace: '1.2.3.5' },
            { replace: '1.2.3.6' }
        ]);
    });

    it('declining writes nothing and shows the new version', async () => {
        await shownWith('1.2.3.4');
        vi.mocked(saveImageAs).mockRejectedValueOnce(CHANGED);
        vi.mocked(loadImage).mockClear();

        const saving = saveShownView(PATH, VIEW);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        confirmStore.settle(false);

        expect(await saving).toBe(false);
        expect(saveImageAs).toHaveBeenCalledTimes(1);
        expect(loadImage).toHaveBeenCalledTimes(1);
    });

    it('a file shown without a known version is read from the disk and asked about', async () => {
        await shownWith(null);
        vi.mocked(destinationRevision).mockResolvedValueOnce('1.2.3.7');

        const saving = saveShownView(PATH, VIEW);
        await vi.waitFor(() => expect(confirmStore.current).not.toBeNull());
        expect(saveImageAs).not.toHaveBeenCalled();
        confirmStore.settle(true);

        expect(await saving).toBe(true);
        expect(replaced()).toEqual([{ replace: '1.2.3.7' }]);
    });
});
