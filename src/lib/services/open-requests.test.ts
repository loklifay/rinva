import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openBootFile, openRequestedFiles } from './open-requests';

/** Mirrors the store contract: every open supersedes the intents claimed before it. */
const gallery = vi.hoisted(() => {
    let latestOpen = 0;
    return {
        reset: () => (latestOpen = 0),
        claimOpen: () => ++latestOpen,
        isLatestOpen: (intent: number) => intent === latestOpen,
        navigateToFile: vi.fn(async () => {
            latestOpen += 1;
            return false;
        }),
        openFile: vi.fn(async () => {
            latestOpen += 1;
        }),
        openPaths: vi.fn(async () => {
            latestOpen += 1;
        }),
        currentImage: null
    };
});
const takeOpenFiles = vi.hoisted(() => vi.fn<() => Promise<string[] | null>>());
const loadImage = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>());

vi.mock('#lib/stores/gallery.svelte.js', () => ({ galleryStore: gallery }));
vi.mock('#lib/services/tauri/index.js', () => ({ takeOpenFiles }));
vi.mock('#lib/stores/image.svelte.js', () => ({ imageStore: { load: loadImage } }));
vi.mock('#lib/stores/settings.svelte.js', () => ({
    settingsStore: { showViewerForOpenedFile: vi.fn() }
}));

describe('boot file', () => {
    let finishBootLoad: () => void = () => {};

    beforeEach(() => {
        gallery.reset();
        gallery.navigateToFile.mockClear();
        gallery.openFile.mockClear();
        takeOpenFiles.mockReset().mockResolvedValue(null);
        loadImage.mockReset().mockImplementation(async (path) => {
            if (path === 'C:\\boot\\a.png') {
                await new Promise<void>((resolve) => (finishBootLoad = resolve));
            }
        });
    });

    it('lists its folder once the image is shown', async () => {
        const opening = openBootFile('C:\\boot\\a.png');
        finishBootLoad();
        await opening;

        expect(gallery.openFile).toHaveBeenCalledWith('C:\\boot\\a.png', {
            followExplorerSort: true
        });
    });

    it('a request opened while the image loads keeps its place after the load ends', async () => {
        const opening = openBootFile('C:\\boot\\a.png');
        takeOpenFiles.mockResolvedValueOnce(['C:\\later\\b.png']);
        expect(await openRequestedFiles()).toBe(true);

        finishBootLoad();
        await opening;

        expect(takeOpenFiles).toHaveBeenCalledTimes(2);
        expect(gallery.openFile).not.toHaveBeenCalled();
    });

    it('a request still waiting when the image loads replaces its folder', async () => {
        takeOpenFiles.mockResolvedValueOnce(['C:\\later\\b.png']);

        const opening = openBootFile('C:\\boot\\a.png');
        finishBootLoad();
        await opening;

        expect(gallery.navigateToFile).toHaveBeenCalledWith('C:\\later\\b.png', {
            followExplorerSort: true
        });
        expect(gallery.openFile).not.toHaveBeenCalled();
    });
});
