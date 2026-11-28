import type { Point, SelectionBounds, SelectionMask } from '#lib/types/designer.js';
import { INSIDE_THRESHOLD, scanRegion } from './mask';

/**
 * Marching-ants outline of a raster mask: closed polylines along pixel borders. Edges are
 * directed with the inside on the right, so holes wind the opposite way. `within` bounds the scan.
 */
export function traceMaskOutline(
    mask: SelectionMask,
    threshold = INSIDE_THRESHOLD,
    within?: SelectionBounds
): Point[][] {
    const { width, height, data } = mask;
    if (width === 0 || height === 0) return [];
    const { left, top, right, bottom } = scanRegion(mask, within);

    const stride = width + 1;
    const key = (x: number, y: number) => y * stride + x;
    /** A vertex usually has one outgoing edge; two where pixel corners touch. */
    const outgoing = new Map<number, number[]>();

    function addEdge(x0: number, y0: number, x1: number, y1: number): void {
        const from = key(x0, y0);
        const to = key(x1, y1);
        const list = outgoing.get(from);
        if (list) list.push(to);
        else outgoing.set(from, [to]);
    }

    for (let y = top; y < bottom; y++) {
        const row = y * width;
        const hasAbove = y > 0;
        const hasBelow = y < height - 1;
        for (let x = left; x < right; x++) {
            const index = row + x;
            if (data[index] < threshold) continue;
            if (!hasAbove || data[index - width] < threshold) addEdge(x, y, x + 1, y);
            if (x === width - 1 || data[index + 1] < threshold) addEdge(x + 1, y, x + 1, y + 1);
            if (!hasBelow || data[index + width] < threshold) addEdge(x + 1, y + 1, x, y + 1);
            if (x === 0 || data[index - 1] < threshold) addEdge(x, y + 1, x, y);
        }
    }

    const loops: Point[][] = [];
    for (const [start, list] of outgoing) {
        while (list.length > 0) {
            const loop = walkLoop(outgoing, start, stride);
            if (loop.length >= 4) loops.push(loop);
        }
    }
    return loops;
}

/** Walks one loop, consuming the edges it visits. */
function walkLoop(outgoing: Map<number, number[]>, start: number, stride: number): Point[] {
    const raw: number[] = [];
    let current = start;

    for (;;) {
        const list = outgoing.get(current);
        const next = list?.pop();
        if (next === undefined) break;
        raw.push(current);
        current = next;
        if (current === start) break;
    }

    const points: Point[] = [];
    for (const vertex of raw) {
        const x = vertex % stride;
        const y = (vertex - x) / stride;
        const last = points[points.length - 1];
        const prev = points[points.length - 2];
        // Merges collinear points.
        if (
            prev &&
            last &&
            ((prev.x === last.x && last.x === x) || (prev.y === last.y && last.y === y))
        ) {
            last.x = x;
            last.y = y;
            continue;
        }
        points.push({ x, y });
    }

    // The start vertex may lie in the middle of a straight run.
    while (points.length >= 3 && collinear(points[points.length - 1], points[0], points[1])) {
        points.shift();
    }
    while (
        points.length >= 3 &&
        collinear(points[points.length - 2], points[points.length - 1], points[0])
    ) {
        points.pop();
    }
    return points;
}

function collinear(a: Point, b: Point, c: Point): boolean {
    return (a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y);
}
