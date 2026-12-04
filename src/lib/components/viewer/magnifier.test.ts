import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

vi.mock('#lib/services/tauri/index.js', () => ({
    loadSettings: vi.fn().mockResolvedValue({}),
    saveSettings: vi.fn().mockResolvedValue(undefined),
    resetSettings: vi.fn().mockResolvedValue({}),
    encryptSecret: vi.fn((v: string) => Promise.resolve(v)),
    setResidentMode: vi.fn().mockResolvedValue(undefined),
    setAppIcon: vi.fn().mockResolvedValue(undefined),
    setSvgExplorerThumbnails: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: unknown) => void) => {
            cb((k: string) => k);
            return () => {};
        }
    }
}));

import { settingsStore } from '#lib/stores/settings.svelte.js';
import Fixture from './magnifier.fixture.svelte';

describe('magnifier', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let rafSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        // The magnifier coalesces mouse moves per frame; the test makes the frame fire at once.
        rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
            cb(0);
            return 0;
        });
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        rafSpy.mockRestore();
        document.body.innerHTML = '';
    });

    function render(props: Record<string, unknown> = {}) {
        instance = mount(Fixture, { target, props });
        flushSync();
    }

    function lens(): HTMLElement | null {
        return target.querySelector('.magnifier');
    }

    function moveMouse(x: number, y: number) {
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y }));
        flushSync();
    }

    it('moves under the cursor immediately when enabled', () => {
        render({ pointer: { x: 320, y: 240 } });

        const element = lens();
        expect(element).not.toBeNull();
        expect(element?.style.transform).toBe('translate(320px, 240px) translate(-50%, -50%)');
    });

    // Initial zero coordinates pass the "cursor inside container" check.
    it('is not drawn while the cursor position is unknown', () => {
        render({ pointer: null });

        expect(lens()).toBeNull();
    });

    it('appears on the first mouse movement', () => {
        render({ pointer: null });
        moveMouse(120, 90);

        expect(lens()?.style.transform).toBe('translate(120px, 90px) translate(-50%, -50%)');
    });

    it('follows the cursor', () => {
        render({ pointer: { x: 320, y: 240 } });
        moveMouse(400, 300);

        expect(lens()?.style.transform).toBe('translate(400px, 300px) translate(-50%, -50%)');
    });

    it('a disabled magnifier is not shown', () => {
        render({ active: false, pointer: { x: 320, y: 240 } });

        expect(lens()).toBeNull();
    });

    describe('hold key', () => {
        afterEach(() => {
            settingsStore.setShortcut('magnifier', 'Z');
        });

        function key(type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}) {
            window.dispatchEvent(new KeyboardEvent(type, { code, ...init }));
        }

        it('turns off when Shift is released before the bound key', () => {
            settingsStore.setShortcut('magnifier', 'Shift+Z');
            const onActiveChange = vi.fn();
            render({ active: false, onActiveChange });

            key('keydown', 'KeyZ', { shiftKey: true });
            key('keyup', 'ShiftLeft');
            key('keyup', 'KeyZ');

            expect(onActiveChange.mock.calls).toEqual([[true], [false]]);
        });

        it('turns off when the window loses focus while the key is held', () => {
            const onActiveChange = vi.fn();
            render({ active: false, onActiveChange });

            key('keydown', 'KeyZ');
            window.dispatchEvent(new Event('blur'));

            expect(onActiveChange.mock.calls).toEqual([[true], [false]]);
        });

        it('a cleared binding does not fall back to Z', () => {
            settingsStore.setShortcut('magnifier', '');
            const onActiveChange = vi.fn();
            render({ active: false, onActiveChange });

            key('keydown', 'KeyZ');

            expect(onActiveChange).not.toHaveBeenCalled();
        });
    });
});
