import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('#lib/services/tauri/index.js', () => ({
    loadSettings: vi.fn().mockResolvedValue({}),
    saveSettings: vi.fn().mockResolvedValue(undefined),
    resetSettings: vi.fn().mockResolvedValue({}),
    encryptSecret: vi.fn((v: string) => Promise.resolve(v))
}));

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: vi.fn((cb: (v: unknown) => void) => {
            cb((k: string) => k);
            return () => {};
        })
    }
}));

import { rateGridTargets, rateViewerFile } from './gridRating';
import { initKeyboardShortcuts } from '#lib/services/keyboard/shortcuts.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import type { ViewMode } from '#lib/types/settings.js';

const cleanups: (() => void)[] = [];

afterEach(() => {
    cleanups.splice(0).forEach((cleanup) => cleanup());
});

/** A grid element under the window-level shortcut handler, as in the app. */
function mountGrid(targets: readonly string[], viewMode: ViewMode = 'gallery') {
    const rateViewer = vi.fn();
    cleanups.push(
        initKeyboardShortcuts({
            rating3: () => rateViewerFile(viewMode, 'viewer.jpg', 3, rateViewer)
        })
    );

    const applyRating = vi.fn();
    const grid = document.createElement('div');
    grid.addEventListener('keydown', (event) =>
        rateGridTargets(event, settingsStore.state.shortcuts, () => targets, applyRating)
    );
    document.body.append(grid);
    cleanups.push(() => grid.remove());

    return { grid, rateViewer, applyRating };
}

function pressThree(grid: HTMLElement): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
        key: '3',
        code: 'Digit3',
        bubbles: true,
        cancelable: true
    });
    grid.dispatchEvent(event);
    return event;
}

describe('rating keys in the gallery grid', () => {
    it('rates only the grid targets and keeps the key from the viewer', () => {
        const { grid, rateViewer, applyRating } = mountGrid(['a.jpg', 'c.jpg']);

        const event = pressThree(grid);

        expect(applyRating.mock.calls).toEqual([
            ['a.jpg', 3],
            ['c.jpg', 3]
        ]);
        expect(rateViewer).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(true);
    });

    it('rates nothing in the gallery when the grid has no target', () => {
        const { grid, rateViewer, applyRating } = mountGrid([]);

        pressThree(grid);

        expect(applyRating).not.toHaveBeenCalled();
        expect(rateViewer).not.toHaveBeenCalled();
    });

    it('rates the viewer file in the viewer', () => {
        const { grid, rateViewer, applyRating } = mountGrid([], 'viewer');

        pressThree(grid);

        expect(applyRating).not.toHaveBeenCalled();
        expect(rateViewer.mock.calls).toEqual([['viewer.jpg', 3]]);
    });
});
