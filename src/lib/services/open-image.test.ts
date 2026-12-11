import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openFromClipboard } from './open-image';

/** Mirrors the store contract: every open supersedes the intents claimed before it. */
const gallery = vi.hoisted(() => {
    let latestOpen = 0;
    return {
        reset: () => (latestOpen = 0),
        claimOpen: () => ++latestOpen,
        isLatestOpen: (intent: number) => intent === latestOpen,
        openFile: vi.fn(async (_path: string) => {
            latestOpen += 1;
        }),
        openClipboard: vi.fn((_entry: { path: string }) => {
            latestOpen += 1;
        })
    };
});
const pastes = vi.hoisted(() => [] as ((path: string) => void)[]);
const setViewMode = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('#lib/stores/gallery.svelte.js', () => ({ galleryStore: gallery }));
vi.mock('#lib/services/tauri/index.js', () => ({
    openClipboardImage: () =>
        new Promise((resolve) => pastes.push((path: string) => resolve({ path })))
}));
vi.mock('#lib/stores/image.svelte.js', () => ({ imageStore: { load: vi.fn(async () => {}) } }));
vi.mock('#lib/stores/settings.svelte.js', () => ({ settingsStore: { setViewMode } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: toastError } }));
vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

describe('paste from the clipboard', () => {
    beforeEach(() => {
        gallery.reset();
        gallery.openClipboard.mockClear();
        pastes.length = 0;
        setViewMode.mockClear();
    });

    it('a paste answered after a later file open does not replace it', async () => {
        const pasting = openFromClipboard();
        await gallery.openFile('C:\\photos\\b.png');

        pastes[0]('C:\\cache\\clipboard\\1.png');
        await pasting;

        expect(gallery.openClipboard).not.toHaveBeenCalled();
        expect(setViewMode).not.toHaveBeenCalled();
    });

    it('of two pastes answered in reverse order, the later one stays', async () => {
        const first = openFromClipboard();
        const second = openFromClipboard();

        pastes[1]('C:\\cache\\clipboard\\2.png');
        await second;
        pastes[0]('C:\\cache\\clipboard\\1.png');
        await first;

        expect(gallery.openClipboard.mock.calls.map(([entry]) => entry.path)).toEqual([
            'C:\\cache\\clipboard\\2.png'
        ]);
    });
});
