import type { Point } from '#lib/types/designer.js';

/**
 * QuickShape geometry: recognition from stroke points, drag adjustment and the outline for dab
 * replay. Angles are in radians, coordinates in document pixels.
 */
export type QuickShape =
    | { kind: 'line'; from: Point; to: Point }
    | { kind: 'polyline'; points: Point[]; closed: boolean }
    | { kind: 'triangle'; points: Point[] }
    | { kind: 'rectangle'; center: Point; width: number; height: number; angle: number }
    | { kind: 'ellipse'; center: Point; radiusX: number; radiusY: number; angle: number };

/** Shorter strokes are dots or dashes. */
const MIN_STROKE_LENGTH = 12;

/** Endpoint gap, as a fraction of stroke length, up to which a stroke is closed. */
const CLOSED_GAP = 0.18;

/** Fraction of the box diagonal; hand jitter is a few percent, and less leaves extra vertices. */
const SIMPLIFY_TOLERANCE = 0.07;

/** Mean fit error, as a fraction of the diagonal, beyond which nothing is recognized. */
const FIT_TOLERANCE = 0.05;

/** Chord deviation, as a fraction of its length, up to which a stroke is straight. */
const LINE_TOLERANCE = 0.06;

/** More vertices make a drawing, not a shape. */
const MAX_POLYLINE_VERTICES = 8;

const LOOP_SAMPLES = 96;

export const SNAP_ANGLE = Math.PI / 12;

function distance(a: Point, b: Point): number {
    return Math.hypot(b.x - a.x, b.y - a.y);
}

function pathLength(points: readonly Point[]): number {
    let length = 0;
    for (let i = 1; i < points.length; i++) length += distance(points[i - 1], points[i]);
    return length;
}

function bounds(points: readonly Point[]): { min: Point; max: Point } {
    const min = { x: Infinity, y: Infinity };
    const max = { x: -Infinity, y: -Infinity };
    for (const point of points) {
        min.x = Math.min(min.x, point.x);
        min.y = Math.min(min.y, point.y);
        max.x = Math.max(max.x, point.x);
        max.y = Math.max(max.y, point.y);
    }
    return { min, max };
}

function segmentDistance(point: Point, a: Point, b: Point): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    if (lengthSquared === 0) return distance(point, a);
    const t = Math.max(
        0,
        Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared)
    );
    return distance(point, { x: a.x + dx * t, y: a.y + dy * t });
}

/** Ramer-Douglas-Peucker; endpoints are kept. */
function simplify(points: readonly Point[], tolerance: number): Point[] {
    if (points.length < 3) return [...points];
    const first = points[0];
    const last = points[points.length - 1];
    let farthest = 0;
    let index = 0;
    for (let i = 1; i < points.length - 1; i++) {
        const away = segmentDistance(points[i], first, last);
        if (away > farthest) {
            farthest = away;
            index = i;
        }
    }
    if (farthest <= tolerance) return [first, last];
    const head = simplify(points.slice(0, index + 1), tolerance);
    const tail = simplify(points.slice(index), tolerance);
    return [...head.slice(0, -1), ...tail];
}

/** Points at equal length fractions, so pointer event rate does not weight the fit. */
function resample(points: readonly Point[], count: number): Point[] {
    const total = pathLength(points);
    if (total === 0) return [points[0]];
    const step = total / count;
    const result: Point[] = [points[0]];
    let walked = 0;
    let target = step;
    for (let i = 1; i < points.length && result.length < count; i++) {
        const from = points[i - 1];
        const to = points[i];
        const length = distance(from, to);
        while (walked + length >= target && result.length < count) {
            const t = length === 0 ? 0 : (target - walked) / length;
            result.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
            target += step;
        }
        walked += length;
    }
    return result;
}

function centroid(points: readonly Point[]): Point {
    let x = 0;
    let y = 0;
    for (const point of points) {
        x += point.x;
        y += point.y;
    }
    return { x: x / points.length, y: y / points.length };
}

function rotate(point: Point, center: Point, angle: number): Point {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const dx = point.x - center.x;
    const dy = point.y - center.y;
    return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos };
}

function orientedBox(
    points: readonly Point[],
    angle: number
): { center: Point; width: number; height: number } {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const point of points) {
        const u = point.x * cos + point.y * sin;
        const v = -point.x * sin + point.y * cos;
        minU = Math.min(minU, u);
        maxU = Math.max(maxU, u);
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
    }
    const u = (minU + maxU) / 2;
    const v = (minV + maxV) / 2;
    return {
        center: { x: u * cos - v * sin, y: u * sin + v * cos },
        width: maxU - minU,
        height: maxV - minV
    };
}

/** Extent, not variance: equal-length sampling is denser on flat sides and shrinks the axis. */
function fitEllipse(loop: readonly Point[]): QuickShape & { kind: 'ellipse' } {
    const mean = centroid(loop);
    let xx = 0;
    let yy = 0;
    let xy = 0;
    for (const point of loop) {
        const dx = point.x - mean.x;
        const dy = point.y - mean.y;
        xx += dx * dx;
        yy += dy * dy;
        xy += dx * dy;
    }
    const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
    const box = orientedBox(loop, angle);
    return {
        kind: 'ellipse',
        center: box.center,
        radiusX: box.width / 2,
        radiusY: box.height / 2,
        angle
    };
}

/** Distance along the radius through the center; accurate enough to score a fit. */
function ellipseDistance(point: Point, ellipse: QuickShape & { kind: 'ellipse' }): number {
    const local = rotate(point, ellipse.center, -ellipse.angle);
    const u = local.x - ellipse.center.x;
    const v = local.y - ellipse.center.y;
    const reach = Math.hypot(u, v);
    if (reach === 0) return Math.min(ellipse.radiusX, ellipse.radiusY);
    const scaled = Math.hypot(
        u / Math.max(1e-9, ellipse.radiusX),
        v / Math.max(1e-9, ellipse.radiusY)
    );
    return Math.abs(reach - reach / scaled);
}

function polygonDistance(point: Point, vertices: readonly Point[]): number {
    let best = Infinity;
    for (let i = 0; i < vertices.length; i++) {
        best = Math.min(
            best,
            segmentDistance(point, vertices[i], vertices[(i + 1) % vertices.length])
        );
    }
    return best;
}

/** Cut at the point farthest from the start; the whole loop would begin with a degenerate chord. */
function loopVertices(loop: readonly Point[], tolerance: number): Point[] {
    let split = 0;
    let farthest = 0;
    for (let i = 1; i < loop.length; i++) {
        const away = distance(loop[0], loop[i]);
        if (away > farthest) {
            farthest = away;
            split = i;
        }
    }
    const closed = [...loop, loop[0]];
    const head = simplify(closed.slice(0, split + 1), tolerance);
    const tail = simplify(closed.slice(split), tolerance);
    const vertices = [...head.slice(0, -1), ...tail.slice(0, -1)];
    return dropStraightVertices(vertices, tolerance);
}

/** A vertex mid-side is a loop-cut artifact, not a corner. */
function dropStraightVertices(vertices: Point[], tolerance: number): Point[] {
    const result = [...vertices];
    let changed = true;
    while (changed && result.length > 3) {
        changed = false;
        for (let i = 0; i < result.length; i++) {
            const previous = result[(i + result.length - 1) % result.length];
            const next = result[(i + 1) % result.length];
            if (segmentDistance(result[i], previous, next) <= tolerance) {
                result.splice(i, 1);
                changed = true;
                break;
            }
        }
    }
    return result;
}

/** The angle is the mean side direction modulo 90°. */
function fitRectangle(loop: readonly Point[], vertices: readonly Point[]): QuickShape {
    let cos = 0;
    let sin = 0;
    for (let i = 0; i < vertices.length; i++) {
        const a = vertices[i];
        const b = vertices[(i + 1) % vertices.length];
        const weight = distance(a, b);
        const direction = Math.atan2(b.y - a.y, b.x - a.x) * 4;
        cos += Math.cos(direction) * weight;
        sin += Math.sin(direction) * weight;
    }
    const angle = Math.atan2(sin, cos) / 4;
    const box = orientedBox(loop, angle);
    return { kind: 'rectangle', center: box.center, width: box.width, height: box.height, angle };
}

function meanError(points: readonly Point[], measure: (point: Point) => number): number {
    let sum = 0;
    for (const point of points) sum += measure(point);
    return sum / points.length;
}

function recognizeClosed(points: readonly Point[], size: number): QuickShape | null {
    const loop = resample([...points, points[0]], LOOP_SAMPLES);
    const ellipse = fitEllipse(loop);
    const ellipseError = meanError(loop, (point) => ellipseDistance(point, ellipse)) / size;

    const vertices = loopVertices(loop, SIMPLIFY_TOLERANCE * size);
    const polygonError = meanError(loop, (point) => polygonDistance(point, vertices)) / size;

    const polygonWins = vertices.length <= 4 && polygonError < ellipseError;
    if (polygonWins && polygonError <= FIT_TOLERANCE) {
        if (vertices.length === 3) return { kind: 'triangle', points: vertices };
        return fitRectangle(loop, vertices);
    }
    if (ellipseError <= FIT_TOLERANCE) return ellipse;
    if (polygonError <= FIT_TOLERANCE && vertices.length <= MAX_POLYLINE_VERTICES) {
        return { kind: 'polyline', points: vertices, closed: true };
    }
    return null;
}

function recognizeOpen(points: readonly Point[], size: number): QuickShape | null {
    const from = points[0];
    const to = points[points.length - 1];
    const chord = distance(from, to);
    const deviation = Math.max(...points.map((point) => segmentDistance(point, from, to)));
    if (chord > 0 && deviation <= Math.max(1.5, chord * LINE_TOLERANCE)) {
        return { kind: 'line', from: { ...from }, to: { ...to } };
    }
    const vertices = simplify(points, SIMPLIFY_TOLERANCE * size);
    if (vertices.length === 2) return { kind: 'line', from: { ...from }, to: { ...to } };
    if (vertices.length > MAX_POLYLINE_VERTICES) return null;
    return { kind: 'polyline', points: vertices.map((point) => ({ ...point })), closed: false };
}

/** `null` for a scribble, arc or dot. A closed stroke gets the better of ellipse and polygon. */
export function recognizeShape(points: readonly Point[]): QuickShape | null {
    const path = points.filter(
        (point, index) => index === 0 || distance(point, points[index - 1]) > 0
    );
    if (path.length < 2) return null;
    const length = pathLength(path);
    if (length < MIN_STROKE_LENGTH) return null;
    const { min, max } = bounds(path);
    const size = Math.max(1, Math.hypot(max.x - min.x, max.y - min.y));
    const closed = distance(path[0], path[path.length - 1]) <= length * CLOSED_GAP;
    return closed && path.length >= 4 ? recognizeClosed(path, size) : recognizeOpen(path, size);
}

export function shapeCenter(shape: QuickShape): Point {
    switch (shape.kind) {
        case 'line':
            return { ...shape.from };
        case 'polyline':
        case 'triangle':
            return centroid(shape.points);
        case 'rectangle':
        case 'ellipse':
            return { ...shape.center };
    }
}

function snapAngle(angle: number): number {
    return Math.round(angle / SNAP_ANGLE) * SNAP_ANGLE;
}

/**
 * `anchor` is where the pointer rested when the shape was recognized. A line end follows the
 * pointer; other shapes rotate and scale around their center. `constrain` (Shift) regularizes.
 */
export function adjustShape(
    shape: QuickShape,
    anchor: Point,
    pointer: Point,
    constrain: boolean
): QuickShape {
    if (shape.kind === 'line') {
        const line = { kind: 'line' as const, from: { ...shape.from }, to: { ...pointer } };
        return constrain ? constrainShape(line) : line;
    }
    const center = shapeCenter(shape);
    const reach = distance(center, anchor);
    const scale = reach > 1e-6 ? distance(center, pointer) / reach : 1;
    let turn =
        Math.atan2(pointer.y - center.y, pointer.x - center.x) -
        Math.atan2(anchor.y - center.y, anchor.x - center.x);
    if (constrain) turn = snapAngle(turn);
    const moved = transformShape(shape, center, scale, turn);
    return constrain ? constrainShape(moved) : moved;
}

export function transformShape(
    shape: QuickShape,
    center: Point,
    scale: number,
    turn: number
): QuickShape {
    const move = (point: Point): Point => {
        const turned = rotate(point, center, turn);
        return {
            x: center.x + (turned.x - center.x) * scale,
            y: center.y + (turned.y - center.y) * scale
        };
    };
    switch (shape.kind) {
        case 'line':
            return { kind: 'line', from: move(shape.from), to: move(shape.to) };
        case 'polyline':
            return { kind: 'polyline', points: shape.points.map(move), closed: shape.closed };
        case 'triangle':
            return { kind: 'triangle', points: shape.points.map(move) };
        case 'rectangle':
            return {
                kind: 'rectangle',
                center: move(shape.center),
                width: shape.width * scale,
                height: shape.height * scale,
                angle: shape.angle + turn
            };
        case 'ellipse':
            return {
                kind: 'ellipse',
                center: move(shape.center),
                radiusX: shape.radiusX * scale,
                radiusY: shape.radiusY * scale,
                angle: shape.angle + turn
            };
    }
}

export function constrainShape(shape: QuickShape): QuickShape {
    switch (shape.kind) {
        case 'line': {
            const length = distance(shape.from, shape.to);
            const angle = snapAngle(
                Math.atan2(shape.to.y - shape.from.y, shape.to.x - shape.from.x)
            );
            return {
                kind: 'line',
                from: { ...shape.from },
                to: {
                    x: shape.from.x + Math.cos(angle) * length,
                    y: shape.from.y + Math.sin(angle) * length
                }
            };
        }
        case 'ellipse': {
            const radius = (shape.radiusX + shape.radiusY) / 2;
            return { ...shape, center: { ...shape.center }, radiusX: radius, radiusY: radius };
        }
        case 'rectangle': {
            const side = Math.max(shape.width, shape.height);
            return {
                ...shape,
                center: { ...shape.center },
                width: side,
                height: side,
                angle: snapAngle(shape.angle)
            };
        }
        case 'triangle': {
            const center = centroid(shape.points);
            const radius =
                shape.points.reduce((sum, point) => sum + distance(center, point), 0) /
                shape.points.length;
            const start = Math.atan2(shape.points[0].y - center.y, shape.points[0].x - center.x);
            return {
                kind: 'triangle',
                points: [0, 1, 2].map((index) => {
                    const angle = start + (index * Math.PI * 2) / 3;
                    return {
                        x: center.x + Math.cos(angle) * radius,
                        y: center.y + Math.sin(angle) * radius
                    };
                })
            };
        }
        case 'polyline':
            return { ...shape, points: shape.points.map((point) => ({ ...point })) };
    }
}

/** Larger arc steps show visible chords on replay. */
const ELLIPSE_STEP = 4;

/** A closed outline repeats its first point at the end. */
export function shapeOutline(shape: QuickShape): Point[] {
    switch (shape.kind) {
        case 'line':
            return [{ ...shape.from }, { ...shape.to }];
        case 'polyline':
            return shape.closed
                ? [...shape.points, shape.points[0]].map((point) => ({ ...point }))
                : shape.points.map((point) => ({ ...point }));
        case 'triangle':
            return [...shape.points, shape.points[0]].map((point) => ({ ...point }));
        case 'rectangle': {
            const halfWidth = shape.width / 2;
            const halfHeight = shape.height / 2;
            const corners = [
                { x: -halfWidth, y: -halfHeight },
                { x: halfWidth, y: -halfHeight },
                { x: halfWidth, y: halfHeight },
                { x: -halfWidth, y: halfHeight }
            ].map((corner) =>
                rotate(
                    { x: shape.center.x + corner.x, y: shape.center.y + corner.y },
                    shape.center,
                    shape.angle
                )
            );
            return [...corners, corners[0]];
        }
        case 'ellipse': {
            const perimeter = Math.PI * (shape.radiusX + shape.radiusY);
            const count = Math.max(24, Math.ceil(perimeter / ELLIPSE_STEP));
            const points: Point[] = [];
            for (let i = 0; i <= count; i++) {
                const t = (i / count) * Math.PI * 2;
                points.push(
                    rotate(
                        {
                            x: shape.center.x + Math.cos(t) * shape.radiusX,
                            y: shape.center.y + Math.sin(t) * shape.radiusY
                        },
                        shape.center,
                        shape.angle
                    )
                );
            }
            return points;
        }
    }
}
