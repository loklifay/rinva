import type { PathNode, Point, SelectionData, VectorPath } from '#lib/types/designer.js';
import { createMask, selectionFromMask } from './selection';

/** Vector paths: nodes with handles, rasterized only for a selection, stroke or fill. */

export function buildPath2D(path: VectorPath): Path2D {
    const shape = new Path2D();
    const nodes = path.nodes;
    if (nodes.length === 0) return shape;

    shape.moveTo(nodes[0].point.x, nodes[0].point.y);
    const last = path.closed ? nodes.length : nodes.length - 1;
    for (let index = 0; index < last; index++) {
        const from = nodes[index];
        const to = nodes[(index + 1) % nodes.length];
        // A missing handle is a corner: it coincides with the node.
        const c1 = from.out ?? from.point;
        const c2 = to.in ?? to.point;
        shape.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, to.point.x, to.point.y);
    }
    if (path.closed) shape.closePath();
    return shape;
}

/** Handle mirrored through the node, as a smooth node requires. */
export function mirrorHandle(node: Point, handle: Point): Point {
    return { x: node.x * 2 - handle.x, y: node.y * 2 - handle.y };
}

/** Maps node and handle points. Exact only for affine maps; a perspective map is approximated. */
export function mapPathNodes(nodes: PathNode[], map: (point: Point) => Point): PathNode[] {
    return nodes.map((node) => ({
        point: map(node.point),
        in: node.in && map(node.in),
        out: node.out && map(node.out)
    }));
}

/** A closed path has an extra segment from the last node to the first. */
export function segmentCount(path: VectorPath): number {
    if (path.nodes.length < 2) return 0;
    return path.closed ? path.nodes.length : path.nodes.length - 1;
}

/** Bézier points of segment `index`: node, two handles, next node. */
function segmentPoints(path: VectorPath, index: number): [Point, Point, Point, Point] {
    const from = path.nodes[index];
    const to = path.nodes[(index + 1) % path.nodes.length];
    return [from.point, from.out ?? from.point, to.in ?? to.point, to.point];
}

function lerp(a: Point, b: Point, t: number): Point {
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function bezierAt([p0, p1, p2, p3]: [Point, Point, Point, Point], t: number): Point {
    const a = lerp(p0, p1, t);
    const b = lerp(p1, p2, t);
    const c = lerp(p2, p3, t);
    return lerp(lerp(a, b, t), lerp(b, c, t), t);
}

/** Samples per segment when searching for the nearest point; ample at screen distances. */
const SEGMENT_SAMPLES = 48;

/** Nearest path point to `point`: segment index, parameter on it and distance. */
export function nearestOnPath(
    path: VectorPath,
    point: Point
): { segment: number; t: number; distance: number } | null {
    let best: { segment: number; t: number; distance: number } | null = null;
    for (let segment = 0; segment < segmentCount(path); segment++) {
        const curve = segmentPoints(path, segment);
        for (let step = 0; step <= SEGMENT_SAMPLES; step++) {
            const t = step / SEGMENT_SAMPLES;
            const at = bezierAt(curve, t);
            const distance = Math.hypot(at.x - point.x, at.y - point.y);
            if (!best || distance < best.distance) best = { segment, t, distance };
        }
    }
    return best;
}

/** Nodes with a new node on `segment` at `t`, split by de Casteljau so the shape is unchanged. */
export function insertNode(path: VectorPath, segment: number, t: number): PathNode[] {
    const nodes = path.nodes.map((node) => ({ ...node }));
    const next = (segment + 1) % nodes.length;
    const from = nodes[segment];
    const to = nodes[next];
    const straight = from.out === null && to.in === null;
    const [p0, p1, p2, p3] = segmentPoints(path, segment);

    if (straight) {
        nodes.splice(segment + 1, 0, { point: lerp(p0, p3, t), in: null, out: null });
        return nodes;
    }

    const a = lerp(p0, p1, t);
    const b = lerp(p1, p2, t);
    const c = lerp(p2, p3, t);
    const d = lerp(a, b, t);
    const e = lerp(b, c, t);
    nodes[segment] = { ...from, out: a };
    nodes[next] = { ...to, in: c };
    nodes.splice(segment + 1, 0, { point: lerp(d, e, t), in: d, out: e });
    return nodes;
}

function rasterize(path: VectorPath, width: number, height: number): Uint8ClampedArray | null {
    if (width <= 0 || height <= 0 || path.nodes.length < 2) return null;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;

    context.fillStyle = '#ffffff';
    context.fill(buildPath2D({ ...path, closed: true }));
    return context.getImageData(0, 0, width, height).data;
}

export function pathToSelection(
    path: VectorPath,
    width: number,
    height: number
): SelectionData | null {
    const pixels = rasterize(path, width, height);
    if (!pixels) return null;

    const mask = createMask(width, height);
    for (let i = 0; i < mask.data.length; i++) mask.data[i] = pixels[i * 4 + 3];
    return selectionFromMask(mask, true);
}

export function strokePath(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    path: VectorPath,
    color: string,
    width: number
): void {
    if (path.nodes.length < 2) return;
    target.save();
    target.strokeStyle = color;
    target.lineWidth = Math.max(1, width);
    target.lineCap = 'round';
    target.lineJoin = 'round';
    target.stroke(buildPath2D(path));
    target.restore();
}

export function fillPath(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    path: VectorPath,
    color: string
): void {
    if (path.nodes.length < 2) return;
    target.save();
    target.fillStyle = color;
    target.fill(buildPath2D({ ...path, closed: true }));
    target.restore();
}

/** Rectangle covering the path and its handles. */
export function pathBounds(path: VectorPath): {
    x: number;
    y: number;
    width: number;
    height: number;
} | null {
    const points: Point[] = [];
    for (const node of path.nodes) {
        points.push(node.point);
        if (node.in) points.push(node.in);
        if (node.out) points.push(node.out);
    }
    if (points.length === 0) return null;

    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}
