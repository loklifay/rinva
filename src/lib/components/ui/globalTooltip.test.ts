import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './globalTooltip.fixture.svelte';

describe('focus tooltip', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        document.documentElement.setAttribute('data-focus-source', 'keyboard');
        target = document.createElement('div');
        document.body.append(target);
        instance = mount(Fixture, { target });
        flushSync();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        document.documentElement.removeAttribute('data-focus-source');
    });

    function tooltip(): HTMLElement {
        return document.querySelector('.global-tooltip') as HTMLElement;
    }

    /** The tooltip moves `title` off the button and keeps it in `aria-label`. */
    function button(label: string): HTMLButtonElement {
        return document.querySelector(`button[aria-label="${label}"], button[title="${label}"]`)!;
    }

    // Chromium fires focusout for a removed button synchronously mid Svelte update; jsdom does
    // not, so the harness dispatches it.
    it('disappears when the focused element is removed from the markup', async () => {
        vi.spyOn(Element.prototype, 'remove').mockImplementation(function (this: Element) {
            const focused = document.activeElement;
            if (focused && this.contains(focused)) {
                focused.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
            }
            this.parentNode?.removeChild(this);
        });
        button('Close').focus();
        flushSync();
        expect(tooltip().classList.contains('visible')).toBe(true);

        expect(() => {
            (instance as { removeButton(): void } | undefined)?.removeButton();
            flushSync();
        }).not.toThrow();
        await Promise.resolve();
        flushSync();

        expect(tooltip().classList.contains('visible')).toBe(false);
    });

    it('moving focus to a neighbour shows its tooltip', async () => {
        button('Close').focus();
        button('Neighbour').focus();
        await Promise.resolve();
        flushSync();

        expect(tooltip().classList.contains('visible')).toBe(true);
        expect(tooltip().textContent?.trim()).toBe('Neighbour');
    });
});
