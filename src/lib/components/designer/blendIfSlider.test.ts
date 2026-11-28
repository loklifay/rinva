import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { BlendIfRange } from '#lib/types/designer.js';
import BlendIfSlider from './BlendIfSlider.svelte';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

describe('"Blend If" slider', () => {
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

    function render(value: BlendIfRange) {
        const onchange = vi.fn<(value: BlendIfRange) => void>();
        instance = mount(BlendIfSlider, {
            target,
            props: { label: 'This Layer', channel: 'gray', value, onchange }
        });
        flushSync();
        const track = target.querySelector('.blend-if-track') as HTMLElement;
        track.getBoundingClientRect = () => ({ left: 0, width: 255 }) as DOMRect;
        const thumbs = [...target.querySelectorAll<HTMLElement>('[role="slider"]')];
        return { onchange, thumbs };
    }

    function press(thumb: HTMLElement, key: string, init: KeyboardEventInit = {}): void {
        thumb.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
    }

    function drag(thumb: HTMLElement, to: number, altKey = false): void {
        thumb.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, altKey }));
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: to }));
        window.dispatchEvent(new MouseEvent('mouseup'));
    }

    const NEUTRAL: BlendIfRange = { black: [0, 0], white: [255, 255] };

    it('each half has its own slider role with its neighbours as limits', () => {
        const { thumbs } = render({ black: [10, 40], white: [200, 230] });

        expect(
            thumbs.map((thumb) => [
                thumb.getAttribute('aria-valuemin'),
                thumb.getAttribute('aria-valuenow'),
                thumb.getAttribute('aria-valuemax')
            ])
        ).toEqual([
            ['0', '10', '40'],
            ['10', '40', '200'],
            ['40', '200', '230'],
            ['200', '230', '255']
        ]);
    });

    it('an arrow key moves the whole point, with Alt only its own half', () => {
        const { onchange, thumbs } = render(NEUTRAL);

        press(thumbs[1], 'ArrowRight', { shiftKey: true });
        press(thumbs[1], 'ArrowRight', { altKey: true });
        press(thumbs[2], 'ArrowLeft', { altKey: true });

        expect(onchange.mock.calls.map(([range]) => range)).toEqual([
            { black: [10, 10], white: [255, 255] },
            { black: [0, 1], white: [255, 255] },
            { black: [0, 0], white: [254, 255] }
        ]);
    });

    it('a split half moves on its own and does not cross the neighbouring point', () => {
        const { onchange, thumbs } = render({ black: [10, 40], white: [60, 230] });

        press(thumbs[0], 'Home');
        press(thumbs[1], 'End');

        expect(onchange.mock.calls.map(([range]) => range)).toEqual([
            { black: [0, 40], white: [60, 230] },
            { black: [10, 60], white: [60, 230] }
        ]);
    });

    it('dragging a whole point moves both halves', () => {
        const { onchange, thumbs } = render(NEUTRAL);

        drag(thumbs[0], 100);

        expect(onchange).toHaveBeenLastCalledWith({ black: [100, 100], white: [255, 255] });
    });

    it.each<[string, number, number, BlendIfRange]>([
        ['left', 0, 120, { black: [80, 120], white: [255, 255] }],
        ['right', 1, 30, { black: [30, 80], white: [255, 255] }]
    ])(
        'an Alt drag on the %s half detaches the half that lies in the step direction',
        (_name, index, to, expected) => {
            const { onchange, thumbs } = render({ black: [80, 80], white: [255, 255] });

            drag(thumbs[index], to, true);

            expect(onchange).toHaveBeenLastCalledWith(expected);
        }
    );
});
