import type { SelectionBounds, SelectionData, SelectionMask } from '#lib/types/designer.js';
import { traceMaskOutline } from './contour';
import { coverageExtent, INSIDE_THRESHOLD, rasterizeSelection, scanRegion } from './mask';

/**
 * Canvas paths for marching ants and clips. Rectangle, ellipse and lasso use their shape to stay
 * smooth at any zoom; everything else traces the raster mask.
 */

interface CachedPath {
    width: number;
    height: number;
    path: Path2D;
    /** Holes are subtracted only under the nonzero rule. */
    rule: CanvasFillRule;
}

const pathCache = new WeakMap<SelectionData, CachedPath>();

/**
 * Feathering needs partial coverage, which path clips lack. An inverted lasso needs even-odd,
 * which would select self-intersection loops.
 */
export function selectionHasShape(sel: SelectionData): boolean {
    if (sel.feather > 0) return false;
    if (sel.type === 'rectangle' || sel.type === 'ellipse') return true;
    if (sel.inverted) return false;
    return (sel.type === 'lasso' || sel.type === 'polygon') && (sel.path?.points.length ?? 0) >= 3;
}

function shapePath(sel: SelectionData): Path2D {
    const path = new Path2D();
    const b = sel.bounds;

    if (sel.type === 'ellipse') {
        path.ellipse(
            b.x + b.width / 2,
            b.y + b.height / 2,
            Math.abs(b.width) / 2,
            Math.abs(b.height) / 2,
            0,
            0,
            Math.PI * 2
        );
    } else if (sel.path && (sel.type === 'lasso' || sel.type === 'polygon')) {
        const points = sel.path.points;
        path.moveTo(points[0].x, points[0].y);
        for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y);
        path.closePath();
    } else {
        path.rect(b.x, b.y, b.width, b.height);
    }
    return path;
}

/** Falls back to half the peak coverage for faint feathering that never reaches the default. */
function outlineThreshold(mask: SelectionMask, within: SelectionBounds | undefined): number {
    const { width, data } = mask;
    const { left, top, right, bottom } = scanRegion(mask, within);
    let peak = 0;
    for (let y = top; y < bottom; y++) {
        for (let index = y * width + left; index < y * width + right; index++) {
            if (data[index] > peak) peak = data[index];
            if (peak >= INSIDE_THRESHOLD) return INSIDE_THRESHOLD;
        }
    }
    return Math.max(1, Math.ceil(peak / 2));
}

function build(sel: SelectionData, width: number, height: number): CachedPath {
    if (selectionHasShape(sel)) {
        const path = new Path2D();
        if (sel.inverted) {
            path.rect(0, 0, width, height);
            path.addPath(shapePath(sel));
            return { width, height, path, rule: 'evenodd' };
        }
        path.addPath(shapePath(sel));
        return { width, height, path, rule: 'nonzero' };
    }

    const path = new Path2D();
    const mask = rasterizeSelection(sel, width, height);
    const within = coverageExtent(sel);
    for (const loop of traceMaskOutline(mask, outlineThreshold(mask, within), within)) {
        path.moveTo(loop[0].x, loop[0].y);
        for (let i = 1; i < loop.length; i++) path.lineTo(loop[i].x, loop[i].y);
        path.closePath();
    }
    return { width, height, path, rule: 'nonzero' };
}

export function selectionPath(sel: SelectionData, width: number, height: number): CachedPath {
    const cached = pathCache.get(sel);
    if (cached && cached.width === width && cached.height === height) return cached;

    const built = build(sel, width, height);
    pathCache.set(sel, built);
    return built;
}

/** Outline for stroking. An inverted selection gets the same outline, without the canvas frame. */
export function selectionOutline(sel: SelectionData, width: number, height: number): Path2D {
    const source = sel.inverted ? { ...sel, inverted: false } : sel;
    return selectionPath(source, width, height).path;
}
