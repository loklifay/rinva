import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './fields.fixture.svelte';

describe('input fields', () => {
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

    function render(props: Record<string, unknown> = {}) {
        instance = mount(Fixture, { target, props });
        flushSync();
    }

    function field<T extends HTMLElement>(selector: string): T {
        return target.querySelector(selector) as T;
    }

    function fire(input: HTMLInputElement, value: string, kind: 'input' | 'change') {
        input.value = value;
        input.dispatchEvent(new Event(kind, { bubbles: true }));
        flushSync();
    }

    describe('switch', () => {
        it('the label serves as the accessible name and the description as a second line', () => {
            render();

            const row = field<HTMLLabelElement>('.switch-row');
            expect(row.textContent).toContain('Show ratings');
            expect(row.textContent).toContain('Stars on the tile');
        });

        it('toggling reaches the owner', () => {
            const onSwitch = vi.fn();
            render({ onSwitch });

            // Click rather than setting `value`: checkbox state lives in `checked`.
            const input = field<HTMLInputElement>('.switch input');
            input.click();
            flushSync();

            expect(onSwitch).toHaveBeenCalledWith(true);
        });

        it('a disabled switch does not toggle', () => {
            const onSwitch = vi.fn();
            render({ disabled: true, onSwitch });

            const input = field<HTMLInputElement>('.switch input');

            expect(input.disabled).toBe(true);
            expect(onSwitch).not.toHaveBeenCalled();
        });
    });

    describe('number field', () => {
        it('unfinished input reaches the owner as is', () => {
            const onNumber = vi.fn();
            render({ onNumber });

            fire(field<HTMLInputElement>('.field-input'), '', 'input');

            expect(onNumber).toHaveBeenCalledWith('');
        });

        it('the label is linked to the field', () => {
            render();

            const input = field<HTMLInputElement>('.field-input');
            const label = field<HTMLLabelElement>('.field-label');
            expect(label.htmlFor).toBe(input.id);
            expect(label.textContent).toBe('Column width');
        });

        it('the scale bounds are declared on the field', () => {
            render();

            const input = field<HTMLInputElement>('.field-input');
            expect(input.min).toBe('50');
            expect(input.max).toBe('400');
        });
    });

    describe('slider', () => {
        it('declares the scale and the value label', () => {
            render();

            const input = field<HTMLInputElement>('.slider');
            expect(input.getAttribute('aria-label')).toBe('Opacity');
            expect(input.getAttribute('aria-valuemin')).toBe('0');
            expect(input.getAttribute('aria-valuemax')).toBe('100');
            expect(input.getAttribute('aria-valuetext')).toBe('30%');
        });

        it('dragging reaches the owner as a number', () => {
            const onSlider = vi.fn();
            render({ onSlider });

            fire(field<HTMLInputElement>('.slider'), '70', 'input');

            expect(onSlider).toHaveBeenCalledWith(70);
        });

        it('without live the value reaches the owner when the slider is released', () => {
            const onSlider = vi.fn();
            render({ onSlider, sliderLive: false });

            const input = field<HTMLInputElement>('.slider');
            fire(input, '70', 'input');

            expect(onSlider).not.toHaveBeenCalled();
            expect(input.getAttribute('aria-valuetext')).toBe('70%');

            fire(input, '70', 'change');

            expect(onSlider).toHaveBeenCalledWith(70);
        });

        it('a double click restores the reset value', () => {
            const onSlider = vi.fn();
            render({ onSlider });

            const input = field<HTMLInputElement>('.slider');
            input.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            flushSync();

            expect(onSlider).toHaveBeenCalledWith(50);
            expect(input.getAttribute('aria-valuenow')).toBe('50');
        });

        it('the reset tooltip is on the track itself', () => {
            render();

            expect(field<HTMLInputElement>('.slider').title).toBe('Double-click to reset to 50%');
        });

        it('tick marks are hidden from screen readers', () => {
            render();

            expect(field('.ticks').getAttribute('aria-hidden')).toBe('true');
            expect(target.querySelectorAll('.tick')).toHaveLength(3);
        });
    });

    describe('colour field', () => {
        it('a short entry expands to the full one', () => {
            const onColor = vi.fn();
            render({ onColor });

            fire(field<HTMLInputElement>('.hex-input'), '#abc', 'input');

            expect(onColor).toHaveBeenCalledWith('#aabbcc');
        });

        it('an entry without a hash sign is accepted', () => {
            const onColor = vi.fn();
            render({ onColor });

            fire(field<HTMLInputElement>('.hex-input'), '112233', 'input');

            expect(onColor).toHaveBeenCalledWith('#112233');
        });

        it('an unfinished entry is not passed to the owner', () => {
            const onColor = vi.fn();
            render({ onColor });

            fire(field<HTMLInputElement>('.hex-input'), '#12', 'input');

            expect(onColor).not.toHaveBeenCalled();
        });

        it('typed text stays in the field while it is being edited', () => {
            render();

            const input = field<HTMLInputElement>('.hex-input');
            fire(input, '#12', 'input');

            expect(input.value).toBe('#12');
        });
    });

    describe('step arrows', () => {
        it('each arrow gives the owner its own step', () => {
            const onStep = vi.fn();
            render({ onStep });

            field<HTMLButtonElement>('[aria-label="More"]').click();
            field<HTMLButtonElement>('[aria-label="Less"]').click();

            expect(onStep.mock.calls).toEqual([[1], [-1]]);
        });

        it('pressing an arrow does not move focus out of the field', () => {
            render();

            const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
            field<HTMLButtonElement>('[aria-label="More"]').dispatchEvent(press);

            expect(press.defaultPrevented).toBe(true);
        });
    });
});
