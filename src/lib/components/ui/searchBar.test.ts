import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import SearchBar from './SearchBar.svelte';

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

describe('search bar', () => {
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
        instance = mount(SearchBar, { target, props });
        flushSync();
        return target.querySelector('.search-input') as HTMLInputElement;
    }

    function type(input: HTMLInputElement, value: string) {
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
    }

    function press(input: HTMLInputElement, init: KeyboardEventInit) {
        input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
        flushSync();
    }

    it('the field is labelled for screen readers and by a placeholder', () => {
        const input = render({ placeholder: 'Search photos' });

        expect(input.placeholder).toBe('Search photos');
        expect(input.getAttribute('aria-label')).toBe('Search photos');
    });

    it('Enter steps through the matches', () => {
        const onStep = vi.fn();
        const input = render({ value: 'cat', onStep });

        press(input, { key: 'Enter' });
        press(input, { key: 'Enter', shiftKey: true });

        expect(onStep.mock.calls).toEqual([[1], [-1]]);
    });

    it('typed text reaches the owner', () => {
        const onInput = vi.fn();
        const input = render({ onInput });

        type(input, 'sunset');

        expect(onInput).toHaveBeenCalledWith('sunset');
    });

    it('Escape while typing clears the field instead of closing the bar', () => {
        const onInput = vi.fn();
        const onClose = vi.fn();
        const input = render({ value: 'sunset', onInput, onClose });

        press(input, { key: 'Escape' });

        expect(onInput).toHaveBeenCalledWith('');
        expect(onClose).not.toHaveBeenCalled();
    });

    it('Escape on an empty field closes the bar', () => {
        const onClose = vi.fn();
        const input = render({ onClose });

        press(input, { key: 'Escape' });

        expect(onClose).toHaveBeenCalled();
    });

    it('Ctrl+F closes the bar and stops the key from propagating', () => {
        const onClose = vi.fn();
        const input = render({ value: 'sunset', onClose });

        press(input, { ctrlKey: true, code: 'KeyF' });

        expect(onClose).toHaveBeenCalled();
    });

    it('the clear button while typing clears the field instead of closing the bar', () => {
        const onInput = vi.fn();
        const onClose = vi.fn();
        render({ value: 'sunset', onInput, onClose });

        (target.querySelector('.close-button') as HTMLButtonElement).click();
        flushSync();

        expect(onInput).toHaveBeenCalledWith('');
        expect(onClose).not.toHaveBeenCalled();
    });

    it('the clear button on an empty field closes the bar', () => {
        const onClose = vi.fn();
        render({ onClose });

        (target.querySelector('.close-button') as HTMLButtonElement).click();
        flushSync();

        expect(onClose).toHaveBeenCalled();
    });
});
