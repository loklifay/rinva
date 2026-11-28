import { describe, it, expect } from 'vitest';
import { collapseToFit, pruneSeparators, type CollapseItem } from './collapse';

const button = (key: string, priority: number, width = 30): CollapseItem => ({
    key,
    width,
    priority,
    inMenu: true
});

const widget = (key: string, priority: number, width = 80): CollapseItem => ({
    key,
    width,
    priority,
    inMenu: false
});

const separator = (key: string): CollapseItem => ({
    key,
    width: 10,
    priority: null,
    inMenu: false
});

function fit(zones: CollapseItem[][], available: number): string[] {
    return [
        ...collapseToFit({ zones, itemGap: 0, zoneGap: 0, available, overflowWidth: 30 })
    ].sort();
}

describe('pruneSeparators', () => {
    const isSeparator = (id: string) => id.startsWith('|');

    it('removes separators at the edges', () => {
        expect(pruneSeparators(['|1', 'a', '|2'], isSeparator)).toEqual(['a']);
    });

    it('collapses consecutive separators into one', () => {
        expect(pruneSeparators(['a', '|1', '|2', 'b'], isSeparator)).toEqual(['a', '|1', 'b']);
    });

    it('keeps a separator between two items', () => {
        expect(pruneSeparators(['a', '|1', 'b'], isSeparator)).toEqual(['a', '|1', 'b']);
    });
});

describe('collapseToFit', () => {
    it('removes nothing when there is enough room', () => {
        expect(fit([[button('a', 50)], [button('b', 50)], [button('c', 50)]], 90)).toEqual([]);
    });

    it('removes the lowest-priority item first and accounts for the "More" button', () => {
        // 4 * 30 = 120 > 100; without "c" it is 90 plus 30 for "More", so "a" goes too.
        const zones = [[button('a', 20), button('b', 90)], [], [button('c', 10), button('d', 90)]];
        expect(fit(zones, 100)).toEqual(['a', 'c']);
    });

    it('does not reserve room for "More" when only a widget collapsed', () => {
        // Without the slider exactly 60 remains; "More" with an empty menu is not needed.
        const zones = [[button('a', 90)], [], [widget('slider', 10), button('b', 90)]];
        expect(fit(zones, 60)).toEqual(['slider']);
    });

    it('with equal priority removes the rightmost item', () => {
        const zones = [[button('a', 50)], [button('b', 50)], [button('c', 50)]];
        expect(fit(zones, 60)).toEqual(['b', 'c']);
    });

    it('removes neighbors of the same priority within a group together', () => {
        const zones = [[button('left', 80), button('right', 80), button('keep', 90)], [], []];
        expect(fit(zones, 80)).toEqual(['left', 'right']);
    });

    it('does not link equal priorities across a separator', () => {
        const zones = [
            [button('a', 50), separator('|1'), button('b', 50, 60), button('keep', 90)],
            [],
            []
        ];
        // 30 + 10 + 60 + 30 = 130; without "b" it is 30 + 10 + 30 plus 30 for "More".
        expect(fit(zones, 110)).toEqual(['b']);
    });

    it('removes a separator left without a neighbor', () => {
        const zones = [[button('keep', 90), separator('|1'), button('drop', 10)], [], []];
        expect(fit(zones, 60)).toEqual(['drop', '|1']);
    });

    it('counts gaps between items and zones, including empty zones', () => {
        // Left 30 + 4 + 30, right 30, two zone gaps of 10: 114 in total.
        const zones = [[button('a', 90), button('a2', 90)], [], [button('b', 50)]];
        const input = { zones, itemGap: 4, zoneGap: 10, overflowWidth: 20 };
        expect([...collapseToFit({ ...input, available: 114 })]).toEqual([]);
        expect([...collapseToFit({ ...input, available: 113 })]).toEqual(['b']);
    });

    it('collapses everything when even the most important item does not fit', () => {
        expect(fit([[button('a', 100)], [], []], 10)).toEqual(['a']);
    });
});
