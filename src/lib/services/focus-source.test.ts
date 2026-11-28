import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initFocusSource, isKeyboardFocus } from './focus-source';

describe('focus source', () => {
    let stop: () => void;
    let first: HTMLButtonElement;
    let second: HTMLButtonElement;

    beforeEach(() => {
        first = document.createElement('button');
        second = document.createElement('button');
        document.body.append(first, second);
        stop = initFocusSource();
    });

    afterEach(() => {
        stop();
        document.body.innerHTML = '';
        document.documentElement.removeAttribute('data-focus-source');
    });

    /** Mouse click: pointer event first, then focus, as in a browser. */
    function click(element: HTMLElement) {
        element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        element.focus();
    }

    function press(key: string) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }

    /** Window regains focus after Alt+Tab: same focused element, `focusin` fires again. */
    function refocusWindow(element: HTMLElement) {
        element.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    }

    it('a mouse click does not show the focus ring', () => {
        click(first);

        expect(isKeyboardFocus()).toBe(false);
    });

    it('a hotkey after a click does not bring the ring back', () => {
        click(first);
        press('z');

        expect(isKeyboardFocus()).toBe(false);
    });

    it('Alt+Tab with focus returning does not bring the ring back', () => {
        click(first);
        press('Alt');
        refocusWindow(first);

        expect(isKeyboardFocus()).toBe(false);
    });

    it('moving focus with a key shows the ring', () => {
        press('Tab');
        second.focus();

        expect(isKeyboardFocus()).toBe(true);
    });

    it('a click on empty space hides the ring shown by the keyboard', () => {
        press('Tab');
        second.focus();

        document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

        expect(isKeyboardFocus()).toBe(false);
    });
});
