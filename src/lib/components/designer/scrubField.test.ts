import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ScrubField from './ScrubField.svelte';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

describe('designer scrub field', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        // jsdom has no animations, but the popup slider appears with a transition.
        Element.prototype.animate = vi.fn(
            () => ({ cancel: () => {}, finished: Promise.resolve() }) as unknown as Animation
        );
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    function render() {
        const onchange = vi.fn();
        instance = mount(ScrubField, {
            target,
            props: { value: 50, min: 0, max: 100, label: 'Size', onchange }
        });
        flushSync();
        return onchange;
    }

    function field(): HTMLElement {
        return target.querySelector('.scrub') as HTMLElement;
    }

    function press(key: string, shiftKey = false) {
        field().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, shiftKey }));
        flushSync();
    }

    it('keys step the same way as on a slider: with Shift by ten steps', () => {
        const onchange = render();

        press('ArrowUp');
        press('ArrowDown', true);
        press('PageUp');
        press('End');

        expect(onchange.mock.calls).toEqual([[51], [40], [60], [100]]);
    });

    it('Enter and Space open and close the slider under the field', () => {
        const onchange = render();

        press('Enter');
        expect(field().classList.contains('open')).toBe(true);
        press(' ');
        expect(field().classList.contains('open')).toBe(false);
        expect(onchange).not.toHaveBeenCalled();
    });
});
