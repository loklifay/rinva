import type { Point } from '#lib/types/designer.js';

/**
 * Live wire for the magnetic lasso (Mortensen, Barrett, "Intelligent Scissors for Image
 * Composition", 1995): the cheapest 8-connected path between anchors, within a corridor around the
 * pointer path. A weak pull toward that path keeps a distant edge from hijacking the border.
 */

/** Non-premultiplied RGBA. */
export interface PixelSource {
    readonly width: number;
    readonly height: number;
    read(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
}

export interface MagneticSettings {
    /** Only edges within this many px of the pointer attract the border. */
    width: number;
    /** 0-1; a step weaker than this in every channel is not an edge. */
    contrast: number;
}

export const MAGNETIC_WIDTH_MIN = 1;
export const MAGNETIC_WIDTH_MAX = 256;

/** Anchor spacing in screen pixels at frequency 100, measured on Photoshop. */
const SPACING_AT_FULL_FREQUENCY = 24;

/** Grows inversely with lower frequency; `Infinity` at zero. */
export function fasteningSpacing(frequency: number): number {
    const clamped = Math.min(100, Math.max(0, frequency));
    if (!(clamped > 0)) return Infinity;
    return (SPACING_AT_FULL_FREQUENCY * 100) / clamped;
}

/** Longest path piece per search, in document pixels, to keep search areas small. */
export const TRACE_PIECE = 256;

/** Side of a cached edge-feature tile. */
const TILE = 64;

const WEIGHT_CENTRE = 0.43;
const WEIGHT_STRENGTH = 0.43;
const WEIGHT_DIRECTION = 0.14;
/** Length cost; without it the border would wander along the edge for free. */
const WEIGHT_LENGTH = 0.02;
const WEIGHT_GUIDE = 0.4;
/** Direction cost for a pixel with no edge direction: its mean value. */
const NEUTRAL_DIRECTION = 2 / 3;

const NEIGHBOURS: readonly (readonly [number, number])[] = [
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [-1, -1],
    [0, -1],
    [1, -1]
];

interface EdgeTile {
    strength: Float32Array;
    gradX: Float32Array;
    gradY: Float32Array;
    ridge: Uint8Array;
    offsetX: Float32Array;
    offsetY: Float32Array;
}

interface Region extends EdgeTile {
    x: number;
    y: number;
    width: number;
    height: number;
}

function normalized(settings: MagneticSettings): MagneticSettings {
    const width = Number.isFinite(settings.width)
        ? Math.min(MAGNETIC_WIDTH_MAX, Math.max(MAGNETIC_WIDTH_MIN, settings.width))
        : 10;
    const contrast = Number.isFinite(settings.contrast)
        ? Math.min(1, Math.max(0.01, settings.contrast))
        : 0.1;
    return { width, contrast };
}

/** Tiles are computed on demand; the document does not change while a path is drawn. */
export class EdgeField {
    readonly width: number;
    readonly height: number;
    private readonly source: PixelSource;
    private readonly columns: number;
    private readonly tiles = new Map<number, EdgeTile>();

    constructor(source: PixelSource) {
        this.source = source;
        this.width = source.width;
        this.height = source.height;
        this.columns = Math.ceil(this.width / TILE);
    }

    /** The center of the most prominent edge within the detection width, else `point`. */
    snap(point: Point, settings: MagneticSettings): Point {
        const { width, contrast } = normalized(settings);
        const at = this.clampPoint(point);
        const [px, py] = this.pixel(at);
        const reach = Math.ceil(width) + 1;
        const region = this.region(px - reach, py - reach, px + reach + 1, py + reach + 1);
        let best = -1;
        let bestPoint = at;
        for (let y = 0; y < region.height; y++) {
            for (let x = 0; x < region.width; x++) {
                const index = y * region.width + x;
                const strength = region.strength[index];
                if (strength < contrast || !region.ridge[index]) continue;
                const distance = Math.hypot(region.x + x + 0.5 - at.x, region.y + y + 0.5 - at.y);
                if (distance > width) continue;
                const score = strength * (1 - (0.25 * distance) / width);
                if (score > best) {
                    best = score;
                    bestPoint = edgePoint(region, index, contrast);
                }
            }
        }
        return bestPoint;
    }

    /** Follows edges near `guide`, the pointer path; starts exactly at `from`, ends at `to`. */
    trace(from: Point, to: Point, guide: readonly Point[], settings: MagneticSettings): Point[] {
        const normal = normalized(settings);
        const start = this.clampPoint(from);
        const end = this.clampPoint(to);
        const path = simplifyPolyline([start, ...guide.map((p) => this.clampPoint(p)), end], 0.5);
        const pieces = splitPolyline(path, TRACE_PIECE);
        const out: Point[] = [start];
        let current = start;
        pieces.forEach((piece, index) => {
            const last = index === pieces.length - 1;
            const target = last ? end : this.snap(piece[piece.length - 1], normal);
            out.push(...this.tracePiece(current, target, piece, normal).slice(1));
            current = target;
        });
        return simplifyPolyline(out, 0.5);
    }

    private tracePiece(
        from: Point,
        to: Point,
        guide: readonly Point[],
        settings: MagneticSettings
    ): Point[] {
        const radius = settings.width + 1.5;
        const [ax, ay] = this.pixel(from);
        const [bx, by] = this.pixel(to);
        let left = Math.min(ax, bx);
        let top = Math.min(ay, by);
        let right = Math.max(ax, bx);
        let bottom = Math.max(ay, by);
        for (const point of guide) {
            const [x, y] = this.pixel(point);
            left = Math.min(left, x);
            top = Math.min(top, y);
            right = Math.max(right, x);
            bottom = Math.max(bottom, y);
        }
        const margin = Math.ceil(radius) + 1;
        const region = this.region(
            left - margin,
            top - margin,
            right + margin + 1,
            bottom + margin + 1
        );
        const near = corridor(region, guide, radius);
        const start = (ay - region.y) * region.width + (ax - region.x);
        const goal = (by - region.y) * region.width + (bx - region.x);
        near[start] = 0;
        near[goal] = 0;
        const cells = cheapestPath(region, near, radius * radius, start, goal, settings.contrast);
        if (!cells || cells.length < 2) return [from, to];
        const points = cells.map((cell) => edgePoint(region, cell, settings.contrast));
        points[0] = from;
        points[points.length - 1] = to;
        return points;
    }

    private clampPoint(point: Point): Point {
        const x = Number.isFinite(point.x) ? point.x : 0;
        const y = Number.isFinite(point.y) ? point.y : 0;
        return {
            x: Math.min(this.width, Math.max(0, x)),
            y: Math.min(this.height, Math.max(0, y))
        };
    }

    private pixel(point: Point): [number, number] {
        return [
            Math.min(this.width - 1, Math.max(0, Math.floor(point.x))),
            Math.min(this.height - 1, Math.max(0, Math.floor(point.y)))
        ];
    }

    /** Clipped to the document. */
    private region(left: number, top: number, right: number, bottom: number): Region {
        const x0 = Math.max(0, left);
        const y0 = Math.max(0, top);
        const x1 = Math.min(this.width, right);
        const y1 = Math.min(this.height, bottom);
        const width = Math.max(0, x1 - x0);
        const height = Math.max(0, y1 - y0);
        const size = width * height;
        const region: Region = {
            x: x0,
            y: y0,
            width,
            height,
            strength: new Float32Array(size),
            gradX: new Float32Array(size),
            gradY: new Float32Array(size),
            ridge: new Uint8Array(size),
            offsetX: new Float32Array(size),
            offsetY: new Float32Array(size)
        };
        for (let tileY = Math.floor(y0 / TILE); tileY * TILE < y1; tileY++) {
            for (let tileX = Math.floor(x0 / TILE); tileX * TILE < x1; tileX++) {
                const tile = this.tile(tileX, tileY);
                const tileLeft = tileX * TILE;
                const tileTop = tileY * TILE;
                const tileWidth = Math.min(TILE, this.width - tileLeft);
                const from = Math.max(x0, tileLeft);
                const to = Math.min(x1, tileLeft + tileWidth);
                for (let y = Math.max(y0, tileTop); y < Math.min(y1, tileTop + TILE); y++) {
                    const source = (y - tileTop) * tileWidth + (from - tileLeft);
                    const target = (y - y0) * width + (from - x0);
                    const length = to - from;
                    region.strength.set(tile.strength.subarray(source, source + length), target);
                    region.gradX.set(tile.gradX.subarray(source, source + length), target);
                    region.gradY.set(tile.gradY.subarray(source, source + length), target);
                    region.ridge.set(tile.ridge.subarray(source, source + length), target);
                    region.offsetX.set(tile.offsetX.subarray(source, source + length), target);
                    region.offsetY.set(tile.offsetY.subarray(source, source + length), target);
                }
            }
        }
        return region;
    }

    private tile(tileX: number, tileY: number): EdgeTile {
        const key = tileY * this.columns + tileX;
        let tile = this.tiles.get(key);
        if (!tile) {
            tile = this.computeTile(tileX, tileY);
            this.tiles.set(key, tile);
        }
        return tile;
    }

    /** A margin of two pixels (Sobel, then suppression) makes tiles join seamlessly. */
    private computeTile(tileX: number, tileY: number): EdgeTile {
        const left = tileX * TILE;
        const top = tileY * TILE;
        const width = Math.min(TILE, this.width - left);
        const height = Math.min(TILE, this.height - top);
        const extLeft = Math.max(0, left - 2);
        const extTop = Math.max(0, top - 2);
        const extWidth = Math.min(this.width, left + width + 2) - extLeft;
        const extHeight = Math.min(this.height, top + height + 2) - extTop;
        const pixels = this.source.read(extLeft, extTop, extWidth, extHeight).data;

        const channels = new Float32Array(extWidth * extHeight * 4);
        for (let i = 0; i < extWidth * extHeight; i++) {
            const alpha = pixels[i * 4 + 3] / 255;
            channels[i * 4] = (pixels[i * 4] / 255) * alpha;
            channels[i * 4 + 1] = (pixels[i * 4 + 1] / 255) * alpha;
            channels[i * 4 + 2] = (pixels[i * 4 + 2] / 255) * alpha;
            channels[i * 4 + 3] = alpha;
        }
        const offset = (x: number, y: number): number => {
            const cx = Math.min(extWidth - 1, Math.max(0, x - extLeft));
            const cy = Math.min(extHeight - 1, Math.max(0, y - extTop));
            return (cy * extWidth + cx) * 4;
        };

        const gradLeft = Math.max(extLeft, left - 1);
        const gradTop = Math.max(extTop, top - 1);
        const gradWidth = Math.min(extLeft + extWidth, left + width + 1) - gradLeft;
        const gradHeight = Math.min(extTop + extHeight, top + height + 1) - gradTop;
        const ringStrength = new Float32Array(gradWidth * gradHeight);
        const ringX = new Float32Array(gradWidth * gradHeight);
        const ringY = new Float32Array(gradWidth * gradHeight);
        for (let y = gradTop; y < gradTop + gradHeight; y++) {
            for (let x = gradLeft; x < gradLeft + gradWidth; x++) {
                const nw = offset(x - 1, y - 1);
                const n = offset(x, y - 1);
                const ne = offset(x + 1, y - 1);
                const w = offset(x - 1, y);
                const e = offset(x + 1, y);
                const sw = offset(x - 1, y + 1);
                const s = offset(x, y + 1);
                const se = offset(x + 1, y + 1);
                let best = 0;
                let bestX = 0;
                let bestY = 0;
                for (let c = 0; c < 4; c++) {
                    const gx =
                        channels[ne + c] +
                        2 * channels[e + c] +
                        channels[se + c] -
                        (channels[nw + c] + 2 * channels[w + c] + channels[sw + c]);
                    const gy =
                        channels[sw + c] +
                        2 * channels[s + c] +
                        channels[se + c] -
                        (channels[nw + c] + 2 * channels[n + c] + channels[ne + c]);
                    const magnitude = gx * gx + gy * gy;
                    if (magnitude > best) {
                        best = magnitude;
                        bestX = gx;
                        bestY = gy;
                    }
                }
                const magnitude = Math.sqrt(best);
                const index = (y - gradTop) * gradWidth + (x - gradLeft);
                ringStrength[index] = Math.min(1, magnitude / 4);
                if (magnitude > 1e-6) {
                    ringX[index] = bestX / magnitude;
                    ringY[index] = bestY / magnitude;
                }
            }
        }
        const strengthAt = (x: number, y: number): number => {
            const gx = x - gradLeft;
            const gy = y - gradTop;
            if (gx < 0 || gy < 0 || gx >= gradWidth || gy >= gradHeight) return 0;
            return ringStrength[gy * gradWidth + gx];
        };
        const towards = (value: number, other: number): number =>
            Math.abs(value) >= 0.4142 * Math.abs(other) ? Math.sign(value) : 0;

        const size = width * height;
        const tile: EdgeTile = {
            strength: new Float32Array(size),
            gradX: new Float32Array(size),
            gradY: new Float32Array(size),
            ridge: new Uint8Array(size),
            offsetX: new Float32Array(size),
            offsetY: new Float32Array(size)
        };
        for (let y = top; y < top + height; y++) {
            for (let x = left; x < left + width; x++) {
                const ring = (y - gradTop) * gradWidth + (x - gradLeft);
                const index = (y - top) * width + (x - left);
                const strength = ringStrength[ring];
                const gx = ringX[ring];
                const gy = ringY[ring];
                tile.strength[index] = strength;
                tile.gradX[index] = gx;
                tile.gradY[index] = gy;
                if (strength <= 0 || (gx === 0 && gy === 0)) continue;
                const dx = towards(gx, gy);
                const dy = towards(gy, gx);
                const behind = strengthAt(x - dx, y - dy);
                const ahead = strengthAt(x + dx, y + dy);
                if (strength < behind || strength < ahead) continue;
                tile.ridge[index] = 1;
                const curvature = behind - 2 * strength + ahead;
                const shift =
                    curvature < -1e-6
                        ? Math.min(0.5, Math.max(-0.5, (0.5 * (behind - ahead)) / curvature))
                        : 0;
                tile.offsetX[index] = shift * dx;
                tile.offsetY[index] = shift * dy;
            }
        }
        return tile;
    }
}

/** The edge center if at or above the threshold, else the pixel center. */
function edgePoint(region: Region, index: number, contrast: number): Point {
    const x = region.x + (index % region.width) + 0.5;
    const y = region.y + Math.floor(index / region.width) + 0.5;
    if (!region.ridge[index] || region.strength[index] < contrast) return { x, y };
    return { x: x + region.offsetX[index], y: y + region.offsetY[index] };
}

/** Squared distance to the `guide` path; infinite beyond `radius`. */
function corridor(region: Region, guide: readonly Point[], radius: number): Float32Array {
    const near = new Float32Array(region.width * region.height).fill(Infinity);
    const limit = radius * radius;
    const segments = guide.length === 1 ? [guide[0], guide[0]] : guide;
    for (let i = 1; i < segments.length; i++) {
        const a = segments[i - 1];
        const b = segments[i];
        const x0 = Math.max(region.x, Math.floor(Math.min(a.x, b.x) - radius));
        const y0 = Math.max(region.y, Math.floor(Math.min(a.y, b.y) - radius));
        const x1 = Math.min(region.x + region.width, Math.ceil(Math.max(a.x, b.x) + radius) + 1);
        const y1 = Math.min(region.y + region.height, Math.ceil(Math.max(a.y, b.y) + radius) + 1);
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                const distance = segmentDistanceSquared(x + 0.5, y + 0.5, a, b);
                if (distance > limit) continue;
                const index = (y - region.y) * region.width + (x - region.x);
                if (distance < near[index]) near[index] = distance;
            }
        }
    }
    return near;
}

/** The search discards stale entries itself. */
class MinHeap {
    private readonly costs: number[] = [];
    private readonly items: number[] = [];

    get size(): number {
        return this.items.length;
    }

    push(cost: number, item: number): void {
        const costs = this.costs;
        const items = this.items;
        let index = items.length;
        costs.push(cost);
        items.push(item);
        while (index > 0) {
            const parent = (index - 1) >> 1;
            if (costs[parent] <= cost) break;
            costs[index] = costs[parent];
            items[index] = items[parent];
            index = parent;
        }
        costs[index] = cost;
        items[index] = item;
    }

    pop(top: { cost: number; item: number }): void {
        const costs = this.costs;
        const items = this.items;
        top.cost = costs[0];
        top.item = items[0];
        const lastCost = costs.pop() ?? 0;
        const lastItem = items.pop() ?? 0;
        const size = items.length;
        if (size === 0) return;
        let index = 0;
        for (;;) {
            let child = 2 * index + 1;
            if (child >= size) break;
            if (child + 1 < size && costs[child + 1] < costs[child]) child++;
            if (costs[child] >= lastCost) break;
            costs[index] = costs[child];
            items[index] = items[child];
            index = child;
        }
        costs[index] = lastCost;
        items[index] = lastItem;
    }
}

function cheapestPath(
    region: Region,
    near: Float32Array,
    radiusSquared: number,
    start: number,
    goal: number,
    contrast: number
): number[] | null {
    const { width, height } = region;
    const size = width * height;
    const nodeCost = new Float32Array(size).fill(Infinity);
    const tangentX = new Float32Array(size);
    const tangentY = new Float32Array(size);
    const pullScale = Math.max(1, radiusSquared);
    for (let i = 0; i < size; i++) {
        const distance = near[i];
        if (distance === Infinity) continue;
        const strength = region.strength[i];
        const onEdge = strength >= contrast && region.ridge[i] === 1;
        const good =
            Math.min(1, Math.max(0, (strength - contrast) / Math.max(0.02, contrast))) *
            (0.6 + 0.4 * Math.min(1, strength));
        const pull = Math.min(1, Math.sqrt(distance / pullScale));
        nodeCost[i] =
            WEIGHT_CENTRE * (onEdge ? 0 : 1) +
            WEIGHT_STRENGTH * (1 - good) +
            WEIGHT_LENGTH +
            WEIGHT_GUIDE * pull;
        if (strength >= 0.5 * contrast) {
            tangentX[i] = region.gradY[i];
            tangentY[i] = -region.gradX[i];
        }
    }

    const best = new Float64Array(size).fill(Infinity);
    const cameFrom = new Uint8Array(size).fill(255);
    best[start] = 0;
    const heap = new MinHeap();
    heap.push(0, start);
    const top = { cost: 0, item: 0 };
    while (heap.size > 0) {
        heap.pop(top);
        const current = top.item;
        const cost = top.cost;
        if (cost > best[current]) continue;
        if (current === goal) break;
        const x = current % width;
        const y = (current - x) / width;
        const fromX = tangentX[current];
        const fromY = tangentY[current];
        for (let k = 0; k < 8; k++) {
            const [dx, dy] = NEIGHBOURS[k];
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const next = ny * width + nx;
            const enter = nodeCost[next];
            if (enter === Infinity) continue;
            const length = dx !== 0 && dy !== 0 ? Math.SQRT2 : 1;
            const turn = directionCost(
                fromX,
                fromY,
                tangentX[next],
                tangentY[next],
                dx,
                dy,
                length
            );
            const total = cost + enter * length + WEIGHT_DIRECTION * turn;
            if (total < best[next]) {
                best[next] = total;
                cameFrom[next] = k;
                heap.push(total, next);
            }
        }
    }
    if (best[goal] === Infinity) return null;

    const cells = [goal];
    let current = goal;
    while (current !== start && cells.length <= size) {
        const direction = NEIGHBOURS[cameFrom[current]];
        if (!direction) return null;
        const x = (current % width) - direction[0];
        const y = Math.floor(current / width) - direction[1];
        current = y * width + x;
        cells.push(current);
    }
    cells.reverse();
    return cells;
}

/**
 * f_D in the paper: 0 runs along the edge, up to 1 across it or with a sharp turn. The tangent is
 * an axis, so a gradient sign flip does not make a straight edge expensive.
 */
function directionCost(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    dx: number,
    dy: number,
    length: number
): number {
    if ((fromX === 0 && fromY === 0) || (toX === 0 && toY === 0)) return NEUTRAL_DIRECTION;
    const stepX = dx / length;
    const stepY = dy / length;
    const along = Math.min(1, Math.abs(fromX * stepX + fromY * stepY));
    const into = Math.min(1, Math.abs(stepX * toX + stepY * toY));
    return (2 / (3 * Math.PI)) * (Math.acos(along) + Math.acos(into));
}

function segmentDistanceSquared(px: number, py: number, a: Point, b: Point): number {
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const lengthSquared = vx * vx + vy * vy;
    const t =
        lengthSquared > 0
            ? Math.min(1, Math.max(0, ((px - a.x) * vx + (py - a.y) * vy) / lengthSquared))
            : 0;
    const dx = px - (a.x + t * vx);
    const dy = py - (a.y + t * vy);
    return dx * dx + dy * dy;
}

export function polylineLength(points: readonly Point[]): number {
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    }
    return total;
}

function splitPolyline(points: readonly Point[], piece: number): Point[][] {
    if (points.length === 0) return [];
    const out: Point[][] = [];
    let current: Point[] = [points[0]];
    let accumulated = 0;
    for (let i = 1; i < points.length; i++) {
        let a = points[i - 1];
        const b = points[i];
        let segment = Math.hypot(b.x - a.x, b.y - a.y);
        while (accumulated + segment > piece && segment > 0) {
            const t = Math.min(1, Math.max(0, (piece - accumulated) / segment));
            const cut = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
            current.push(cut);
            out.push(current);
            current = [cut];
            a = cut;
            segment = Math.hypot(b.x - a.x, b.y - a.y);
            accumulated = 0;
        }
        current.push(b);
        accumulated += segment;
    }
    out.push(current);
    return out;
}

/** Ramer-Douglas-Peucker; both ends are kept. */
export function simplifyPolyline(points: readonly Point[], tolerance: number): Point[] {
    const count = points.length;
    if (count < 3) return points.slice();
    const keep = new Uint8Array(count);
    keep[0] = 1;
    keep[count - 1] = 1;
    const limit = tolerance * tolerance;
    const stack: [number, number][] = [[0, count - 1]];
    for (let span = stack.pop(); span; span = stack.pop()) {
        const [first, last] = span;
        if (last <= first + 1) continue;
        let farthest = 0;
        let farthestIndex = first;
        for (let i = first + 1; i < last; i++) {
            const distance = segmentDistanceSquared(
                points[i].x,
                points[i].y,
                points[first],
                points[last]
            );
            if (distance > farthest) {
                farthest = distance;
                farthestIndex = i;
            }
        }
        if (farthest > limit) {
            keep[farthestIndex] = 1;
            stack.push([first, farthestIndex], [farthestIndex, last]);
        }
    }
    return points.filter((_, i) => keep[i] === 1);
}
