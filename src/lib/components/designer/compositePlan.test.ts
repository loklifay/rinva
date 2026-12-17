import { describe, it, expect } from 'vitest';
import type { Layer, LayerGroup, PixelRect } from '#lib/types/designer.js';
import { newColorizeMask } from './colorizeMask';
import {
    compositeUnits,
    compositeWithCheckpoints,
    correctionPlacement,
    documentPrint,
    isVisibleAdjustment,
    maskRole,
    renderTree,
    unitRun,
    type Checkpoint,
    type CompositeUnit,
    type RenderItem
} from './compositePlan';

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

/** Renders the tree as `layer` and `group(contents)`. */
function shape(items: RenderItem[]): string {
    return items
        .map((item) =>
            item.kind === 'layer' ? item.layer.id : `${item.group.id}(${shape(item.items)})`
        )
        .join(',');
}

describe('document print', () => {
    const LIGHT = { angle: 120, altitude: 30 };

    it('changes when only the colorize result changes', () => {
        const hints = { ...layer('hints'), colorize: newColorizeMask() };
        const before = documentPrint([hints], [], LIGHT);

        const updated = {
            ...hints,
            colorize: { ...hints.colorize, colors: ['#ff0000'] }
        };

        expect(documentPrint([hints], [], LIGHT)).toBe(before);
        expect(documentPrint([updated], [], LIGHT)).not.toBe(before);
    });

    it('does not depend on names, locks and collapsed groups', () => {
        const before = documentPrint([layer('a', 'g')], [group('g')], LIGHT);

        const renamed = { ...layer('a', 'g'), name: 'Renamed', locked: true };
        const collapsed = { ...group('g'), collapsed: true };

        expect(documentPrint([renamed], [collapsed], LIGHT)).toBe(before);
    });
});

describe('flatten tree', () => {
    it('layers without groups follow the document order', () => {
        expect(shape(renderTree([layer('a'), layer('b')], []))).toBe('a,b');
    });

    it('a group takes the place of its first layer', () => {
        const tree = renderTree(
            [layer('a'), layer('b', 'g1'), layer('c'), layer('d', 'g1')],
            [group('g1')]
        );
        expect(shape(tree)).toBe('a,g1(b,d),c');
    });

    it('a nested group sits inside its parent', () => {
        const tree = renderTree(
            [layer('a', 'outer'), layer('b', 'inner')],
            [group('outer'), group('inner', 'outer')]
        );
        expect(shape(tree)).toBe('outer(a,inner(b))');
    });

    it('a group without layers does not enter the tree', () => {
        expect(shape(renderTree([layer('a')], [group('empty')]))).toBe('a');
    });

    /** The store rejects cycles, but a loaded project may contain them. */
    it('a cycle in the nesting does not send the traversal into a loop', () => {
        const tree = renderTree([layer('a', 'g1')], [group('g1', 'g2'), group('g2', 'g1')]);
        expect(shape(tree)).toContain('a');
    });

    it('a layer from a missing group stays at the root', () => {
        expect(shape(renderTree([layer('a', 'gone')], []))).toBe('a');
    });
});

function layerWith(id: string, patch: Partial<Layer>): Layer {
    return { ...layer(id), ...patch };
}

function adjustment(id: string, patch: Partial<Layer> = {}): Layer {
    return layerWith(id, { kind: 'adjustment', adjustment: { kind: 'invert' }, ...patch });
}

/** Renders a unit as what it executes and the layers in its series. */
function described(unit: CompositeUnit): string {
    const run = unitRun(unit);
    if (!run) return '-';
    if (run.kind === 'group') return `${run.placement}(${run.units.map(described).join(',')})`;
    return `${run.kind}:${[run.base, ...run.clipped].map((item) => item.id).join('+')}`;
}

function plan(layers: Layer[], groups: LayerGroup[] = []): string {
    return compositeUnits(renderTree(layers, groups)).map(described).join(' ');
}

describe('flatten plan', () => {
    it('a hidden base hides the series, a hidden clipped layer does not break it', () => {
        const layers = [
            layer('a'),
            layerWith('b', { clipped: true, visible: false }),
            layerWith('c', { clipped: true }),
            layerWith('d', { visible: false }),
            layerWith('e', { clipped: true })
        ];
        expect(plan(layers)).toBe('pixels:a+c -');
    });

    it('an adjustment layer acting as a base starts its own series', () => {
        expect(plan([adjustment('a'), layerWith('b', { clipped: true })])).toBe('adjustment:a+b');
    });

    it('a pass-through group blends before and after only below 100 %', () => {
        const layers = [layer('a', 'g1'), layer('b', 'g2'), layer('c', 'g3')];
        const groups = [
            { ...group('g1'), blendMode: 'pass-through' as const },
            { ...group('g2'), blendMode: 'pass-through' as const, opacity: 40 },
            { ...group('g3'), visible: false }
        ];
        expect(plan(layers, groups)).toBe('pass-through(pixels:a) pass-through-mix(pixels:b) -');
    });

    it('a mask in edit mode is shown, a disabled one does not cut', () => {
        expect(maskRole(layerWith('a', { maskVisible: true, maskEnabled: false }), true)).toBe(
            'shown'
        );
        expect(maskRole(layerWith('a', { maskEnabled: true }), true)).toBe('clips');
        expect(maskRole(layerWith('a', { maskEnabled: false }), true)).toBe('none');
        expect(maskRole(layerWith('a', { maskEnabled: true, maskVisible: true }), false)).toBe(
            'none'
        );
    });

    it('a per-pixel adjustment mode applies by replacement, a canvas mode by blending', () => {
        expect(correctionPlacement('normal')).toEqual({ kind: 'replace' });
        expect(correctionPlacement('linear-light')).toEqual({ kind: 'replace' });
        expect(correctionPlacement('screen')).toEqual({ kind: 'blend', mode: 'screen' });
        expect(correctionPlacement('dissolve')).toEqual({ kind: 'dissolve' });
    });
});

const RECT: PixelRect = { x: 0, y: 0, width: 4, height: 4 };

/** The executor logs what it is asked to do. */
function checkpointRun(
    units: CompositeUnit[],
    stored: Checkpoint<string>[],
    options: {
        damage?: { rect: PixelRect; layerIds: string[] };
        revisions?: Record<string, number>;
        editing?: string;
    } = {}
) {
    const log: string[] = [];
    const kept = compositeWithCheckpoints(
        {
            units,
            context: 'doc',
            damage: options.damage ?? null,
            out: RECT,
            editing: options.editing ?? null,
            inspected: null,
            costly: isVisibleAdjustment,
            revisionOf: (id) => String(options.revisions?.[id] ?? 0)
        },
        stored,
        {
            restore: (image) => log.push(`restore ${image}`),
            run: (slice) => log.push(`run ${slice.map(described).join(',')}`),
            store: (_, out) => {
                const image = `cp${log.length}${out ? '-rect' : ''}`;
                log.push(`store ${image}`);
                return image;
            }
        }
    );
    return { log, kept };
}

describe('flatten margins', () => {
    const units = compositeUnits(renderTree([layer('bg'), adjustment('blur'), layer('top')], []));

    it('a full rebuild creates a margin per adjustment layer', () => {
        const { log, kept } = checkpointRun(units, []);
        expect(log).toEqual(['run pixels:bg,adjustment:blur', 'store cp1', 'run pixels:top']);
        expect(kept.map((checkpoint) => checkpoint.units)).toEqual([2]);
    });

    it('an edit above an adjustment reuses the ready margin', () => {
        const { kept } = checkpointRun(units, []);
        const result = checkpointRun(units, kept, {
            damage: { rect: RECT, layerIds: ['top'] },
            revisions: { top: 1 }
        });
        expect(result.log).toEqual(['restore cp1', 'run pixels:top']);
        expect(result.kept).toEqual(kept);
    });

    it('an edit below an adjustment recomputes the margin for the rectangle', () => {
        const { kept } = checkpointRun(units, []);
        const { log } = checkpointRun(units, kept, {
            damage: { rect: RECT, layerIds: ['bg'] },
            revisions: { bg: 1 }
        });
        expect(log).toEqual(['run pixels:bg,adjustment:blur', 'store cp1-rect', 'run pixels:top']);
    });

    it('pixels below an adjustment changed without being marked - a partial rebuild drops the margin', () => {
        const { kept } = checkpointRun(units, []);
        const result = checkpointRun(units, kept, {
            damage: { rect: RECT, layerIds: ['top'] },
            revisions: { bg: 1 }
        });
        expect(result.log).toEqual(['run pixels:bg,adjustment:blur', 'run pixels:top']);
        expect(result.kept).toEqual([]);
    });

    it('a layer edited in a dialog gets a margin below it and none on top of it', () => {
        const { log } = checkpointRun(units, [], { editing: 'top' });
        expect(log).toEqual(['run pixels:bg,adjustment:blur', 'store cp1', 'run pixels:top']);
        expect(checkpointRun(units, [], { editing: 'blur' }).log).toEqual([
            'run pixels:bg',
            'store cp1',
            'run adjustment:blur,pixels:top'
        ]);
    });
});
