import { describe, it, expect } from 'vitest';
import type { ToolbarItemConfig } from '#lib/types/index.js';
import {
    moveItem,
    stepItem,
    toggleVisible,
    setPriority,
    removeItem,
    insertItem,
    appendItem,
    nextSeparatorId,
    type ZoneMap
} from './layout';

const shown = (...ids: string[]): ToolbarItemConfig[] => ids.map((id) => ({ id, visible: true }));

const ids = (items: ToolbarItemConfig[]) => items.map((i) => i.id);

function zones(left: string[] = [], center: string[] = [], right: string[] = []): ZoneMap {
    return { left: shown(...left), center: shown(...center), right: shown(...right) };
}

describe('moveItem', () => {
    it('moves left within a zone', () => {
        const out = moveItem(zones(['a', 'b', 'c']), 'left', 2, 'left', 0);
        expect(ids(out.left)).toEqual(['c', 'a', 'b']);
    });

    it('moves right within a zone, adjusting for the removal', () => {
        const out = moveItem(zones(['a', 'b', 'c']), 'left', 0, 'left', 2);
        expect(ids(out.left)).toEqual(['b', 'a', 'c']);
    });

    it('moves to the end of a zone', () => {
        const out = moveItem(zones(['a', 'b', 'c']), 'left', 0, 'left', 3);
        expect(ids(out.left)).toEqual(['b', 'c', 'a']);
    });

    it('moving to its own position changes nothing', () => {
        const out = moveItem(zones(['a', 'b', 'c']), 'left', 1, 'left', 1);
        expect(ids(out.left)).toEqual(['a', 'b', 'c']);
    });

    it('moves between zones without an index adjustment', () => {
        const out = moveItem(zones(['a', 'b'], ['x', 'y']), 'left', 0, 'center', 1);
        expect(ids(out.left)).toEqual(['b']);
        expect(ids(out.center)).toEqual(['x', 'a', 'y']);
    });

    it('does not mutate the source layout', () => {
        const before = zones(['a', 'b']);
        moveItem(before, 'left', 0, 'left', 2);
        expect(ids(before.left)).toEqual(['a', 'b']);
    });

    it('a nonexistent index does not break the layout', () => {
        const out = moveItem(zones(['a']), 'left', 5, 'center', 0);
        expect(ids(out.left)).toEqual(['a']);
        expect(ids(out.center)).toEqual([]);
    });

    it('keeps the hidden flag when moving', () => {
        const src: ZoneMap = {
            left: [{ id: 'a', visible: false }],
            center: [],
            right: []
        };
        const out = moveItem(src, 'left', 0, 'center', 0);
        expect(out.center[0]).toEqual({ id: 'a', visible: false });
    });
});

describe('stepItem', () => {
    it('swaps neighbors within a zone', () => {
        const out = stepItem(zones(['a', 'b', 'c']), 'left', 1, 1);
        expect(ids(out.left)).toEqual(['a', 'c', 'b']);
    });

    it('past the right edge of a zone moves to the start of the next one', () => {
        const out = stepItem(zones(['a', 'b'], ['x']), 'left', 1, 1);
        expect(ids(out.left)).toEqual(['a']);
        expect(ids(out.center)).toEqual(['b', 'x']);
    });

    it('past the left edge of a zone moves to the end of the previous one', () => {
        const out = stepItem(zones(['a'], ['x', 'y']), 'center', 0, -1);
        expect(ids(out.left)).toEqual(['a', 'x']);
        expect(ids(out.center)).toEqual(['y']);
    });

    it('past the edge of the outermost zones the item stays put', () => {
        const first = stepItem(zones(['a']), 'left', 0, -1);
        expect(ids(first.left)).toEqual(['a']);

        const last = stepItem(zones([], [], ['z']), 'right', 0, 1);
        expect(ids(last.right)).toEqual(['z']);
    });
});

describe('visibility and contents', () => {
    it('toggleVisible flips the flag without touching the position', () => {
        const out = toggleVisible(zones(['a', 'b']), 'left', 1);
        expect(out.left[1]).toEqual({ id: 'b', visible: false });
        expect(ids(out.left)).toEqual(['a', 'b']);
    });

    it('removeItem removes by index', () => {
        expect(ids(removeItem(zones(['a', 'b', 'c']), 'left', 1).left)).toEqual(['a', 'c']);
    });

    it('insertItem inserts a visible item at the index', () => {
        const out = insertItem(zones(['a', 'c']), 'b', 'left', 1);
        expect(ids(out.left)).toEqual(['a', 'b', 'c']);
        expect(out.left[1].visible).toBe(true);
    });

    it('appendItem appends to the end of a zone', () => {
        expect(ids(appendItem(zones(['a']), 'b', 'left').left)).toEqual(['a', 'b']);
    });
});

describe('setPriority', () => {
    it('stores a weight that differs from the action default weight', () => {
        const out = setPriority(zones(['gallery']), 'left', 0, 97);
        expect(out.left[0]).toEqual({ id: 'gallery', visible: true, priority: 97 });
    });

    it('a weight equal to the default is removed from the layout', () => {
        const custom = setPriority(zones(['gallery']), 'left', 0, 97);
        const back = setPriority(custom, 'left', 0, 88);
        expect(back.left[0]).toEqual({ id: 'gallery', visible: true });
    });

    it('rounds and clamps the weight to 0–100', () => {
        expect(setPriority(zones(['gallery']), 'left', 0, 140).left[0].priority).toBe(100);
        expect(setPriority(zones(['gallery']), 'left', 0, -3).left[0].priority).toBe(0);
        expect(setPriority(zones(['gallery']), 'left', 0, 41.6).left[0].priority).toBe(42);
    });

    it('does not set a weight on a separator', () => {
        const out = setPriority(zones(['separator:1']), 'left', 0, 50);
        expect(out.left[0]).toEqual({ id: 'separator:1', visible: true });
    });
});

describe('nextSeparatorId', () => {
    it('numbers from one on an empty layout', () => {
        expect(nextSeparatorId(zones())).toBe('separator:1');
    });

    it('continues from the maximum across all zones', () => {
        const out = nextSeparatorId(zones(['separator:1'], ['separator:7'], ['separator:3']));
        expect(out).toBe('separator:8');
    });

    it('does not conflict with action ids', () => {
        expect(nextSeparatorId(zones(['settings', 'gallery']))).toBe('separator:1');
    });

    it('ignores separators with a non-numeric suffix', () => {
        expect(nextSeparatorId(zones(['separator:x', 'separator:2']))).toBe('separator:3');
    });
});
