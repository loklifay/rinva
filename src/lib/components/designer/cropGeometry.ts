import type { PixelRect, Point } from '#lib/types/designer.js';

/**
 * Geometry of a rotated crop frame: an axis-aligned rectangle in its own coordinate system,
 * rotated about the document center. On screen the frame stays level and the document rotates.
 */

export function rotateAround(point: Point, pivot: Point, degrees: number): Point {
    const radians = (degrees * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const dx = point.x - pivot.x;
    const dy = point.y - pivot.y;
    return { x: pivot.x + dx * cos - dy * sin, y: pivot.y + dx * sin + dy * cos };
}

/**
 * Tilt of a line to be straightened, in degrees within (−45°, 45°]. A near-vertical line is
 * straightened to vertical. `null` for a line shorter than one pixel.
 */
export function straightenAngle(from: Point, to: Point): number | null {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.hypot(dx, dy) < 1) return null;
    let degrees = (Math.atan2(dy, dx) * 180) / Math.PI;
    while (degrees > 45) degrees -= 90;
    while (degrees <= -45) degrees += 90;
    return degrees;
}

/**
 * The largest frame of ratio `aspect`, rotated by `degrees` about the center of a `width × height`
 * document and fully inside it. Sides are rounded down.
 */
export function fitRotatedFrame(
    width: number,
    height: number,
    degrees: number,
    aspect: number
): { width: number; height: number } {
    const radians = (degrees * Math.PI) / 180;
    const cos = Math.abs(Math.cos(radians));
    const sin = Math.abs(Math.sin(radians));
    const ratio = aspect > 0 && Number.isFinite(aspect) ? aspect : width / height;
    const frameHeight = Math.min(width / (ratio * cos + sin), height / (ratio * sin + cos));
    return {
        width: Math.max(1, Math.floor(frameHeight * ratio)),
        height: Math.max(1, Math.floor(frameHeight))
    };
}

/** Corners of `rect` (frame coordinates, angle `degrees`) in document coordinates. */
export function frameCorners(
    rect: PixelRect,
    width: number,
    height: number,
    degrees: number
): Point[] {
    const pivot = { x: width / 2, y: height / 2 };
    return [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x + rect.width, y: rect.y + rect.height },
        { x: rect.x, y: rect.y + rect.height }
    ].map((corner) => rotateAround(corner, pivot, degrees));
}

/** Whether the frame lies fully inside the document, so the crop has no empty corners. */
export function frameInsideDocument(
    rect: PixelRect,
    width: number,
    height: number,
    degrees: number
): boolean {
    const slack = 1e-6;
    return frameCorners(rect, width, height, degrees).every(
        (corner) =>
            corner.x >= -slack &&
            corner.y >= -slack &&
            corner.x <= width + slack &&
            corner.y <= height + slack
    );
}

/**
 * The shift closest to `offset`, in frame coordinates, that keeps the frame inside the document:
 * `offset` clamped per axis in document coordinates. A frame too large for an axis is centered.
 */
export function clampFrameOffset(
    rect: PixelRect,
    offset: Point,
    width: number,
    height: number,
    degrees: number
): Point {
    const corners = frameCorners(rect, width, height, degrees);
    const turned = rotateAround(offset, { x: 0, y: 0 }, degrees);
    const clampAxis = (value: number, low: number, high: number) =>
        low > high ? (low + high) / 2 : Math.max(low, Math.min(value, high));
    const clamped = {
        x: clampAxis(
            turned.x,
            Math.max(...corners.map((corner) => -corner.x)),
            Math.min(...corners.map((corner) => width - corner.x))
        ),
        y: clampAxis(
            turned.y,
            Math.max(...corners.map((corner) => -corner.y)),
            Math.min(...corners.map((corner) => height - corner.y))
        )
    };
    return rotateAround(clamped, { x: 0, y: 0 }, -degrees);
}

/**
 * The farthest point of a drag from `from` toward `to` that satisfies `accepts`: along the line,
 * then per axis so the frame slides along the edge. `from` must be accepted; bisection applies.
 */
export function constrainDrag(from: Point, to: Point, accepts: (point: Point) => boolean): Point {
    const approach = (start: Point, end: Point): Point => {
        if (accepts(end)) return end;
        let low = 0;
        let high = 1;
        for (let step = 0; step < 30; step++) {
            const middle = (low + high) / 2;
            const point = {
                x: start.x + (end.x - start.x) * middle,
                y: start.y + (end.y - start.y) * middle
            };
            if (accepts(point)) low = middle;
            else high = middle;
        }
        return { x: start.x + (end.x - start.x) * low, y: start.y + (end.y - start.y) * low };
    };
    const straight = approach(from, to);
    const sideways = approach(straight, { x: to.x, y: straight.y });
    return approach(sideways, { x: sideways.x, y: to.y });
}
