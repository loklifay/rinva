import type { PixelRect, Point } from '#lib/types/designer.js';
import type { PixelBuffer } from './quadWarp';

/**
 * Warp nodes over a `width × height` rectangle: `(columns + 1) × (rows + 1)` points row by row,
 * `x` and `y` interleaved, in rectangle coordinates. A node at rest sits on a uniform grid.
 */
export interface WarpGrid {
    columns: number;
    rows: number;
    width: number;
    height: number;
    nodes: Float64Array;
}

export function restGrid(columns: number, rows: number, width: number, height: number): WarpGrid {
    const nodes = new Float64Array((columns + 1) * (rows + 1) * 2);
    for (let row = 0; row <= rows; row++) {
        for (let column = 0; column <= columns; column++) {
            const at = (row * (columns + 1) + column) * 2;
            nodes[at] = (column / columns) * width;
            nodes[at + 1] = (row / rows) * height;
        }
    }
    return { columns, rows, width, height, nodes };
}

export function restNode(grid: WarpGrid, index: number): Point {
    const column = index % (grid.columns + 1);
    const row = Math.floor(index / (grid.columns + 1));
    return { x: (column / grid.columns) * grid.width, y: (row / grid.rows) * grid.height };
}

/** True if no node is displaced by a visible amount. */
export function isGridAtRest(grid: WarpGrid): boolean {
    const count = grid.nodes.length / 2;
    for (let index = 0; index < count; index++) {
        const rest = restNode(grid, index);
        if (
            Math.abs(grid.nodes[index * 2] - rest.x) > 1e-3 ||
            Math.abs(grid.nodes[index * 2 + 1] - rest.y) > 1e-3
        ) {
            return false;
        }
    }
    return true;
}

function catmullRom(t: number, out: Float64Array): void {
    const t2 = t * t;
    const t3 = t2 * t;
    out[0] = 0.5 * (-t3 + 2 * t2 - t);
    out[1] = 0.5 * (3 * t3 - 5 * t2 + 2);
    out[2] = 0.5 * (-3 * t3 + 4 * t2 + t);
    out[3] = 0.5 * (t3 - t2);
}

/**
 * Smooth mapping through the nodes: a bicubic Catmull-Rom spline that reproduces linear functions,
 * so a grid at rest is the identity. Nodes extend linearly one cell past the edge for support.
 */
export class GridSampler {
    private readonly grid: WarpGrid;
    private readonly extended: Float64Array;
    private readonly stride: number;
    private readonly weightsX = new Float64Array(4);
    private readonly weightsY = new Float64Array(4);

    constructor(grid: WarpGrid) {
        this.grid = grid;
        const { columns, rows, nodes } = grid;
        this.stride = columns + 3;
        const extended = new Float64Array(this.stride * (rows + 3) * 2);
        const at = (column: number, row: number) => ((row + 1) * this.stride + column + 1) * 2;
        for (let row = 0; row <= rows; row++) {
            for (let column = 0; column <= columns; column++) {
                const from = (row * (columns + 1) + column) * 2;
                extended[at(column, row)] = nodes[from];
                extended[at(column, row) + 1] = nodes[from + 1];
            }
            for (const [outside, edge, inner] of [
                [-1, 0, 1],
                [columns + 1, columns, columns - 1]
            ]) {
                for (let axis = 0; axis < 2; axis++) {
                    extended[at(outside, row) + axis] =
                        2 * extended[at(edge, row) + axis] - extended[at(inner, row) + axis];
                }
            }
        }
        for (let column = -1; column <= columns + 1; column++) {
            for (const [outside, edge, inner] of [
                [-1, 0, 1],
                [rows + 1, rows, rows - 1]
            ]) {
                for (let axis = 0; axis < 2; axis++) {
                    extended[at(column, outside) + axis] =
                        2 * extended[at(column, edge) + axis] - extended[at(column, inner) + axis];
                }
            }
        }
        this.extended = extended;
    }

    /** Maps `(x, y)`; outside the rectangle the edge cells continue. */
    mapInto(x: number, y: number, out: Float64Array, at: number): void {
        const { columns, rows, width, height } = this.grid;
        const u = (x / width) * columns;
        const v = (y / height) * rows;
        const column = Math.min(columns - 1, Math.max(0, Math.floor(u)));
        const row = Math.min(rows - 1, Math.max(0, Math.floor(v)));
        catmullRom(u - column, this.weightsX);
        catmullRom(v - row, this.weightsY);
        let mappedX = 0;
        let mappedY = 0;
        for (let j = 0; j < 4; j++) {
            const base = (row + j) * this.stride + column;
            const weightY = this.weightsY[j];
            for (let i = 0; i < 4; i++) {
                const weight = weightY * this.weightsX[i];
                const node = (base + i) * 2;
                mappedX += weight * this.extended[node];
                mappedY += weight * this.extended[node + 1];
            }
        }
        out[at] = mappedX;
        out[at + 1] = mappedY;
    }

    map(x: number, y: number): Point {
        const out = new Float64Array(2);
        this.mapInto(x, y, out, 0);
        return { x: out[0], y: out[1] };
    }
}

/**
 * Dense lattice approximating the smooth mapping piecewise linearly: each cell is two triangles
 * with an exact affine map. Source vertices are in buffer pixels, destinations in output pixels.
 */
export interface WarpLattice {
    columns: number;
    rows: number;
    source: Float64Array;
    target: Float64Array;
}

/** Lattice overhang past the source edge; bilinear sampling fades the edge half a pixel outward. */
const LATTICE_PAD = 1;

/**
 * Lattice with a step of about `step` pixels over a `bufferWidth × bufferHeight` buffer holding
 * the mapped area at `scaleX × scaleY`.
 */
export function buildLattice(
    sampler: GridSampler,
    bufferWidth: number,
    bufferHeight: number,
    scaleX: number,
    scaleY: number,
    step: number
): WarpLattice {
    const spanX = bufferWidth + 2 * LATTICE_PAD;
    const spanY = bufferHeight + 2 * LATTICE_PAD;
    const columns = Math.max(1, Math.ceil(spanX / step));
    const rows = Math.max(1, Math.ceil(spanY / step));
    const count = (columns + 1) * (rows + 1);
    const source = new Float64Array(count * 2);
    const target = new Float64Array(count * 2);
    for (let row = 0; row <= rows; row++) {
        const y = -LATTICE_PAD + (row / rows) * spanY;
        for (let column = 0; column <= columns; column++) {
            const at = (row * (columns + 1) + column) * 2;
            const x = -LATTICE_PAD + (column / columns) * spanX;
            source[at] = x;
            source[at + 1] = y;
            sampler.mapInto(x / scaleX, y / scaleY, target, at);
            target[at] *= scaleX;
            target[at + 1] *= scaleY;
        }
    }
    return { columns, rows, source, target };
}

/** Cells over opaque pixels plus one cell of padding, as edge sampling reads the neighbor. */
export function latticeCoverage(source: PixelBuffer, lattice: WarpLattice): Uint8Array {
    const { columns, rows } = lattice;
    const cellWidth = (source.width + 2 * LATTICE_PAD) / columns;
    const cellHeight = (source.height + 2 * LATTICE_PAD) / rows;
    const marked = new Uint8Array(columns * rows);
    const { data, width, height } = source;
    for (let y = 0; y < height; y++) {
        const row = Math.min(rows - 1, Math.floor((y + 0.5 + LATTICE_PAD) / cellHeight));
        for (let x = 0; x < width; x++) {
            if (data[(y * width + x) * 4 + 3] === 0) continue;
            const column = Math.min(columns - 1, Math.floor((x + 0.5 + LATTICE_PAD) / cellWidth));
            marked[row * columns + column] = 1;
        }
    }
    const covered = new Uint8Array(columns * rows);
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            if (!marked[row * columns + column]) continue;
            for (let dy = -1; dy <= 1; dy++) {
                const near = row + dy;
                if (near < 0 || near >= rows) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const side = column + dx;
                    if (side >= 0 && side < columns) covered[near * columns + side] = 1;
                }
            }
        }
    }
    return covered;
}

/** Destination bounds of covered cells in output pixels; `null` if none. */
export function latticeBounds(lattice: WarpLattice, coverage: Uint8Array): PixelRect | null {
    const { columns, rows, target } = lattice;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            if (!coverage[row * columns + column]) continue;
            for (const corner of [0, 1, columns + 1, columns + 2]) {
                const at = (row * (columns + 1) + column + corner) * 2;
                minX = Math.min(minX, target[at]);
                maxX = Math.max(maxX, target[at]);
                minY = Math.min(minY, target[at + 1]);
                maxY = Math.max(maxY, target[at + 1]);
            }
        }
    }
    if (minX > maxX) return null;
    const x = Math.floor(minX);
    const y = Math.floor(minY);
    return { x, y, width: Math.ceil(maxX) - x, height: Math.ceil(maxY) - y };
}

/** Transparent source border wider than [`LATTICE_PAD`], so sampling needs no bounds checks. */
const SOURCE_PAD = LATTICE_PAD + 1;

function padSource(source: PixelBuffer): PixelBuffer {
    const width = source.width + 2 * SOURCE_PAD;
    const height = source.height + 2 * SOURCE_PAD;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < source.height; row++) {
        data.set(
            source.data.subarray(row * source.width * 4, (row + 1) * source.width * 4),
            ((row + SOURCE_PAD) * width + SOURCE_PAD) * 4
        );
    }
    return { data, width, height };
}

/** Edges flatter than this are checked per pixel; a near-zero slope misplaces spans. */
const SPAN_SLOPE = 1e-3;

/** Edge coefficients `A·x + B·y + C`, always from the lower-numbered vertex. */
function edgeCoefficients(
    target: Float64Array,
    from: number,
    to: number,
    originX: number,
    originY: number,
    out: Float64Array,
    at: number
): void {
    const first = Math.min(from, to) * 2;
    const second = Math.max(from, to) * 2;
    const x0 = target[first] - originX;
    const y0 = target[first + 1] - originY;
    const dx = target[second] - originX - x0;
    const dy = target[second + 1] - originY - y0;
    const sign = from < to ? 1 : -1;
    out[at] = -dy;
    out[at + 1] = dx;
    out[at + 2] = dy * x0 - dx * y0;
    out[at + 3] = sign;
}

/**
 * Draws a lattice triangle into the output, bilinear in premultiplied alpha. A center exactly on
 * an edge goes to one neighbor only, so adjacent triangles leave no gap and no overlap.
 */
function fillTriangle(
    source: PixelBuffer,
    lattice: WarpLattice,
    rect: PixelRect,
    out: Uint8ClampedArray,
    corners: readonly [number, number, number],
    edges: Float64Array
): void {
    const { target } = lattice;
    const [a, b, c] = corners;
    const ax = target[a * 2] - rect.x;
    const ay = target[a * 2 + 1] - rect.y;
    const bx = target[b * 2] - rect.x;
    const by = target[b * 2 + 1] - rect.y;
    const cx = target[c * 2] - rect.x;
    const cy = target[c * 2 + 1] - rect.y;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (!(Math.abs(area) > 1e-12)) return;
    const orientation = area > 0 ? 1 : -1;

    const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5));
    const right = Math.min(rect.width - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    const top = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5));
    const bottom = Math.min(rect.height - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    if (left > right || top > bottom) return;

    edgeCoefficients(target, b, c, rect.x, rect.y, edges, 0);
    edgeCoefficients(target, c, a, rect.x, rect.y, edges, 4);
    edgeCoefficients(target, a, b, rect.x, rect.y, edges, 8);
    const sign0 = edges[3] * orientation;
    const sign1 = edges[7] * orientation;
    const sign2 = edges[11] * orientation;
    const tie0 = sign0 * edges[0] > 0 || (edges[0] === 0 && sign0 * edges[1] > 0);
    const tie1 = sign1 * edges[4] > 0 || (edges[4] === 0 && sign1 * edges[5] > 0);
    const tie2 = sign2 * edges[8] > 0 || (edges[8] === 0 && sign2 * edges[9] > 0);

    const { source: from } = lattice;
    const sax = from[a * 2];
    const say = from[a * 2 + 1];
    const sbx = from[b * 2];
    const sby = from[b * 2 + 1];
    const scx = from[c * 2];
    const scy = from[c * 2 + 1];
    const { data, width, height } = source;

    const slopes = [sign0 * edges[0], sign1 * edges[4], sign2 * edges[8]];
    for (let y = top; y <= bottom; y++) {
        const py = y + 0.5;
        let from = left;
        let to = right;
        for (let edge = 0; edge < 3; edge++) {
            const slope = slopes[edge];
            const at = edge * 4;
            if (!(Math.abs(edges[at]) > SPAN_SLOPE * Math.abs(edges[at + 1]))) continue;
            const crossing = -(edges[at + 1] * py + edges[at + 2]) / edges[at] - 0.5;
            if (slope > 0) from = Math.max(from, Math.ceil(crossing) - 1);
            else to = Math.min(to, Math.floor(crossing) + 1);
        }
        for (let x = from; x <= to; x++) {
            const px = x + 0.5;
            const e0 = sign0 * (edges[0] * px + edges[1] * py + edges[2]);
            if (e0 < 0 || (e0 === 0 && !tie0)) continue;
            const e1 = sign1 * (edges[4] * px + edges[5] * py + edges[6]);
            if (e1 < 0 || (e1 === 0 && !tie1)) continue;
            const e2 = sign2 * (edges[8] * px + edges[9] * py + edges[10]);
            if (e2 < 0 || (e2 === 0 && !tie2)) continue;
            const sum = e0 + e1 + e2;
            if (!(sum > 0)) continue;

            const sampleX = (e0 * sax + e1 * sbx + e2 * scx) / sum - 0.5;
            const sampleY = (e0 * say + e1 * sby + e2 * scy) / sum - 0.5;
            const x0 = Math.min(width - 2, Math.max(0, Math.floor(sampleX) + SOURCE_PAD));
            const y0 = Math.min(height - 2, Math.max(0, Math.floor(sampleY) + SOURCE_PAD));
            const tx = Math.min(1, Math.max(0, sampleX + SOURCE_PAD - x0));
            const ty = Math.min(1, Math.max(0, sampleY + SOURCE_PAD - y0));
            const texel00 = (y0 * width + x0) * 4;
            const texel10 = texel00 + 4;
            const texel01 = texel00 + width * 4;
            const texel11 = texel01 + 4;
            const covered00 = data[texel00 + 3] * (1 - tx) * (1 - ty);
            const covered10 = data[texel10 + 3] * tx * (1 - ty);
            const covered01 = data[texel01 + 3] * (1 - tx) * ty;
            const covered11 = data[texel11 + 3] * tx * ty;
            const alpha = covered00 + covered10 + covered01 + covered11;
            if (alpha <= 0) continue;
            const red =
                data[texel00] * covered00 +
                data[texel10] * covered10 +
                data[texel01] * covered01 +
                data[texel11] * covered11;
            const green =
                data[texel00 + 1] * covered00 +
                data[texel10 + 1] * covered10 +
                data[texel01 + 1] * covered01 +
                data[texel11 + 1] * covered11;
            const blue =
                data[texel00 + 2] * covered00 +
                data[texel10 + 2] * covered10 +
                data[texel01 + 2] * covered01 +
                data[texel11 + 2] * covered11;

            const pixel = (y * rect.width + x) * 4;
            const below = out[pixel + 3];
            if (below === 0) {
                out[pixel] = red / alpha;
                out[pixel + 1] = green / alpha;
                out[pixel + 2] = blue / alpha;
                out[pixel + 3] = alpha;
                continue;
            }
            const over = alpha / 255;
            const kept = (below / 255) * (1 - over);
            const total = over + kept;
            out[pixel] = (red / alpha) * (over / total) + out[pixel] * (kept / total);
            out[pixel + 1] = (green / alpha) * (over / total) + out[pixel + 1] * (kept / total);
            out[pixel + 2] = (blue / alpha) * (over / total) + out[pixel + 2] * (kept / total);
            out[pixel + 3] = total * 255;
        }
    }
}

/** Rasterizes the lattice into `rect` as RGBA rows in `out`, skipping cells outside `coverage`. */
export function renderLattice(
    source: PixelBuffer,
    lattice: WarpLattice,
    coverage: Uint8Array,
    rect: PixelRect,
    out: Uint8ClampedArray
): void {
    const { columns, rows } = lattice;
    const edges = new Float64Array(12);
    const padded = padSource(source);
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            if (!coverage[row * columns + column]) continue;
            const topLeft = row * (columns + 1) + column;
            const topRight = topLeft + 1;
            const bottomLeft = topLeft + columns + 1;
            const bottomRight = bottomLeft + 1;
            fillTriangle(padded, lattice, rect, out, [topLeft, topRight, bottomRight], edges);
            fillTriangle(padded, lattice, rect, out, [topLeft, bottomRight, bottomLeft], edges);
        }
    }
}
