import type { Point } from '#lib/types/designer.js';
import type { PixelBuffer } from './quadWarp';
import { restGrid, restNode, type WarpGrid } from './meshWarp';

/** A mesh triangle point given by its rest-state vertex weights, and where it is pulled to. */
export interface PuppetPin {
    corners: [number, number, number];
    weights: [number, number, number];
    target: Point;
}

/** Pin stiffness relative to the mesh; a penalty, so one factorization serves all pin positions. */
const PIN_WEIGHT = 1e4;

/** Banded Cholesky `A = L·Lᵀ`, at most `band` nonzeros below the diagonal; cost `n·band²`. */
class BandedCholesky {
    private readonly size: number;
    private readonly band: number;
    private readonly lower: Float64Array;

    private constructor(size: number, band: number, lower: Float64Array) {
        this.size = size;
        this.band = band;
        this.lower = lower;
    }

    /** `null` if the matrix is not positive definite. */
    static factor(size: number, band: number, matrix: Float64Array): BandedCholesky | null {
        const width = band + 1;
        const lower = new Float64Array(matrix);
        for (let k = 0; k < size; k++) {
            for (let j = Math.max(0, k - band); j <= k; j++) {
                let sum = lower[k * width + (k - j)];
                for (let m = Math.max(0, k - band); m < j; m++) {
                    sum -= lower[k * width + (k - m)] * lower[j * width + (j - m)];
                }
                if (j === k) {
                    if (!(sum > 0)) return null;
                    lower[k * width] = Math.sqrt(sum);
                } else {
                    lower[k * width + (k - j)] = sum / lower[j * width];
                }
            }
        }
        return new BandedCholesky(size, band, lower);
    }

    solve(values: Float64Array): void {
        const { size, band, lower } = this;
        const width = band + 1;
        for (let k = 0; k < size; k++) {
            let sum = values[k];
            for (let m = Math.max(0, k - band); m < k; m++)
                sum -= lower[k * width + (k - m)] * values[m];
            values[k] = sum / lower[k * width];
        }
        for (let k = size - 1; k >= 0; k--) {
            let sum = values[k];
            for (let m = k + 1; m <= Math.min(size - 1, k + band); m++) {
                sum -= lower[m * width + (m - k)] * values[m];
            }
            values[k] = sum / lower[k * width];
        }
    }
}

/**
 * As-rigid-as-possible puppet warp (Sorkine, Alexa 2007) on a cell grid: each vertex picks its
 * best-fit rotation, then positions are solved so edges are rotated copies and pins hold.
 * Only cells over opaque pixels exist, so separated parts do not pull each other.
 */
export class PuppetMesh {
    readonly grid: WarpGrid;
    readonly pins: PuppetPin[] = [];
    private readonly occupied: Uint8Array;
    /** Edge weight rightward and downward from a node: half per adjacent cell. */
    private readonly weightRight: Float64Array;
    private readonly weightDown: Float64Array;
    private readonly component: Int32Array;
    private unknowns: Int32Array = new Int32Array(0);
    private order: number[] = [];
    private factor: BandedCholesky | null = null;
    private rotations = new Float64Array(0);

    constructor(
        columns: number,
        rows: number,
        width: number,
        height: number,
        occupied: Uint8Array
    ) {
        this.grid = restGrid(columns, rows, width, height);
        this.occupied = occupied;
        const nodes = (columns + 1) * (rows + 1);
        this.weightRight = new Float64Array(nodes);
        this.weightDown = new Float64Array(nodes);
        for (let row = 0; row < rows; row++) {
            for (let column = 0; column < columns; column++) {
                if (!occupied[row * columns + column]) continue;
                const topLeft = row * (columns + 1) + column;
                this.weightRight[topLeft] += 0.5;
                this.weightRight[topLeft + columns + 1] += 0.5;
                this.weightDown[topLeft] += 0.5;
                this.weightDown[topLeft + 1] += 0.5;
            }
        }
        this.component = this.labelComponents();
    }

    isOccupied(column: number, row: number): boolean {
        return this.occupied[row * this.grid.columns + column] === 1;
    }

    private neighbours(node: number): [number, number][] {
        const stride = this.grid.columns + 1;
        const column = node % stride;
        const result: [number, number][] = [];
        if (this.weightRight[node] > 0) result.push([node + 1, this.weightRight[node]]);
        if (column > 0 && this.weightRight[node - 1] > 0) {
            result.push([node - 1, this.weightRight[node - 1]]);
        }
        if (this.weightDown[node] > 0) result.push([node + stride, this.weightDown[node]]);
        if (node >= stride && this.weightDown[node - stride] > 0) {
            result.push([node - stride, this.weightDown[node - stride]]);
        }
        return result;
    }

    /** Connected components by edges; a node without cells gets `-1`. */
    private labelComponents(): Int32Array {
        const count = this.weightRight.length;
        const labels = new Int32Array(count).fill(-1);
        let next = 0;
        for (let start = 0; start < count; start++) {
            if (labels[start] !== -1 || this.neighbours(start).length === 0) continue;
            labels[start] = next;
            const queue = [start];
            while (queue.length > 0) {
                const node = queue.pop() as number;
                for (const [near] of this.neighbours(node)) {
                    if (labels[near] !== -1) continue;
                    labels[near] = next;
                    queue.push(near);
                }
            }
            next++;
        }
        return labels;
    }

    /** Deformed triangle under the point and the point's weights in it; `null` if off the mesh. */
    locate(point: Point): Pick<PuppetPin, 'corners' | 'weights'> | null {
        const { columns, rows, nodes } = this.grid;
        for (let row = 0; row < rows; row++) {
            for (let column = 0; column < columns; column++) {
                if (!this.isOccupied(column, row)) continue;
                const topLeft = row * (columns + 1) + column;
                const triangles: [number, number, number][] = [
                    [topLeft, topLeft + 1, topLeft + columns + 2],
                    [topLeft, topLeft + columns + 2, topLeft + columns + 1]
                ];
                for (const corners of triangles) {
                    const [a, b, c] = corners.map((index) => ({
                        x: nodes[index * 2],
                        y: nodes[index * 2 + 1]
                    }));
                    const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
                    if (Math.abs(area) < 1e-9) continue;
                    const wb =
                        ((point.x - a.x) * (c.y - a.y) - (point.y - a.y) * (c.x - a.x)) / area;
                    const wc =
                        ((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)) / area;
                    const wa = 1 - wb - wc;
                    if (wa >= -1e-9 && wb >= -1e-9 && wc >= -1e-9) {
                        return { corners, weights: [wa, wb, wc] };
                    }
                }
            }
        }
        return null;
    }

    pinPosition(pin: PuppetPin): Point {
        const { nodes } = this.grid;
        let x = 0;
        let y = 0;
        for (let i = 0; i < 3; i++) {
            x += pin.weights[i] * nodes[pin.corners[i] * 2];
            y += pin.weights[i] * nodes[pin.corners[i] * 2 + 1];
        }
        return { x, y };
    }

    pinRest(pin: PuppetPin): Point {
        let x = 0;
        let y = 0;
        for (let i = 0; i < 3; i++) {
            const rest = restNode(this.grid, pin.corners[i]);
            x += pin.weights[i] * rest.x;
            y += pin.weights[i] * rest.y;
        }
        return { x, y };
    }

    /** Places pins from rest positions and targets; call on a mesh at rest. */
    restorePins(pins: { source: Point; target: Point }[]): void {
        for (const { source, target } of pins) {
            const place = this.locate(source);
            if (place) this.pins.push({ ...place, target: { ...target } });
        }
        this.refactor();
    }

    /** Pins the point where it currently lies on the mesh; `null` if off the mesh. */
    addPin(point: Point): number | null {
        const place = this.locate(point);
        if (!place) return null;
        this.pins.push({ ...place, target: { x: point.x, y: point.y } });
        this.refactor();
        return this.pins.length - 1;
    }

    removePin(index: number): void {
        this.pins.splice(index, 1);
        this.refactor();
        this.solve(1);
    }

    /** The system matrix depends only on which nodes are pinned, not on where they are pulled. */
    private refactor(): void {
        const { columns, rows } = this.grid;
        const stride = columns + 1;
        const pinned = new Set(this.pins.map((pin) => this.component[pin.corners[0]]));
        const total = (columns + 1) * (rows + 1);
        const unknowns = new Int32Array(total).fill(-1);
        const order: number[] = [];
        const byRows = columns <= rows;
        const outer = byRows ? rows + 1 : columns + 1;
        const inner = byRows ? columns + 1 : rows + 1;
        for (let major = 0; major < outer; major++) {
            for (let minor = 0; minor < inner; minor++) {
                const node = byRows ? major * stride + minor : minor * stride + major;
                if (!pinned.has(this.component[node]) || this.component[node] === -1) continue;
                unknowns[node] = order.length;
                order.push(node);
            }
        }
        this.unknowns = unknowns;
        this.order = order;
        this.rotations = new Float64Array(total * 2);
        if (order.length === 0) {
            this.factor = null;
            return;
        }

        const entries: [number, number, number][] = [];
        for (const node of order) {
            const row = unknowns[node];
            let diagonal = 0;
            for (const [near, weight] of this.neighbours(node)) {
                diagonal += weight;
                entries.push([row, unknowns[near], -weight]);
            }
            entries.push([row, row, diagonal]);
        }
        for (const pin of this.pins) {
            for (let i = 0; i < 3; i++) {
                for (let j = 0; j < 3; j++) {
                    entries.push([
                        unknowns[pin.corners[i]],
                        unknowns[pin.corners[j]],
                        PIN_WEIGHT * pin.weights[i] * pin.weights[j]
                    ]);
                }
            }
        }
        let band = 0;
        for (const [row, column] of entries) band = Math.max(band, row - column);
        const width = band + 1;
        const matrix = new Float64Array(order.length * width);
        for (const [row, column, value] of entries) {
            if (column <= row) matrix[row * width + (row - column)] += value;
        }
        this.factor = BandedCholesky.factor(order.length, band, matrix);
    }

    /** Rotation-then-position steps from the current nodes, so a drag refines frame by frame. */
    solve(iterations: number): void {
        const factor = this.factor;
        const { nodes } = this.grid;
        if (!factor) {
            this.resetUnpinned();
            this.extendOutside();
            return;
        }
        const size = this.order.length;
        const rhsX = new Float64Array(size);
        const rhsY = new Float64Array(size);
        for (let step = 0; step < iterations; step++) {
            for (const node of this.order) {
                const rest = restNode(this.grid, node);
                let dot = 0;
                let cross = 0;
                for (const [near, weight] of this.neighbours(node)) {
                    const other = restNode(this.grid, near);
                    const restX = rest.x - other.x;
                    const restY = rest.y - other.y;
                    const nowX = nodes[node * 2] - nodes[near * 2];
                    const nowY = nodes[node * 2 + 1] - nodes[near * 2 + 1];
                    dot += weight * (restX * nowX + restY * nowY);
                    cross += weight * (restX * nowY - restY * nowX);
                }
                const angle = Math.atan2(cross, dot);
                this.rotations[node * 2] = Math.cos(angle);
                this.rotations[node * 2 + 1] = Math.sin(angle);
            }

            rhsX.fill(0);
            rhsY.fill(0);
            for (const node of this.order) {
                const row = this.unknowns[node];
                const rest = restNode(this.grid, node);
                for (const [near, weight] of this.neighbours(node)) {
                    const other = restNode(this.grid, near);
                    const restX = rest.x - other.x;
                    const restY = rest.y - other.y;
                    const cos = (this.rotations[node * 2] + this.rotations[near * 2]) / 2;
                    const sin = (this.rotations[node * 2 + 1] + this.rotations[near * 2 + 1]) / 2;
                    rhsX[row] += weight * (cos * restX - sin * restY);
                    rhsY[row] += weight * (sin * restX + cos * restY);
                }
            }
            for (const pin of this.pins) {
                for (let i = 0; i < 3; i++) {
                    const row = this.unknowns[pin.corners[i]];
                    rhsX[row] += PIN_WEIGHT * pin.weights[i] * pin.target.x;
                    rhsY[row] += PIN_WEIGHT * pin.weights[i] * pin.target.y;
                }
            }
            factor.solve(rhsX);
            factor.solve(rhsY);
            for (const node of this.order) {
                nodes[node * 2] = rhsX[this.unknowns[node]];
                nodes[node * 2 + 1] = rhsY[this.unknowns[node]];
            }
        }
        this.resetUnpinned();
        this.extendOutside();
    }

    private resetUnpinned(): void {
        const { nodes } = this.grid;
        for (let node = 0; node < this.component.length; node++) {
            if (this.component[node] === -1 || this.unknowns[node] !== -1) continue;
            const rest = restNode(this.grid, node);
            nodes[node * 2] = rest.x;
            nodes[node * 2 + 1] = rest.y;
        }
    }

    /** Cell-less nodes continue neighbors' displacement outward; the spline reads them. */
    private extendOutside(): void {
        const { columns, rows, nodes } = this.grid;
        const stride = columns + 1;
        const total = stride * (rows + 1);
        const known = new Uint8Array(total);
        for (let node = 0; node < total; node++) known[node] = this.component[node] === -1 ? 0 : 1;
        let frontier = true;
        while (frontier) {
            frontier = false;
            const ring: [number, number, number][] = [];
            for (let node = 0; node < total; node++) {
                if (known[node]) continue;
                const column = node % stride;
                const row = Math.floor(node / stride);
                let shiftX = 0;
                let shiftY = 0;
                let votes = 0;
                for (const [dx, dy] of [
                    [1, 0],
                    [-1, 0],
                    [0, 1],
                    [0, -1]
                ]) {
                    const near = { column: column + dx, row: row + dy };
                    if (
                        near.column < 0 ||
                        near.column > columns ||
                        near.row < 0 ||
                        near.row > rows
                    ) {
                        continue;
                    }
                    const first = near.row * stride + near.column;
                    if (!known[first]) continue;
                    const firstRest = restNode(this.grid, first);
                    let estimateX = nodes[first * 2] - firstRest.x;
                    let estimateY = nodes[first * 2 + 1] - firstRest.y;
                    const far = { column: column + 2 * dx, row: row + 2 * dy };
                    if (
                        far.column >= 0 &&
                        far.column <= columns &&
                        far.row >= 0 &&
                        far.row <= rows
                    ) {
                        const second = far.row * stride + far.column;
                        if (known[second]) {
                            const secondRest = restNode(this.grid, second);
                            estimateX = 2 * estimateX - (nodes[second * 2] - secondRest.x);
                            estimateY = 2 * estimateY - (nodes[second * 2 + 1] - secondRest.y);
                        }
                    }
                    shiftX += estimateX;
                    shiftY += estimateY;
                    votes++;
                }
                if (votes > 0) ring.push([node, shiftX / votes, shiftY / votes]);
            }
            for (const [node, shiftX, shiftY] of ring) {
                const rest = restNode(this.grid, node);
                nodes[node * 2] = rest.x + shiftX;
                nodes[node * 2 + 1] = rest.y + shiftY;
                known[node] = 1;
                frontier = true;
            }
        }
    }
}

/** Cells of the `columns × rows` grid over the buffer that contain an opaque pixel. */
export function occupiedCells(source: PixelBuffer, columns: number, rows: number): Uint8Array {
    const occupied = new Uint8Array(columns * rows);
    const { data, width, height } = source;
    for (let y = 0; y < height; y++) {
        const row = Math.min(rows - 1, Math.floor(((y + 0.5) / height) * rows));
        for (let x = 0; x < width; x++) {
            if (data[(y * width + x) * 4 + 3] === 0) continue;
            occupied[
                row * columns + Math.min(columns - 1, Math.floor(((x + 0.5) / width) * columns))
            ] = 1;
        }
    }
    return occupied;
}
