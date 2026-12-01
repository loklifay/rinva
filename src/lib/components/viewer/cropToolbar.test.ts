import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

// jsdom lacks matchMedia (queried by `svelte/motion` on load) and ResizeObserver (used by the
// aspect group and panel measurement).
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    class InertObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
});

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

import CropOverlay from './CropOverlay.svelte';

describe('crop toolbar', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render(onApply?: (...box: number[]) => void, zoom = 1) {
        instance = mount(CropOverlay, {
            target,
            props: {
                onApply,
                geometry: {
                    imageWidth: 400,
                    imageHeight: 300,
                    containerWidth: 800,
                    containerHeight: 600,
                    containerLeft: 0,
                    containerTop: 0,
                    fitMode: 'contain',
                    zoom,
                    panX: 0,
                    panY: 0
                },
                active: true
            }
        });
        flushSync();
    }

    function toolbar(): HTMLElement {
        return target.querySelector('.crop-toolbar') as HTMLElement;
    }

    function pressOnGrip(key: string): KeyboardEvent {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        target.querySelector('.toolbar-grip')?.dispatchEvent(event);
        flushSync();
        return event;
    }

    it('apply and cancel have no visible label but have an accessible name', () => {
        render();

        for (const name of ['crop.apply', 'crop.cancel']) {
            const button = target.querySelector(`button[aria-label="${name}"]`);
            expect(button?.textContent?.trim()).toBe('');
        }
    });

    it('an arrow key on the handle moves the toolbar and does not reach the window hotkeys', () => {
        render();
        const shortcuts = vi.fn();
        window.addEventListener('keydown', shortcuts);

        pressOnGrip('ArrowRight');
        window.removeEventListener('keydown', shortcuts);

        expect(toolbar().classList.contains('placed')).toBe(true);
        expect(toolbar().style.left).toBe('10px');
        expect(shortcuts).not.toHaveBeenCalled();
    });

    it('the toolbar does not leave the window edge', () => {
        render();

        pressOnGrip('ArrowLeft');

        expect(toolbar().style.left).toBe('0px');
    });

    it('an arrow key on the frame moves the selection and does not switch images', () => {
        render();
        const area = target.querySelector('.crop-overlay') as HTMLElement;
        for (const [clientX, clientY] of [
            [300, 200],
            [500, 400]
        ]) {
            area.dispatchEvent(
                new MouseEvent('mousedown', { button: 0, clientX, clientY, bubbles: true })
            );
            flushSync();
        }
        const shortcuts = vi.fn();
        window.addEventListener('keydown', shortcuts);

        const event = new KeyboardEvent('keydown', {
            key: 'ArrowRight',
            bubbles: true,
            cancelable: true
        });
        area.dispatchEvent(event);
        flushSync();
        window.removeEventListener('keydown', shortcuts);

        expect(event.defaultPrevented).toBe(true);
        expect(shortcuts).not.toHaveBeenCalled();
    });

    // At zoom 2 the frame fills the window and a screen pixel is half a frame pixel.
    it('a box with edges on half pixels stays inside the frame', () => {
        const onApply = vi.fn();
        render(onApply, 2);
        const area = target.querySelector('.crop-overlay') as HTMLElement;
        for (const [clientX, clientY] of [
            [101, 100],
            [800, 500]
        ]) {
            area.dispatchEvent(
                new MouseEvent('mousedown', { button: 0, clientX, clientY, bubbles: true })
            );
            flushSync();
        }

        area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        expect(onApply).toHaveBeenCalledWith(51, 50, 349, 200, 0);
    });

    it('the whole frame can be selected and then moved from the keyboard', () => {
        const onApply = vi.fn();
        render(onApply);
        const area = target.querySelector('.crop-overlay') as HTMLElement;

        (target.querySelector('button[aria-label="crop.selectWhole"]') as HTMLElement).click();
        flushSync();
        const event = new KeyboardEvent('keydown', {
            key: 'ArrowLeft',
            ctrlKey: true,
            bubbles: true,
            cancelable: true
        });
        area.dispatchEvent(event);
        flushSync();
        area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        expect(document.activeElement).toBe(area);
        expect(event.defaultPrevented).toBe(true);
        expect(onApply).toHaveBeenCalledWith(0, 0, 399, 300, 0);
    });

    it('Home returns the toolbar to its default position', () => {
        render();
        pressOnGrip('ArrowRight');

        pressOnGrip('Home');

        expect(toolbar().classList.contains('placed')).toBe(false);
        expect(toolbar().style.left).toBe('');
    });
});
