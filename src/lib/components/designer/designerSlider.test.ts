import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import DesignerSlider from './DesignerSlider.svelte';

describe('designer slider', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        // jsdom has no pointer capture, which dragging needs.
        Element.prototype.setPointerCapture = vi.fn();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    /** jsdom computes no layout, so the track gets a width of 200 pixels from x = 100. */
    function render(props: { resetValue?: number } = {}) {
        const onchange = vi.fn();
        instance = mount(DesignerSlider, {
            target,
            props: { value: 50, min: 0, max: 100, label: 'Opacity', onchange, ...props }
        });
        flushSync();
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(
            new DOMRect(100, 0, 200, 22)
        );
        return onchange;
    }

    function slider(): HTMLElement {
        return target.querySelector('[role="slider"]') as HTMLElement;
    }

    function pointer(type: string, clientX: number, shiftKey = false) {
        slider().dispatchEvent(
            new PointerEvent(type, { bubbles: true, button: 0, clientX, pointerId: 1, shiftKey })
        );
    }

    function press(key: string, shiftKey = false) {
        slider().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, shiftKey }));
    }

    it('a press sets the value under the pointer, a drag moves it along', () => {
        const onchange = render();

        pointer('pointerdown', 150);
        pointer('pointermove', 290);
        pointer('pointerup', 290);

        expect(onchange.mock.calls).toEqual([[25], [95]]);
    });

    it('a Shift drag is fine-grained and starts from the current value', () => {
        const onchange = render();

        pointer('pointerdown', 150, true);
        pointer('pointermove', 250, true);

        expect(onchange.mock.calls).toEqual([[55]]);
    });

    it('keys: a step, a tenfold step with Shift and the range edges', () => {
        const onchange = render();

        press('ArrowRight');
        press('ArrowLeft', true);
        press('End');
        press('Home');

        expect(onchange.mock.calls).toEqual([[51], [40], [100], [0]]);
    });

    it('a double click restores the default value when one is set', () => {
        const onchange = render({ resetValue: 100 });

        slider().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

        expect(onchange).toHaveBeenCalledWith(100);
    });
});
