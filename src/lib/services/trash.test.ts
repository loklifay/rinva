import { describe, it, expect, vi, beforeAll } from 'vitest';
import { addMessages, init } from 'svelte-i18n';
import en from '#lib/i18n/en.json';

vi.mock('#lib/services/tauri/index.js', () => ({
    restoreFromTrash: vi.fn(async (path: string) => [{ path: `${path}.xmp`, error: 'locked' }])
}));

vi.mock('#lib/services/thumbnail-cache.js', () => ({ discardThumbUrl: vi.fn() }));
vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: { syncDirectory: vi.fn() }
}));
vi.mock('#lib/stores/settings.svelte.js', () => ({ settingsStore: {} }));

const warnings: string[] = [];
vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: {
        warning: vi.fn((message: string) => {
            warnings.push(message);
        }),
        error: vi.fn()
    }
}));

import { restoreDeletedPaths } from './trash';

describe('restoring a batch from the trash', () => {
    beforeAll(() => {
        addMessages('en', en);
        init({ fallbackLocale: 'en', initialLocale: 'en' });
    });

    it('companions that did not come back with their images produce one warning per batch', async () => {
        const paths = ['a', 'b', 'c', 'd', 'e'].map((name) => `C:\\photos\\${name}.jpg`);

        await restoreDeletedPaths(paths);

        expect(warnings).toEqual([
            'Sidecar files could not be restored: a.jpg.xmp, b.jpg.xmp, c.jpg.xmp and 2 more files'
        ]);
    });
});
