import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './buttons.fixture.svelte';

// `CloseButton` takes its label from the dictionary; `svelte-i18n` needs a locale to format.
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

describe('shared buttons', () => {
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
        return Array.from(target.querySelectorAll('button'));
    }

    it('every button has an accessible name', () => {
        const [text, icon, close] = render();

        expect(text.textContent?.trim()).toBe('Save');
        expect(icon.getAttribute('aria-label')).toBe('Rotate photo clockwise');
        expect(close.getAttribute('aria-label')).not.toBe('');
    });

    it('the accessible name is more detailed than the tooltip when set', () => {
        const [, icon] = render();

        expect(icon.getAttribute('title')).toBe('Rotate');
        expect(icon.getAttribute('aria-label')).toBe('Rotate photo clockwise');
    });

    it('disabled buttons do not call the handler', () => {
        const onclick = vi.fn();
        const buttons = render({ disabled: true, onclick });

        for (const button of buttons) {
            expect(button.disabled).toBe(true);
            button.click();
        }

        expect(onclick).not.toHaveBeenCalled();
    });

    it('a click on every button reaches the handler', () => {
        const onclick = vi.fn();
        const buttons = render({ onclick });

        for (const button of buttons) button.click();

        expect(onclick).toHaveBeenCalledTimes(3);
    });

    it('toggle state is announced only where it exists', () => {
        const [, iconPlain] = render();
        expect(iconPlain.getAttribute('aria-pressed')).toBeNull();

        unmount(instance!);
        instance = undefined;
        target.innerHTML = '';

        const [, iconOff] = render({ active: false });
        expect(iconOff.getAttribute('aria-pressed')).toBe('false');
    });

    it('an enabled toggle announces itself as pressed', () => {
        const [, icon] = render({ active: true });

        expect(icon.getAttribute('aria-pressed')).toBe('true');
    });
});
