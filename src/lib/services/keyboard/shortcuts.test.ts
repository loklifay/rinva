import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { initKeyboardShortcuts, isKeyboardBusy, resolveShortcutAction } from './shortcuts';
import { overlayStore } from '#lib/stores/overlay.svelte.js';
import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';

function keydown(target?: EventTarget): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key: 'Delete' });
    if (target) Object.defineProperty(event, 'target', { value: target });
    return event;
}

beforeEach(() => {
    for (const id of [...overlayStore.layers]) overlayStore.set(id, false);
    contextMenuStore.close();
});

describe('isKeyboardBusy', () => {
    it('lets keys through when nothing is open', () => {
        expect(isKeyboardBusy(keydown())).toBe(false);
    });

    it('blocks while an overlay layer is open', () => {
        overlayStore.set('settings', true);
        expect(isKeyboardBusy(keydown())).toBe(true);
    });

    it('unblocks once the last layer closes', () => {
        overlayStore.set('settings', true);
        overlayStore.set('slideshow', true);
        overlayStore.set('settings', false);
        expect(isKeyboardBusy(keydown())).toBe(true);

        overlayStore.set('slideshow', false);
        expect(isKeyboardBusy(keydown())).toBe(false);
    });

    it('blocks while a context menu is visible', () => {
        // `open()` sets `visible` in a `requestAnimationFrame` callback.
        contextMenuStore.state.visible = true;
        expect(isKeyboardBusy(keydown())).toBe(true);
    });

    it('blocks while focus is in a text field', () => {
        expect(isKeyboardBusy(keydown(document.createElement('input')))).toBe(true);
        expect(isKeyboardBusy(keydown(document.createElement('textarea')))).toBe(true);
    });
});

describe('resolveShortcutAction', () => {
    it('sends the fixed alternates to the handlers of their settings actions', () => {
        const press = (init: KeyboardEventInit) =>
            resolveShortcutAction(new KeyboardEvent('keydown', init));

        expect(press({ code: 'KeyY', ctrlKey: true })).toBe('redo');
        expect(press({ code: 'Backspace' })).toBe('delete');
        expect(press({ code: 'Enter', altKey: true })).toBe('fullscreen');
        expect(press({ code: 'Slash', shiftKey: true })).toBe('help');
    });
});

describe('initKeyboardShortcuts', () => {
    it('a held delete key deletes once, while other keys repeat', () => {
        const deleteFile = vi.fn();
        const next = vi.fn();
        const stop = initKeyboardShortcuts({ delete: deleteFile, next });
        const press = (code: string, repeat: boolean) =>
            window.dispatchEvent(new KeyboardEvent('keydown', { code, repeat }));

        for (const repeat of [false, true, true]) {
            press('Delete', repeat);
            press('ArrowRight', repeat);
        }
        stop();

        expect(deleteFile).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(3);
    });
});
