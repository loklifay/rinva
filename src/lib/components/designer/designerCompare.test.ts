import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import DesignerCompare from './DesignerCompare.svelte';
import { designerStore } from '#lib/stores/designer.svelte.js';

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

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: {
        subscribe: (cb: (v: string) => void) => {
            cb('ru');
            return () => {};
        }
    }
}));

const PIXEL = 'data:image/png;base64,iVBORw0KGgo=';

describe('comparison with the original', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        // jsdom has no pointer capture, which dragging needs.
        Element.prototype.setPointerCapture = vi.fn();
        designerStore.state.originalImageData = PIXEL;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        designerStore.state.originalImageData = null;
        designerStore.state.canvasWidth = 0;
        designerStore.state.canvasHeight = 0;
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    /** jsdom computes no layout, so the compare area gets its sizes here. */
    function layout(canvas: { width: number; height: number }, area = { width: 800, height: 600 }) {
        designerStore.state.canvasWidth = canvas.width;
        designerStore.state.canvasHeight = canvas.height;
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(area.width);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(area.height);
    }

    function render(loadCurrent = async () => PIXEL) {
        // Without `intro: false` the dialog would call `element.animate`, missing in jsdom.
        instance = mount(DesignerCompare, {
            target,
            intro: false,
            props: { loadCurrent, onClose: vi.fn() }
        });
        flushSync();
    }

    it('the encoded document is shown when ready and freed with the window', async () => {
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        render(async () => 'blob:shown');
        const shown = () => target.querySelector('img[src="blob:shown"]');
        expect(shown()).toBeNull();
        await vi.waitFor(() => expect(shown()).not.toBeNull());

        if (instance) unmount(instance);
        expect(revoke).toHaveBeenCalledWith('blob:shown');

        let finish: (url: string) => void = () => {};
        render(() => new Promise<string>((resolve) => (finish = resolve)));
        if (instance) unmount(instance);
        instance = undefined;
        finish('blob:late');
        await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:late'));
    });

    function viewport(): HTMLElement {
        return target.querySelector('.compare-viewport') as HTMLElement;
    }

    function transforms(): string[] {
        return Array.from(target.querySelectorAll<HTMLElement>('.compare-stage')).map(
            (stage) => stage.style.transform
        );
    }

    function pointer(element: Element, type: string, clientX: number, clientY = 0) {
        element.dispatchEvent(
            new PointerEvent(type, { bubbles: true, button: 0, clientX, clientY, pointerId: 1 })
        );
        flushSync();
    }

    it('the wheel zooms both halves as one view, a double click fits', () => {
        render();

        viewport().dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -400 }));
        flushSync();
        const [original, current] = transforms();
        expect(original).toContain('scale(');
        expect(current).toBe(original);

        viewport().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        flushSync();
        expect(transforms()).toEqual(['', '']);
    });

    it('dragging the image pans the view', () => {
        render();

        pointer(viewport(), 'pointerdown', 10, 10);
        pointer(viewport(), 'pointermove', 40, 25);
        pointer(viewport(), 'pointerup', 40, 25);

        expect(transforms()[0]).toContain('translate(30px, 15px)');
    });

    it('dragging the divider line does not pan the view', () => {
        render();
        const divider = target.querySelector('.split-divider') as HTMLElement;

        pointer(divider, 'pointerdown', 10);
        pointer(divider, 'pointermove', 40);
        pointer(viewport(), 'pointermove', 80);

        expect(transforms()).toEqual(['', '']);
    });

    it('window keys drive the zoom and fit it back', () => {
        render();
        const dialog = target.querySelector('[role="dialog"]') as HTMLElement;

        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
        flushSync();
        expect(transforms()[0]).toContain('scale(1.25)');

        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
        flushSync();
        expect(transforms()).toEqual(['', '']);
    });

    it('the zoom percentage is computed from document pixels', () => {
        layout({ width: 1600, height: 1200 });
        render();
        const zoomValue = () => target.querySelector('.zoom-value')?.textContent?.trim();
        const actualSize = target.querySelector(
            'button[title="designer.statusBar.fitReset"]'
        ) as HTMLButtonElement;

        expect(zoomValue()).toBe('50%');

        actualSize.click();
        flushSync();
        expect(zoomValue()).toBe('100%');
        expect(transforms()[0]).toContain('scale(2)');
        expect(actualSize.disabled).toBe(true);

        const dialog = target.querySelector('[role="dialog"]') as HTMLElement;
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
        flushSync();
        expect(zoomValue()).toBe('100%');
    });

    it('pixels become crisp above the threshold, accounting for screen density', async () => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
        layout({ width: 400, height: 300 });
        render();
        await vi.waitFor(() => expect(target.querySelectorAll('.compare-img')).toHaveLength(2));
        const dialog = target.querySelector('[role="dialog"]') as HTMLElement;
        const pixelated = () => viewport().classList.contains('pixelated');

        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
        flushSync();
        expect(pixelated()).toBe(false);

        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
        flushSync();
        expect(pixelated()).toBe(true);
        expect(target.querySelectorAll('.pixelated .compare-img')).toHaveLength(2);

        (target.querySelectorAll('[role="radio"]')[1] as HTMLElement).click();
        flushSync();
        expect(target.querySelectorAll('.pixelated .compare-img')).toHaveLength(2);
    });
});
