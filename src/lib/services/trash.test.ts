import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';
import type { ToastOptions } from '#lib/stores/toast.svelte.js';

/** Paths whose restore fails, as when their name is taken again. */
const blocked = new Set<string>();
const restored: string[] = [];

vi.mock('#lib/services/tauri/index.js', () => ({
    restoreFromTrash: vi.fn(async ({ originalPath }: { originalPath: string }) => {
        if (blocked.has(originalPath)) {
            throw { code: 'file.exists', params: { name: 'a.jpg' }, detail: 'exists' };
        }
        restored.push(originalPath);
        return {
            revision: `restored:${originalPath}`,
            sidecarFailures: [{ path: `${originalPath}.xmp`, error: 'locked' }]
        };
    })
}));

vi.mock('#lib/services/thumbnail-cache.js', () => ({ discardThumbUrl: vi.fn() }));
const syncOwnWrites = vi.fn();
const returnToRestored = vi.fn();
vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: {
        syncOwnWrites: (paths: string[]) => syncOwnWrites(paths),
        returnToRestored: (paths: string[]) => returnToRestored(paths)
    }
}));
vi.mock('#lib/stores/settings.svelte.js', () => ({ settingsStore: {} }));

const warnings: string[] = [];
const errors: { message: string; options?: ToastOptions }[] = [];
vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: {
        warning: vi.fn((message: string) => {
            warnings.push(message);
        }),
        error: vi.fn((message: string, options?: ToastOptions) => {
            errors.push({ message, options });
        })
    }
}));

import { offerLeftInTrash, restoreDeleted, undoBatchDeletion } from './trash';

function deletionsOf(...names: string[]) {
    return names.map((name) => ({
        originalPath: `C:\\photos\\${name}.jpg`,
        startedAt: 1,
        deletedAt: 2,
        revision: `deleted:${name}`
    }));
}

describe('restoring a batch from the trash', () => {
    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    beforeEach(() => {
        blocked.clear();
        restored.length = 0;
        warnings.length = 0;
        errors.length = 0;
        syncOwnWrites.mockClear();
        returnToRestored.mockClear();
    });

    it('companions that did not come back with their images produce one warning per batch', async () => {
        await undoBatchDeletion(deletionsOf('a', 'b', 'c', 'd', 'e'));

        expect(warnings).toEqual([
            'Sidecar files could not be restored: a.jpg.xmp, b.jpg.xmp, c.jpg.xmp and 2 more files'
        ]);
    });

    it('a failed file does not stop the rest, and only it is offered again', async () => {
        blocked.add('C:\\photos\\a.jpg');

        await undoBatchDeletion(deletionsOf('a', 'b', 'c'));

        expect(restored).toEqual(['C:\\photos\\b.jpg', 'C:\\photos\\c.jpg']);
        expect(syncOwnWrites.mock.calls).toEqual([[['C:\\photos\\b.jpg', 'C:\\photos\\c.jpg']]]);
        expect(returnToRestored.mock.calls).toEqual(syncOwnWrites.mock.calls);
        expect(errors.map(({ message }) => message)).toEqual([
            'Failed to restore 1 file: “a.jpg” already exists'
        ]);

        blocked.clear();
        await errors[0].options?.action?.run();

        expect(restored).toEqual(['C:\\photos\\b.jpg', 'C:\\photos\\c.jpg', 'C:\\photos\\a.jpg']);
        expect(errors).toHaveLength(1);
    });

    it('undo of one deletion returns the version redo may delete', async () => {
        const [deletion] = deletionsOf('a');

        expect(await restoreDeleted(deletion)).toBe('restored:C:\\photos\\a.jpg');
    });

    it('files left in the trash are named and restored on request', async () => {
        offerLeftInTrash(deletionsOf('a', 'b'));

        expect(errors.map(({ message }) => message)).toEqual([
            'The replaced files are still in the Recycle Bin: C:\\photos\\a.jpg, C:\\photos\\b.jpg'
        ]);
        await errors[0].options?.action?.run();
        expect(restored).toEqual(['C:\\photos\\a.jpg', 'C:\\photos\\b.jpg']);
    });
});
