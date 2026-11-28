import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import HsvPicker from './HsvPicker.svelte';

describe('colour square picker', () => {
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

    function render(onchange: (hex: string) => void, oncommit: (hex: string) => void) {
        instance = mount(HsvPicker, {
            target,
            props: { value: '#ff0000', areaLabel: 'area', hueLabel: 'hue', onchange, oncommit }
        });
        flushSync();
        return target.querySelector('.hsv-area') as HTMLElement;
    }

    it('a drag reports the choice once, on release', () => {
        const onchange = vi.fn();
        const oncommit = vi.fn();
        const area = render(onchange, oncommit);

        area.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 0 }));
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1 }));
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: 2 }));
        expect(oncommit).not.toHaveBeenCalled();

        window.dispatchEvent(new MouseEvent('mouseup'));

        expect(onchange).toHaveBeenCalledTimes(3);
        expect(oncommit).toHaveBeenCalledTimes(1);
        expect(oncommit).toHaveBeenCalledWith(onchange.mock.lastCall?.[0]);
    });

    it('a held arrow key reports the choice on key release', () => {
        const onchange = vi.fn();
        const oncommit = vi.fn();
        const area = render(onchange, oncommit);

        for (let i = 0; i < 3; i++) {
            area.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        }
        area.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));

        expect(onchange).toHaveBeenCalledTimes(3);
        expect(oncommit).toHaveBeenCalledTimes(1);
    });

    it('a key that did not change the colour does not count as a choice', () => {
        const oncommit = vi.fn();
        const area = render(vi.fn(), oncommit);

        area.dispatchEvent(new KeyboardEvent('keyup', { key: 'Tab', bubbles: true }));

        expect(oncommit).not.toHaveBeenCalled();
    });
});
