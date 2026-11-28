import { describe, it, expect } from 'vitest';
import {
    MIN_GROUP_FLEX,
    SPLIT_EDGE,
    applyTabDrop,
    defaultLayout,
    headerDropTarget,
    insertTab,
    mergeAll,
    moveTab,
    railDropTarget,
    resizeBoundary,
    restoreLayout,
    shiftTab,
    splitTab,
    tabDropTarget
} from './panelLayout';

const TABS = ['layers', 'history', 'color', 'paths'] as const;
type Tab = (typeof TABS)[number];

function tabsOf(groups: { tabs: string[] }[]): string[][] {
    return groups.map((group) => group.tabs);
}

describe('right panel layout', () => {
    it('a saved layout from another version is reconciled with the current tabs', () => {
        const restored = restoreLayout<Tab>(
            [
                { tabs: ['history', 'gone', 'history'], active: 'gone', flex: 0.4 },
                { tabs: ['gone'], active: 'gone', flex: 0.6 },
                { tabs: ['layers'], active: 'layers', flex: Number.NaN }
            ],
            TABS
        );

        expect(tabsOf(restored)).toEqual([['history', 'color', 'paths'], ['layers']]);
        expect(restored[0].active).toBe('history');
        // A malformed fraction counts as 1, then both fractions are normalized to sum to 1.
        expect(restored[0].flex).toBeCloseTo(0.4 / 1.4);
        expect(restored[1].flex).toBeCloseTo(1 / 1.4);
    });

    it('fractions from settings sum to one and a thin group is raised to the minimum', () => {
        const restored = restoreLayout<Tab>(
            [
                { tabs: ['layers'], active: 'layers', flex: 0.001 },
                { tabs: ['history', 'color', 'paths'], active: 'history', flex: 0.3 }
            ],
            TABS
        );

        expect(restored[0].flex).toBeCloseTo(MIN_GROUP_FLEX);
        expect(restored[0].flex + restored[1].flex).toBeCloseTo(1);
    });

    it('an empty layout puts all tabs into one group', () => {
        expect(restoreLayout<Tab>([], TABS)).toEqual(defaultLayout(TABS));
    });

    it('a tab as a separate group is placed below its own group and takes an equal share', () => {
        const split = splitTab<Tab>(defaultLayout(TABS), 'color', 1);

        expect(tabsOf(split)).toEqual([['layers', 'history', 'paths'], ['color']]);
        expect(split.map((group) => group.flex)).toEqual([0.5, 0.5]);
        expect(split[1].active).toBe('color');
    });

    it('three groups split the height equally', () => {
        let groups = splitTab<Tab>(defaultLayout(TABS), 'color', 1);
        groups = splitTab(groups, 'paths', 2);

        expect(tabsOf(groups)).toEqual([['layers', 'history'], ['color'], ['paths']]);
        for (const group of groups) expect(group.flex).toBeCloseTo(1 / 3);
    });

    it('moving the last tab of a group removes the emptied group', () => {
        const split = splitTab<Tab>(defaultLayout(TABS), 'color', 1);
        const moved = moveTab(split, 'color', 0);

        expect(tabsOf(moved)).toEqual([['layers', 'history', 'paths', 'color']]);
        expect(moved[0].active).toBe('color');
    });

    it('after an emptied group is removed the remaining ones share the full height', () => {
        let groups = splitTab<Tab>(defaultLayout(TABS), 'color', 1);
        groups = splitTab(groups, 'paths', 2);
        const moved = moveTab(groups, 'paths', 0);

        expect(tabsOf(moved)).toEqual([['layers', 'history', 'paths'], ['color']]);
        expect(moved[0].flex + moved[1].flex).toBeCloseTo(1);
        expect(moved[0].flex).toBeCloseTo(0.5);
    });

    it('an active tab that leaves a group passes activity to its neighbor', () => {
        const groups = splitTab<Tab>(defaultLayout(TABS), 'paths', 1);
        const moved = moveTab(groups, 'layers', 1);

        expect(moved[0].active).toBe('history');
        expect(moved[1].active).toBe('layers');
    });

    it('merging into one group preserves the tab order', () => {
        const groups = splitTab<Tab>(defaultLayout(TABS), 'layers', 2);

        expect(tabsOf(mergeAll(groups))).toEqual([['history', 'color', 'paths', 'layers']]);
    });

    it('the border between groups does not squeeze the neighbor to zero', () => {
        const groups = splitTab<Tab>(defaultLayout(TABS), 'color', 1);
        const resized = resizeBoundary(groups, 1, 10);

        expect(resized[1].flex).toBeCloseTo(MIN_GROUP_FLEX);
        expect(resized[0].flex + resized[1].flex).toBeCloseTo(1);
    });

    it('the border stops at the minimum group height in pixels', () => {
        const groups = splitTab<Tab>(defaultLayout(TABS), 'color', 1);
        const resized = resizeBoundary(groups, 1, 10, 0.2);

        expect(resized[1].flex).toBeCloseTo(0.2);
    });
});

describe('tab drop target', () => {
    const SPANS = [
        { top: 0, bottom: 200 },
        { top: 210, bottom: 400 }
    ];
    const FROM_FIRST = { group: 0, alone: false };

    it('over the middle of another group the tab moves into it', () => {
        expect(tabDropTarget(300, SPANS, FROM_FIRST)).toEqual({ kind: 'into', group: 1 });
    });

    it('at the seam between groups and in the gap between them a new group is created at the border', () => {
        for (const y of [200 - SPLIT_EDGE, 205, 210 + SPLIT_EDGE - 1]) {
            expect(tabDropTarget(y, SPANS, FROM_FIRST)).toEqual({ kind: 'split', position: 1 });
        }
    });

    it('at the bottom edge of the last group and below it a new group is created at the bottom', () => {
        expect(tabDropTarget(400 - SPLIT_EDGE, SPANS, FROM_FIRST)).toEqual({
            kind: 'split',
            position: 2
        });
        expect(tabDropTarget(430, SPANS, FROM_FIRST)).toEqual({ kind: 'split', position: 2 });
    });

    it('at the top edge of the first group and above it a new group is created at the top', () => {
        const fromSecond = { group: 1, alone: false };
        for (const y of [-20, 0, SPLIT_EDGE - 1]) {
            expect(tabDropTarget(y, SPANS, fromSecond)).toEqual({ kind: 'split', position: 0 });
        }
        expect(tabDropTarget(SPLIT_EDGE, SPANS, fromSecond)).toEqual({ kind: 'into', group: 0 });
        expect(tabDropTarget(0, SPANS, { group: 0, alone: true })).toBeNull();
    });

    it('dropping above the first group moves the tab into a new group at the top', () => {
        const dropped = applyTabDrop<Tab>(defaultLayout(TABS), 'color', {
            kind: 'split',
            position: 0
        });

        expect(tabsOf(dropped)).toEqual([['color'], ['layers', 'history', 'paths']]);
        expect(dropped.map((group) => group.flex)).toEqual([0.5, 0.5]);
    });

    it('a move that changes nothing is not counted as a target', () => {
        expect(tabDropTarget(100, SPANS, FROM_FIRST)).toBeNull();
        const alone = { group: 1, alone: true };
        expect(tabDropTarget(205, SPANS, alone)).toBeNull();
        expect(tabDropTarget(430, SPANS, alone)).toBeNull();
        expect(tabDropTarget(100, SPANS, alone)).toEqual({ kind: 'into', group: 0 });
    });

    it('dropping on a border moves the tab into a new group between the neighbors', () => {
        const groups = splitTab<Tab>(defaultLayout(TABS), 'paths', 1);
        const dropped = applyTabDrop(groups, 'layers', { kind: 'split', position: 1 });

        expect(tabsOf(dropped)).toEqual([['history', 'color'], ['layers'], ['paths']]);
    });
});

describe('tab order in a group', () => {
    /** Adjacent 20-pixel buttons starting at `from`. */
    function row(count: number, from = 0) {
        return Array.from({ length: count }, (_, index) => ({
            start: from + index * 20,
            end: from + index * 20 + 20
        }));
    }

    it('the position is computed before the tab is removed: moving forward lands before the same neighbor', () => {
        const groups = defaultLayout(TABS);

        expect(tabsOf(insertTab<Tab>(groups, 'layers', 0, 3))).toEqual([
            ['history', 'color', 'layers', 'paths']
        ]);
        expect(tabsOf(insertTab<Tab>(groups, 'paths', 0, 0))).toEqual([
            ['paths', 'layers', 'history', 'color']
        ]);
        expect(insertTab<Tab>(groups, 'color', 0, 1)[0].active).toBe('color');
    });

    it('inserting into another group puts the tab in place and removes the emptied group', () => {
        const groups = splitTab<Tab>(defaultLayout(TABS), 'paths', 1);
        const placed = insertTab(groups, 'paths', 0, 1);

        expect(tabsOf(placed)).toEqual([['layers', 'paths', 'history', 'color']]);
        expect(placed[0].flex).toBeCloseTo(1);
    });

    it('shifting by one step does not leave the group bounds', () => {
        const groups = defaultLayout(TABS);

        expect(tabsOf(shiftTab<Tab>(groups, 'history', 1))).toEqual([
            ['layers', 'color', 'history', 'paths']
        ]);
        expect(tabsOf(shiftTab<Tab>(groups, 'history', -1))).toEqual([
            ['history', 'layers', 'color', 'paths']
        ]);
        expect(shiftTab<Tab>(groups, 'layers', -1)).toBe(groups);
        expect(shiftTab<Tab>(groups, 'paths', 1)).toBe(groups);
    });

    it('over the header the button midpoint picks the position, and a position on either side of the tab itself is not a target', () => {
        const source = { group: 0, slot: 1 };

        expect(headerDropTarget(55, 0, row(4), source)).toEqual({
            kind: 'insert',
            group: 0,
            slot: 3
        });
        expect(headerDropTarget(90, 0, row(4), source)).toEqual({
            kind: 'insert',
            group: 0,
            slot: 4
        });
        expect(headerDropTarget(5, 0, row(4), source)).toEqual({
            kind: 'insert',
            group: 0,
            slot: 0
        });
        for (const x of [15, 45]) expect(headerDropTarget(x, 0, row(4), source)).toBeNull();
    });

    it('on the rail a pointer over the line between groups targets the nearer one', () => {
        const rail = [row(2, 0), row(2, 60)];
        const source = { group: 0, slot: 0 };

        expect(railDropTarget(45, rail, source)).toEqual({ kind: 'insert', group: 0, slot: 2 });
        expect(railDropTarget(55, rail, source)).toEqual({ kind: 'insert', group: 1, slot: 0 });
        expect(railDropTarget(200, rail, source)).toEqual({ kind: 'insert', group: 1, slot: 2 });
        expect(railDropTarget(5, rail, source)).toBeNull();
    });

    it('dropping on a position reorders the tab', () => {
        const dropped = applyTabDrop<Tab>(defaultLayout(TABS), 'color', {
            kind: 'insert',
            group: 0,
            slot: 0
        });

        expect(tabsOf(dropped)).toEqual([['color', 'layers', 'history', 'paths']]);
    });
});
