/**
 * Handles of a rectangular frame: cursors, positions, hit testing and resizing, shared by crop
 * and selection. Transform ([`TransformTool`]) takes only the cursor map.
 */
import type { Point } from '#lib/types/designer.js';

/** Corners (`t`/`b` + `l`/`r`) and side midpoints (`c`/`m`). */
export type HandleId = 'tl' | 'tc' | 'tr' | 'ml' | 'mr' | 'bl' | 'bc' | 'br';

/** Cursor per handle: diagonal at corners, straight arrows at sides. */
export const HANDLE_CURSORS: Record<HandleId, string> = {
    tl: 'nwse-resize',
    tc: 'ns-resize',
    tr: 'nesw-resize',
    ml: 'ew-resize',
    mr: 'ew-resize',
    bl: 'nesw-resize',
    bc: 'ns-resize',
    br: 'nwse-resize'
};

/** An axis-aligned rectangle with handles. */
export interface HandleRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Positions of the eight handles in the frame's own coordinates. */
export function handlePositions(r: HandleRect): [HandleId, number, number][] {
    return [
        ['tl', r.x, r.y],
        ['tc', r.x + r.width / 2, r.y],
        ['tr', r.x + r.width, r.y],
        ['ml', r.x, r.y + r.height / 2],
        ['mr', r.x + r.width, r.y + r.height / 2],
        ['bl', r.x, r.y + r.height],
        ['bc', r.x + r.width / 2, r.y + r.height],
        ['br', r.x + r.width, r.y + r.height]
    ];
}

/** The handle under the point, or `null`. `reach` is the grab radius in the units of `point`. */
export function hitTestHandle(point: Point, r: HandleRect, reach: number): HandleId | null {
    for (const [id, hx, hy] of handlePositions(r)) {
        const dx = point.x - hx;
        const dy = point.y - hy;
        if (dx * dx + dy * dy <= reach * reach) return id;
    }
    return null;
}

/**
 * The frame after dragging `handle` to (`x`, `y`). A side flips when dragged past the opposite
 * one and is at least a pixel. Clamping and rounding of the point are up to the caller.
 */
export function resizeRectByHandle<R extends HandleRect>(
    r: R,
    handle: HandleId,
    x: number,
    y: number
): R {
    const next = { ...r };
    const right = r.x + r.width;
    const bottom = r.y + r.height;

    switch (handle) {
        case 'tl':
            next.width = right - x;
            next.height = bottom - y;
            next.x = x;
            next.y = y;
            break;
        case 'tc':
            next.height = bottom - y;
            next.y = y;
            break;
        case 'tr':
            next.width = x - r.x;
            next.height = bottom - y;
            next.y = y;
            break;
        case 'ml':
            next.width = right - x;
            next.x = x;
            break;
        case 'mr':
            next.width = x - r.x;
            break;
        case 'bl':
            next.width = right - x;
            next.height = y - r.y;
            next.x = x;
            break;
        case 'bc':
            next.height = y - r.y;
            break;
        case 'br':
            next.width = x - r.x;
            next.height = y - r.y;
            break;
    }

    if (next.width < 0) {
        next.x += next.width;
        next.width = -next.width;
    }
    if (next.height < 0) {
        next.y += next.height;
        next.height = -next.height;
    }

    next.width = Math.max(1, next.width);
    next.height = Math.max(1, next.height);
    return next;
}

/** Handle-drag modifiers: Shift keeps proportions, Alt resizes from the center. */
export interface ResizeModifiers {
    keepRatio: boolean;
    fromCenter: boolean;
}

/**
 * [`resizeRectByHandle`] with Photoshop modifiers: from center, the opposite side mirrors; with
 * proportions, a corner takes the larger side and a side handle's other side follows.
 */
export function resizeRectConstrained<R extends HandleRect>(
    r: R,
    handle: HandleId,
    x: number,
    y: number,
    modifiers: ResizeModifiers
): R {
    const signX = handle.includes('l') ? -1 : handle.includes('r') ? 1 : 0;
    const signY = handle.startsWith('t') ? -1 : handle.startsWith('b') ? 1 : 0;
    const centerX = r.x + r.width / 2;
    const centerY = r.y + r.height / 2;

    let next = resizeRectByHandle(r, handle, x, y);
    if (modifiers.fromCenter) {
        const halfWidth = signX !== 0 ? Math.abs(x - centerX) : r.width / 2;
        const halfHeight = signY !== 0 ? Math.abs(y - centerY) : r.height / 2;
        next = {
            ...r,
            x: centerX - halfWidth,
            y: centerY - halfHeight,
            width: halfWidth * 2,
            height: halfHeight * 2
        };
    }

    if (modifiers.keepRatio && r.width > 0 && r.height > 0) {
        const ratio = r.width / r.height;
        let { width, height } = next;
        if (signX !== 0 && signY !== 0) {
            if (width / height > ratio) height = width / ratio;
            else width = height * ratio;
        } else if (signX !== 0) {
            height = width / ratio;
        } else {
            width = height * ratio;
        }

        const place = (sign: number, start: number, end: number, cursor: number, size: number) => {
            if (modifiers.fromCenter || sign === 0) return (start + end) / 2 - size / 2;
            const fixed = sign > 0 ? start : end;
            return cursor >= fixed ? fixed : fixed - size;
        };
        next = {
            ...next,
            x: place(signX, r.x, r.x + r.width, x, width),
            y: place(signY, r.y, r.y + r.height, y, height),
            width,
            height
        };
    }

    next.width = Math.max(1, next.width);
    next.height = Math.max(1, next.height);
    return next;
}
