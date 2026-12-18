import type { IconName } from '#lib/icons.js';
import type { Layer, PixelRect, Point, SelectionData } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { context2d } from './canvas2d';
import { layerBounds } from './layerBounds';
import { unionRect } from './pixelRect';
import { bumpLayerPixels } from './pixelRevisions';
import { isVectorLayer, multiplyAffine, transformedVector, translation } from './vectorLayers';

/**
 * Layer alignment and distribution, like the Photoshop Move-tool options bar. The shift
 * calculations are pure functions over bounds; [`arrangeLayers`] applies them in one history step.
 */

export const ALIGN_KINDS = ['left', 'centerX', 'right', 'top', 'centerY', 'bottom'] as const;
export type AlignKind = (typeof ALIGN_KINDS)[number];

export const DISTRIBUTE_KINDS = ['centerX', 'centerY', 'spaceX', 'spaceY'] as const;
export type DistributeKind = (typeof DISTRIBUTE_KINDS)[number];

export const ALIGN_ICONS: Record<AlignKind, IconName> = {
    left: 'alignLeftEdges',
    centerX: 'alignCentersX',
    right: 'alignRightEdges',
    top: 'alignTopEdges',
    centerY: 'alignCentersY',
    bottom: 'alignBottomEdges'
};

export const DISTRIBUTE_ICONS: Record<DistributeKind, IconName> = {
    centerX: 'distributeCentersX',
    centerY: 'distributeCentersY',
    spaceX: 'distributeSpaceX',
    spaceY: 'distributeSpaceY'
};

export type ArrangeRequest =
    { mode: 'align'; kind: AlignKind } | { mode: 'distribute'; kind: DistributeKind };

/** Distribution needs at least one rectangle between the outermost two. */
export const MIN_DISTRIBUTE_UNITS = 3;

type Axis = 'x' | 'y';

function start(rect: PixelRect, axis: Axis): number {
    return axis === 'x' ? rect.x : rect.y;
}

function length(rect: PixelRect, axis: Axis): number {
    return axis === 'x' ? rect.width : rect.height;
}

function shiftAlong(axis: Axis, delta: number): Point {
    return axis === 'x' ? { x: delta, y: 0 } : { x: 0, y: delta };
}

const ALIGNMENT: Record<AlignKind, { axis: Axis; at: number }> = {
    left: { axis: 'x', at: 0 },
    centerX: { axis: 'x', at: 0.5 },
    right: { axis: 'x', at: 1 },
    top: { axis: 'y', at: 0 },
    centerY: { axis: 'y', at: 0.5 },
    bottom: { axis: 'y', at: 1 }
};

/** Shifts that put each rectangle's edge or center on the same edge or center of `reference`. */
export function alignShifts(
    boxes: readonly PixelRect[],
    kind: AlignKind,
    reference: PixelRect
): Point[] {
    const { axis, at } = ALIGNMENT[kind];
    const target = start(reference, axis) + length(reference, axis) * at;
    return boxes.map((box) => shiftAlong(axis, target - start(box, axis) - length(box, axis) * at));
}

/** Shifts that space rectangles evenly (centers or gaps) between the outermost, which stay put. */
export function distributeShifts(boxes: readonly PixelRect[], kind: DistributeKind): Point[] {
    const shifts = boxes.map(() => ({ x: 0, y: 0 }));
    if (boxes.length < MIN_DISTRIBUTE_UNITS) return shifts;
    const axis: Axis = kind === 'centerX' || kind === 'spaceX' ? 'x' : 'y';
    const center = (box: PixelRect) => start(box, axis) + length(box, axis) / 2;
    const key = kind.startsWith('center') ? center : (box: PixelRect) => start(box, axis);
    const order = boxes.map((_, index) => index).sort((a, b) => key(boxes[a]) - key(boxes[b]));
    const first = boxes[order[0]];
    const last = boxes[order[order.length - 1]];
    const steps = order.length - 1;

    if (kind.startsWith('center')) {
        const step = (center(last) - center(first)) / steps;
        order.forEach((index, position) => {
            const box = boxes[index];
            shifts[index] = shiftAlong(axis, center(first) + step * position - center(box));
        });
        return shifts;
    }

    const span = start(last, axis) + length(last, axis) - start(first, axis);
    const occupied = order.reduce((sum, index) => sum + length(boxes[index], axis), 0);
    const gap = (span - occupied) / steps;
    let cursor = start(first, axis);
    for (const index of order) {
        const box = boxes[index];
        shifts[index] = shiftAlong(axis, cursor - start(box, axis));
        cursor += length(box, axis) + gap;
    }
    return shifts;
}

/** Selected layers merged with their links, so linked layers move as one. */
export interface ArrangeUnit {
    layers: Layer[];
    bounds: PixelRect;
}

export function arrangeUnits(): ArrangeUnit[] {
    const units = new Map<string, Layer[]>();
    for (const layer of designerStore.selectedLayers()) {
        const key = layer.linkId ?? layer.id;
        if (units.has(key)) continue;
        units.set(key, layer.linkId ? designerStore.linkedLayers(layer.id).concat(layer) : [layer]);
    }
    const result: ArrangeUnit[] = [];
    for (const layers of units.values()) {
        let bounds: PixelRect | null = null;
        for (const layer of layers) {
            const box = layerBounds(layer);
            if (box) bounds = unionRect(bounds, box);
        }
        if (bounds) result.push({ layers, bounds });
    }
    return result;
}

/** Number of alignment units among the selected layers, counted without pixel scans. */
export function arrangeUnitCount(selected: readonly Layer[]): number {
    const keys = new Set<string>();
    for (const layer of selected) {
        if (layer.canvas || isVectorLayer(layer)) keys.add(layer.linkId ?? layer.id);
    }
    return keys.size;
}

function canShift(layer: Layer): boolean {
    if (layer.locked || layer.lockPosition) return false;
    return isVectorLayer(layer) || (layer.kind === 'raster' && layer.canvas !== null);
}

function isShift({ x, y }: Point): boolean {
    return Math.abs(x) >= 1e-9 || Math.abs(y) >= 1e-9;
}

/**
 * A vector layer shifts by its matrix, losslessly for fractions. A raster layer is redrawn on a new
 * canvas, because history keeps the old one as the "before" side. `carried` is the shift of a
 * clone's source, which already moves what the clone shows.
 */
function shiftLayer(layer: Layer, shift: Point, carried: Point): boolean {
    if (!isShift(shift) && !isShift(carried)) return false;
    if (isVectorLayer(layer)) {
        const moved = transformedVector(layer, translation(shift.x, shift.y));
        if (moved.clone) {
            moved.clone = {
                ...moved.clone,
                transform: multiplyAffine(
                    moved.clone.transform,
                    translation(-carried.x, -carried.y)
                )
            };
        }
        designerStore.setLayerVector(layer.id, moved);
        return true;
    }
    const { canvas } = layer;
    if (!canvas) return false;
    const moved = new OffscreenCanvas(canvas.width, canvas.height);
    context2d(moved).drawImage(canvas, shift.x, shift.y);
    designerStore.replaceLayerCanvas(layer.id, moved);
    bumpLayerPixels(layer.id);
    return true;
}

export interface ArrangeDeps {
    width: number;
    height: number;
    selection: SelectionData | null;
    composite: () => void;
    history: (action: 'align' | 'distribute') => void;
}

/** Reference for a unit: the selection, else the canvas; several units use their common bounds. */
function alignReference(units: readonly ArrangeUnit[], deps: ArrangeDeps): PixelRect {
    const [first, ...rest] = units;
    if (rest.length > 0)
        return rest.reduce((box, unit) => unionRect(box, unit.bounds), first.bounds);
    const selection = deps.selection;
    if (selection && !selection.inverted) return selection.bounds;
    return { x: 0, y: 0, width: deps.width, height: deps.height };
}

/**
 * Aligns or distributes the selected layers in one history step; a unit with a raster layer shifts
 * by whole pixels so linked vector layers stay in step. Returns whether anything moved.
 */
export function arrangeLayers(request: ArrangeRequest, deps: ArrangeDeps): boolean {
    const units = arrangeUnits();
    if (units.length === 0) return false;
    if (request.mode === 'distribute' && units.length < MIN_DISTRIBUTE_UNITS) return false;
    const boxes = units.map((unit) => unit.bounds);
    const shifts =
        request.mode === 'align'
            ? alignShifts(boxes, request.kind, alignReference(units, deps))
            : distributeShifts(boxes, request.kind);

    const planned = new Map<string, { layer: Layer; shift: Point }>();
    units.forEach((unit, index) => {
        const whole = unit.layers.some((layer) => layer.kind === 'raster');
        const raw = shifts[index];
        const shift = whole ? { x: Math.round(raw.x), y: Math.round(raw.y) } : raw;
        for (const layer of unit.layers.filter(canShift)) planned.set(layer.id, { layer, shift });
    });
    let moved = false;
    for (const { layer, shift } of planned.values()) {
        const source = layer.clone && planned.get(layer.clone.sourceId);
        moved = shiftLayer(layer, shift, source?.shift ?? { x: 0, y: 0 }) || moved;
    }
    if (!moved) return false;
    deps.composite();
    deps.history(request.mode);
    return true;
}
