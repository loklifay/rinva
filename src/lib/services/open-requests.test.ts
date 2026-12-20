import { describe, it, expect, beforeEach, vi } from 'vitest';
import { linkDesignerDocument, setDesignerActive } from '#lib/stores/designerSession.svelte.js';
import { overlayStore } from '#lib/stores/overlay.svelte.js';
import { registerDesignerLeave } from './designer-leave';
import { openBootFile, openOverDesigner, openRequestedFiles } from './open-requests';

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

describe('a request while the designer is open', () => {
    let answer: (leave: boolean) => void = () => {};
    const ask = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const deactivate = vi.fn();
    let unsaved = true;

    beforeEach(() => {
        gallery.navigateToFile.mockClear();
        gallery.openPaths.mockClear();
        takeOpenFiles.mockReset().mockResolvedValue(null);
        loadImage.mockReset().mockResolvedValue(undefined);
        ask.mockClear();
        deactivate.mockClear();
        unsaved = true;
        registerDesignerLeave(ask);
        linkDesignerDocument({ hasUnsavedChanges: () => unsaved, deactivate });
        setDesignerActive(true);
        overlayStore.set('designer', true);
    });

    it('closes the designer before the file is shown', async () => {
        takeOpenFiles.mockResolvedValueOnce(['C:\\b.png']);

        const opening = openOverDesigner();
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
        expect(gallery.navigateToFile).not.toHaveBeenCalled();
        answer(true);
        await opening;

        expect(deactivate).toHaveBeenCalledTimes(1);
        expect(overlayStore.isOpen('designer')).toBe(false);
        expect(gallery.navigateToFile).toHaveBeenCalledTimes(1);
    });

    it('a clean document closes without a question', async () => {
        unsaved = false;
        takeOpenFiles.mockResolvedValueOnce(['C:\\b.png']);

        await openOverDesigner();

        expect(ask).not.toHaveBeenCalled();
        expect(overlayStore.isOpen('designer')).toBe(false);
        expect(gallery.navigateToFile).toHaveBeenCalledTimes(1);
    });

    it('a refusal keeps the document and drops the request', async () => {
        takeOpenFiles.mockResolvedValueOnce(['C:\\b.png']);

        const opening = openOverDesigner();
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
        answer(false);
        await opening;
        await openOverDesigner();

        expect(ask).toHaveBeenCalledTimes(1);
        expect(deactivate).not.toHaveBeenCalled();
        expect(overlayStore.isOpen('designer')).toBe(true);
        expect(gallery.navigateToFile).not.toHaveBeenCalled();
    });

    it('asks nothing when no file is waiting', async () => {
        await openOverDesigner();

        expect(ask).not.toHaveBeenCalled();
    });

    it('the list that completes a selection replaces its first file under the same question', async () => {
        takeOpenFiles
            .mockResolvedValueOnce(['C:\\b.png'])
            .mockResolvedValueOnce(['C:\\b.png', 'C:\\c.png']);

        const opening = openOverDesigner();
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
        await openOverDesigner();
        answer(true);
        await opening;

        expect(ask).toHaveBeenCalledTimes(1);
        expect(gallery.navigateToFile).not.toHaveBeenCalled();
        expect(gallery.openPaths).toHaveBeenCalledWith(['C:\\b.png', 'C:\\c.png']);
    });
});
