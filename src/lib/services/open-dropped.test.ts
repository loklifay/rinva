import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDropped } from './open-dropped';

/** Mirrors the store contract: every open supersedes the intents claimed before it. */
const gallery = vi.hoisted(() => {
    let latestOpen = 0;
    return {
        reset: () => (latestOpen = 0),
        claimOpen: () => ++latestOpen,
        isLatestOpen: (intent: number) => intent === latestOpen,
        openDirectory: vi.fn(async (_path: string) => {
            latestOpen += 1;
            return true;
        }),
        openFile: vi.fn(async (_path: string) => {
            latestOpen += 1;
        }),
        openPaths: vi.fn(async (paths: string[]) => {
            latestOpen += 1;
            return paths.length;
        }),
        currentImage: null
    };
});
const isDirectory = vi.hoisted(() => vi.fn<(path: string) => Promise<boolean>>());
const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn() }));

vi.mock('#lib/stores/gallery.svelte.js', () => ({ galleryStore: gallery }));
vi.mock('#lib/services/tauri/index.js', () => ({ isDirectory }));
vi.mock('#lib/services/extensions.js', () => ({
    isReadableExtension: async (extension: string) => extension === 'png',
    isArchivePath: async (path: string) => path.endsWith('.zip')
}));
vi.mock('#lib/stores/image.svelte.js', () => ({ imageStore: { load: vi.fn(async () => {}) } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast }));
vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

describe('drop on the window', () => {
    beforeEach(() => {
        gallery.reset();
        gallery.openDirectory.mockClear();
        gallery.openFile.mockClear();
        gallery.openPaths.mockClear();
        isDirectory.mockReset().mockResolvedValue(false);
        toast.success.mockClear();
        toast.warning.mockClear();
    });

    it('a file opened while the dropped path is checked wins', async () => {
        let answer: (folder: boolean) => void = () => {};
        isDirectory.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));

        const dropping = openDropped(['C:\\slow']);
        await gallery.openFile('C:\\photos\\b.png');
        answer(true);
        await dropping;

        expect(gallery.openDirectory).not.toHaveBeenCalled();
        expect(toast.success).not.toHaveBeenCalled();
    });

    it('a folder that did not open is not announced', async () => {
        isDirectory.mockResolvedValue(true);
        gallery.openDirectory.mockResolvedValueOnce(false);

        await openDropped(['C:\\Photos.zip']);
        expect(toast.success).not.toHaveBeenCalled();

        await openDropped(['C:\\photos']);
        expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it('several files open as one list without the unsupported ones', async () => {
        await openDropped(['C:\\a.png', 'C:\\notes.txt', 'C:\\b.png']);

        expect(gallery.openPaths).toHaveBeenCalledWith(['C:\\a.png', 'C:\\b.png']);
    });

    it('an archive opens and an unsupported file is refused', async () => {
        await openDropped(['C:\\book.zip']);
        expect(gallery.openFile).toHaveBeenCalledWith('C:\\book.zip');

        await openDropped(['C:\\notes.txt']);
        expect(gallery.openFile).toHaveBeenCalledTimes(1);
        expect(toast.warning).toHaveBeenCalledTimes(1);
    });
});
