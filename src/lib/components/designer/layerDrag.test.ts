import { describe, it, expect } from 'vitest';
import type { Layer, LayerGroup } from '#lib/types/designer.js';
import { applyLayerDrop, dropPlace, edgeOrder, groupedOrder, steppedOrder } from './layerDrag';

function layer(id: string, groupId: string | null = null): Layer {
    return {
        id,
        name: id,
        kind: 'raster',
        visible: true,
        opacity: 100,
        blendMode: 'normal',
        locked: false,
        canvas: null,
        mask: null,
        maskEnabled: false,
        maskVisible: false,
        groupId,
        adjustment: null,
        text: null,
        shape: null,
        smart: null,
        clipped: false,
        style: null
    };
}

function group(id: string, parentId: string | null = null): LayerGroup {
    return {
        id,
        name: id,
        visible: true,
        collapsed: false,
        opacity: 100,
        blendMode: 'normal',
        parentId
    };
}

function order(layers: Layer[] | null): [string, string | null][] | null {
    return layers?.map((item) => [item.id, item.groupId]) ?? null;
}

describe('moving a layer in the panel', () => {
    it('the upper half of a row places above it, the lower half below it', () => {
        expect(dropPlace('layer', 4, 20)).toBe('above');
        expect(dropPlace('layer', 15, 20)).toBe('below');
    });

    it('a group header gives everything except a narrow strip at the top to "inside"', () => {
        expect(dropPlace('group', 2, 20)).toBe('above');
        expect(dropPlace('group', 8, 20)).toBe('into');
    });

    it('a layer dropped above a neighbour goes higher than it in the stack', () => {
        const layers = [layer('a'), layer('b'), layer('c')];

        const next = applyLayerDrop(layers, [], ['a'], {
            kind: 'layer',
            layerId: 'c',
            place: 'above'
        });

        expect(order(next)).toEqual([
            ['b', null],
            ['c', null],
            ['a', null]
        ]);
    });

    it('a layer dropped next to a group layer joins the group', () => {
        const layers = [layer('a'), layer('b', 'g'), layer('c', 'g')];

        const next = applyLayerDrop(layers, [group('g')], ['a'], {
            kind: 'layer',
            layerId: 'b',
            place: 'above'
        });

        expect(order(next)).toEqual([
            ['b', 'g'],
            ['a', 'g'],
            ['c', 'g']
        ]);
    });

    it('into a group goes to the top of its contents, including nested groups', () => {
        const layers = [layer('a'), layer('b', 'g'), layer('c', 'inner'), layer('d')];
        const groups = [group('g'), group('inner', 'g')];

        const next = applyLayerDrop(layers, groups, ['d'], {
            kind: 'group',
            groupId: 'g',
            place: 'into'
        });

        expect(order(next)).toEqual([
            ['a', null],
            ['b', 'g'],
            ['c', 'inner'],
            ['d', 'g']
        ]);
    });

    it('above the header of a nested group the layer goes into its parent', () => {
        const layers = [layer('a'), layer('b', 'inner')];
        const groups = [group('g'), group('inner', 'g')];

        const next = applyLayerDrop(layers, groups, ['a'], {
            kind: 'group',
            groupId: 'inner',
            place: 'above'
        });

        expect(order(next)).toEqual([
            ['b', 'inner'],
            ['a', 'g']
        ]);
    });

    it('dropping at the previous position creates no history step', () => {
        const layers = [layer('a'), layer('b')];

        expect(
            applyLayerDrop(layers, [], ['a'], { kind: 'layer', layerId: 'b', place: 'below' })
        ).toBeNull();
        expect(
            applyLayerDrop(layers, [], ['a'], { kind: 'layer', layerId: 'a', place: 'above' })
        ).toBeNull();
    });

    it('a selection of several layers moves as one block in the original order', () => {
        const layers = [layer('a'), layer('b'), layer('c'), layer('d', 'g'), layer('e', 'g')];

        const next = applyLayerDrop(layers, [group('g')], ['c', 'a'], {
            kind: 'layer',
            layerId: 'd',
            place: 'above'
        });

        expect(order(next)).toEqual([
            ['b', null],
            ['d', 'g'],
            ['a', 'g'],
            ['c', 'g'],
            ['e', 'g']
        ]);
    });

    it('dropping onto a layer from the selection itself creates no history step', () => {
        const layers = [layer('a'), layer('b'), layer('c')];

        expect(
            applyLayerDrop(layers, [], ['a', 'b'], { kind: 'layer', layerId: 'b', place: 'above' })
        ).toBeNull();
    });
});

describe('group contents are contiguous', () => {
    it('a split group is gathered at its top layer', () => {
        const layers = [layer('a', 'g'), layer('b'), layer('c', 'g'), layer('d')];

        expect(order(groupedOrder(layers, [group('g')]))).toEqual([
            ['b', null],
            ['a', 'g'],
            ['c', 'g'],
            ['d', null]
        ]);
    });

    it('a nested group is gathered inside its parent', () => {
        const layers = [layer('a', 'inner'), layer('b', 'outer'), layer('c'), layer('d', 'outer')];
        const groups = [group('outer'), group('inner', 'outer')];

        expect(order(groupedOrder(layers, groups))).toEqual([
            ['c', null],
            ['a', 'inner'],
            ['b', 'outer'],
            ['d', 'outer']
        ]);
    });

    it('an order without gaps stays the same array', () => {
        const layers = [layer('a'), layer('b', 'g'), layer('c', 'g')];

        expect(groupedOrder(layers, [group('g')])).toBe(layers);
    });
});

describe('stepping a layer through the stack', () => {
    it('a layer steps over a group in its way as a whole', () => {
        const layers = [layer('a'), layer('b', 'g'), layer('c', 'g'), layer('d')];

        expect(order(steppedOrder(layers, [group('g')], 'a', 'up'))).toEqual([
            ['b', 'g'],
            ['c', 'g'],
            ['a', null],
            ['d', null]
        ]);
        expect(order(steppedOrder(layers, [group('g')], 'd', 'down'))).toEqual([
            ['a', null],
            ['d', null],
            ['b', 'g'],
            ['c', 'g']
        ]);
    });

    it('inside a group the layer swaps places with its group neighbour', () => {
        const layers = [layer('a', 'g'), layer('b', 'g')];

        expect(order(steppedOrder(layers, [group('g')], 'a', 'up'))).toEqual([
            ['b', 'g'],
            ['a', 'g']
        ]);
    });

    it('from the edge of a group the layer exits to its parent level, staying in place', () => {
        const layers = [layer('a', 'inner'), layer('b', 'outer')];
        const groups = [group('outer'), group('inner', 'outer')];

        expect(order(steppedOrder(layers, groups, 'a', 'up'))).toEqual([
            ['a', 'outer'],
            ['b', 'outer']
        ]);
        expect(order(steppedOrder(layers, groups, 'b', 'up'))).toEqual([
            ['a', 'inner'],
            ['b', null]
        ]);
    });

    it('a root layer has nowhere to step beyond the stack edge', () => {
        const layers = [layer('a'), layer('b')];

        expect(steppedOrder(layers, [], 'a', 'down')).toBeNull();
        expect(steppedOrder(layers, [], 'b', 'up')).toBeNull();
    });
});

describe('layer to the level edge', () => {
    it('at the root a layer goes above all others, stepping over whole groups', () => {
        const layers = [layer('a'), layer('b', 'g'), layer('c', 'g'), layer('d')];

        expect(order(edgeOrder(layers, [group('g')], 'a', 'up'))).toEqual([
            ['b', 'g'],
            ['c', 'g'],
            ['d', null],
            ['a', null]
        ]);
    });

    it('a group layer goes to the group edge and does not leave the group', () => {
        const layers = [layer('a'), layer('b', 'g'), layer('c', 'g'), layer('d', 'g')];

        expect(order(edgeOrder(layers, [group('g')], 'd', 'down'))).toEqual([
            ['a', null],
            ['d', 'g'],
            ['b', 'g'],
            ['c', 'g']
        ]);
        expect(edgeOrder(layers, [group('g')], 'b', 'down')).toBeNull();
    });
});
