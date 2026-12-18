import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount, type Component } from 'svelte';
import { MAX_IMAGE_SIDE } from '#lib/limits.js';
import CanvasSizeDialog from './CanvasSizeDialog.svelte';
import ImageSizeDialog from './ImageSizeDialog.svelte';
import RotateDialog from './RotateDialog.svelte';
import { MAX_CANVAS_AREA } from './projectFormat';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    // `ToggleGroup` remeasures the selected-unit backdrop with it.
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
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

describe('document size dialogs', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;
    let onapply: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        onapply = vi.fn();
        target = document.createElement('div');
        document.body.append(target);
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function open(dialog: Component<never>, props: Record<string, unknown> = {}) {
        instance = mount(dialog as Component<Record<string, unknown>>, {
            target,
            props: { open: true, width: 400, height: 200, onapply, ...props }
        });
        flushSync();
    }

    function fields(): HTMLInputElement[] {
        return Array.from(document.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    }

    function type(field: HTMLInputElement, value: string) {
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
    }

    function button(text: string): HTMLButtonElement {
        const found = Array.from(document.querySelectorAll('button')).find(
            (candidate) => candidate.textContent?.trim() === text
        );
        if (!found) throw new Error(`no button "${text}"`);
        return found;
    }

    function applyButton(): HTMLButtonElement {
        return button('designer.adjustments.apply');
    }

    function unlink() {
        const linked = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0];
        linked.click();
        flushSync();
    }

    it('percentages are rounded to a whole pixel', () => {
        open(ImageSizeDialog);

        button('designer.imageSize.percent').click();
        flushSync();
        type(fields()[0], '33.3');
        expect(fields()[1].value).toBe('33.3');

        applyButton().click();
        expect(onapply).toHaveBeenCalledWith({ width: 133, height: 67, smooth: true });
    });

    it('typed pixels are converted to percentages with one decimal place', () => {
        open(ImageSizeDialog);

        unlink();
        type(fields()[0], '133');
        button('designer.imageSize.percent').click();
        flushSync();

        expect(fields().map((field) => field.value)).toEqual(['33.3', '100']);
    });

    for (const [name, dialog] of [
        ['image', ImageSizeDialog],
        ['canvas', CanvasSizeDialog]
    ] as const) {
        it(`an empty field does not allow applying the ${name} size`, () => {
            open(dialog);

            type(fields()[0], '');
            applyButton().click();

            expect(applyButton().disabled).toBe(true);
            expect(onapply).not.toHaveBeenCalled();
        });

        it(`a side beyond the backend limit does not allow applying the ${name} size`, () => {
            open(dialog, { width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE - 1 });
            if (dialog === ImageSizeDialog) unlink();

            type(fields()[1], String(MAX_IMAGE_SIDE + 1));
            expect(applyButton().disabled).toBe(true);

            type(fields()[1], String(MAX_IMAGE_SIDE));
            applyButton().click();
            expect(onapply).toHaveBeenCalledWith(
                expect.objectContaining({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE })
            );
        });

        it(`an unchanged ${name} size is not applied`, () => {
            open(dialog);

            expect(applyButton().disabled).toBe(true);
        });
    }

    // The size dialogs rely on this and do not check area themselves.
    it('the largest side on both axes stays within the canvas area', () => {
        expect(MAX_IMAGE_SIDE * MAX_IMAGE_SIDE).toBeLessThanOrEqual(MAX_CANVAS_AREA);
    });

    it('a rotation beyond the side limit is not applied, a quarter turn of the same document is', () => {
        const size = { width: 16000, height: 9000 };
        open(RotateDialog, { ...size, initial: { angle: 45, smooth: true } });

        expect(applyButton().disabled).toBe(true);

        type(fields()[0], '90');
        applyButton().click();
        expect(onapply).toHaveBeenCalledWith({ angle: 90, smooth: true });
    });

    it('an operation step opens the image size dialog with its own values', () => {
        open(ImageSizeDialog, { initial: { width: 300, height: 100, smooth: false } });
        expect(fields().map((field) => field.value)).toEqual(['300', '100']);

        applyButton().click();
        expect(onapply).toHaveBeenCalledWith({ width: 300, height: 100, smooth: false });
    });

    it('an operation step opens the canvas size dialog with its own values', () => {
        open(CanvasSizeDialog, {
            initial: { width: 500, height: 150, anchorX: 2, anchorY: 0 }
        });
        expect(fields().map((field) => field.value)).toEqual(['500', '150']);

        applyButton().click();
        expect(onapply).toHaveBeenCalledWith({ width: 500, height: 150, anchorX: 2, anchorY: 0 });
    });
});
