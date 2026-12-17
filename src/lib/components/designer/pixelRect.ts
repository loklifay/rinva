import type { PixelRect, Point } from '#lib/types/designer.js';

/** Exact bounding box of `points`, `null` without points. */
export function pointsBounds(points: readonly Point[]): PixelRect | null {
    if (points.length === 0) return null;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const { x, y } of points) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
    }
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Overlap of two half-open rectangles; `null` without shared area, even when they touch. */
export function intersectRect(a: PixelRect, b: PixelRect): PixelRect | null {
    const left = Math.max(a.x, b.x);
    const top = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
}

export function grownRect(rect: PixelRect, margin: number): PixelRect {
    return {
        x: rect.x - margin,
        y: rect.y - margin,
        width: rect.width + margin * 2,
        height: rect.height + margin * 2
    };
}

/** Bounding box of both rectangles; a `null` `into` gives `rect`. */
export function unionRect(into: PixelRect | null, rect: PixelRect): PixelRect {
    if (!into) return { ...rect };
    const left = Math.min(into.x, rect.x);
    const top = Math.min(into.y, rect.y);
    const right = Math.max(into.x + into.width, rect.x + rect.width);
    const bottom = Math.max(into.y + into.height, rect.y + rect.height);
    return { x: left, y: top, width: right - left, height: bottom - top };
}
