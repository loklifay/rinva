import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FilterControls from './FilterControls.svelte';
import { defaultFilter, normalizeFilter, type Filter } from './types';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    // `ToggleGroup` uses it to remeasure the selected option highlight.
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

type Row = [field: string, label: string, min: number, max: number, step: number, unit: string];

/** Sliders of each filter top to bottom; Smart Sharpen is listed with the motion blur angle. */
const SLIDERS: [Filter, Row[]][] = [
    [
        defaultFilter('shadowsHighlights'),
        [
            ['shadowsAmount', 'amount', 0, 100, 1, '%'],
            ['shadowsTone', 'tone', 0, 100, 1, '%'],
            ['shadowsRadius', 'radius', 0, 250, 1, ' px'],
            ['highlightsAmount', 'amount', 0, 100, 1, '%'],
            ['highlightsTone', 'tone', 0, 100, 1, '%'],
            ['highlightsRadius', 'radius', 0, 250, 1, ' px']
        ]
    ],
    [
        { ...defaultFilter('smartSharpen'), remove: 'motion' } as Filter,
        [
            ['amount', 'amount', 0, 500, 1, '%'],
            ['radius', 'radius', 0.1, 64, 0.1, ' px'],
            ['noise', 'reduceNoise', 0, 100, 1, '%'],
            ['angle', 'angle', -180, 180, 1, '°']
        ]
    ],
    [
        defaultFilter('surfaceBlur'),
        [
            ['radius', 'radius', 1, 25, 1, ' px'],
            ['threshold', 'threshold', 2, 255, 1, '']
        ]
    ],
    [defaultFilter('highPass'), [['radius', 'radius', 0.1, 250, 0.1, ' px']]],
    [defaultFilter('gaussianBlur'), [['radius', 'radius', 0, 250, 0.1, ' px']]],
    [
        defaultFilter('unsharpMask'),
        [
            ['amount', 'amount', 0, 500, 1, '%'],
            ['radius', 'radius', 0.1, 250, 0.1, ' px'],
            ['threshold', 'threshold', 0, 255, 1, '']
        ]
    ],
    [
        defaultFilter('motionBlur'),
        [
            ['angle', 'angle', -180, 180, 1, '°'],
            ['distance', 'distance', 1, 500, 1, ' px']
        ]
    ],
    [defaultFilter('median'), [['radius', 'radius', 0, 25, 1, ' px']]],
    [defaultFilter('addNoise'), [['amount', 'amount', 0, 100, 1, '%']]],
    [defaultFilter('pixelate'), [['cellSize', 'cellSize', 1, 500, 1, ' px']]]
];

describe('filter fields', () => {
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

    function render(filter: Filter) {
        const onchange = vi.fn<(filter: Filter) => void>();
        if (instance) unmount(instance);
        instance = mount(FilterControls, { target, props: { filter, onchange } });
        flushSync();
        return onchange;
    }

    function sliders(): HTMLElement[] {
        return Array.from(target.querySelectorAll<HTMLElement>('.property-slider'));
    }

    function enter(slider: HTMLElement, value: string) {
        const input = slider.querySelector<HTMLInputElement>('.value-input');
        if (!input) throw new Error('no numeric field');
        input.value = value;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        flushSync();
    }

    it('labels, limits, step and units', () => {
        for (const [filter, rows] of SLIDERS) {
            render(filter);

            const shown = sliders().map((slider) => {
                const range = slider.querySelector<HTMLInputElement>('input[type="range"]');
                return [
                    slider.querySelector('.label')?.textContent,
                    Number(range?.min),
                    Number(range?.max),
                    Number(range?.step),
                    slider.querySelector('.unit')?.textContent ?? ''
                ];
            });

            expect(shown, filter.kind).toEqual(
                rows.map(([, label, min, max, step, unit]) => [
                    `designer.filters.${label}`,
                    min,
                    max,
                    step,
                    unit
                ])
            );
        }
    });

    it('out-of-range input writes its own field at the limit', () => {
        for (const [filter, rows] of SLIDERS) {
            rows.forEach(([field, , min, max], index) => {
                const middle = { ...filter, [field]: (min + max) / 2 } as Filter;
                const onchange = render(middle);

                enter(sliders()[index], '1e9');
                expect(onchange, `${filter.kind}.${field}`).toHaveBeenLastCalledWith({
                    ...middle,
                    [field]: max
                });

                enter(sliders()[index], '-1e9');
                expect(onchange, `${filter.kind}.${field}`).toHaveBeenLastCalledWith({
                    ...middle,
                    [field]: min
                });
            });
        }
    });

    it('slider limits survive parsing a saved filter', () => {
        for (const [filter, rows] of SLIDERS) {
            for (const [field, , min, max] of rows) {
                for (const edge of [min, max]) {
                    const stored = { ...filter, [field]: edge };

                    expect(normalizeFilter(stored), `${filter.kind}.${field}`).toEqual(stored);
                }
            }
        }
    });

    it('a double click returns each field to its default value', () => {
        for (const [filter, rows] of SLIDERS) {
            const defaults = defaultFilter(filter.kind) as unknown as Record<string, number>;

            rows.forEach(([field, , , max], index) => {
                const changed = { ...filter, [field]: max } as Filter;
                const onchange = render(changed);

                sliders()
                    [index].querySelector('input[type="range"]')
                    ?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

                expect(defaults[field], `${filter.kind}.${field}`).not.toBe(max);
                expect(onchange, `${filter.kind}.${field}`).toHaveBeenCalledWith({
                    ...changed,
                    [field]: defaults[field]
                });
            });
        }
    });
});
