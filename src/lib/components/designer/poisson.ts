/**
 * Gradient-domain transfer (Pérez, Gangnet, Blake, "Poisson Image Editing", SIGGRAPH 2003).
 * A patch guided by `∇src` is `src + h`, where `h` is a harmonic membrane (`Δh = 0`) with
 * boundary values `dst − src`. Solved by SOR on a 4-neighbor grid, coarse to fine, with each
 * coarse solution interpolated bilinearly as the next initial guess.
 */

/** Cell outside the problem: neither value nor unknown, invisible to its neighbors. */
export const CELL_ABSENT = 0;
/** Boundary value. */
export const CELL_KNOWN = 1;
/** Unknown solved for. */
export const CELL_UNKNOWN = 2;

export interface MembraneGrid {
    width: number;
    height: number;
    /** One `CELL_*` kind per pixel. */
    cells: Uint8Array;
    channels: number;
    /** Interleaved channels: boundary values for known cells, the solution for unknown ones. */
    values: Float32Array;
}

/** Convergence threshold: largest correction per sweep, in 0…255 channel units. */
const TOLERANCE = 0.005;
/** Sweeps per level except the coarsest; a 96×72 disc matches full Gauss-Seidel within 1/255. */
const FINE_SWEEPS = 30;
const FINE_OMEGA = 1.7;
const COARSE_SWEEPS = 2000;
const COARSE_OMEGA = 1.85;
const MAX_DEPTH = 16;

/** Solves `Δv = 0` in unknown cells with boundary values from known ones. */
export function solveMembrane(grid: MembraneGrid): void {
    solveLevel(grid, 0);
}

function solveLevel(grid: MembraneGrid, depth: number): void {
    let unknown = 0;
    let known = 0;
    for (const cell of grid.cells) {
        if (cell === CELL_UNKNOWN) unknown++;
        else if (cell === CELL_KNOWN) known++;
    }
    if (unknown === 0 || known === 0) return;

    if (grid.width >= 8 && grid.height >= 8 && unknown > 64 && depth < MAX_DEPTH) {
        const coarse = restrict(grid);
        solveLevel(coarse, depth + 1);
        prolong(coarse, grid);
        relax(grid, FINE_SWEEPS, FINE_OMEGA);
    } else {
        fillWithKnownMean(grid);
        relax(grid, COARSE_SWEEPS, COARSE_OMEGA);
    }
}

/** A coarse cell is known if any of its four pixels is, holding their average. */
function restrict(grid: MembraneGrid): MembraneGrid {
    const { width, height, cells, channels, values } = grid;
    const coarseWidth = Math.ceil(width / 2);
    const coarseHeight = Math.ceil(height / 2);
    const coarseCells = new Uint8Array(coarseWidth * coarseHeight);
    const coarseValues = new Float32Array(coarseWidth * coarseHeight * channels);

    for (let cy = 0; cy < coarseHeight; cy++) {
        for (let cx = 0; cx < coarseWidth; cx++) {
            const coarse = cy * coarseWidth + cx;
            let count = 0;
            let anyUnknown = false;
            for (let dy = 0; dy < 2; dy++) {
                const y = cy * 2 + dy;
                if (y >= height) continue;
                for (let dx = 0; dx < 2; dx++) {
                    const x = cx * 2 + dx;
                    if (x >= width) continue;
                    const fine = y * width + x;
                    if (cells[fine] === CELL_UNKNOWN) anyUnknown = true;
                    if (cells[fine] !== CELL_KNOWN) continue;
                    count++;
                    for (let c = 0; c < channels; c++) {
                        coarseValues[coarse * channels + c] += values[fine * channels + c];
                    }
                }
            }
            if (count > 0) {
                coarseCells[coarse] = CELL_KNOWN;
                for (let c = 0; c < channels; c++) coarseValues[coarse * channels + c] /= count;
            } else if (anyUnknown) {
                coarseCells[coarse] = CELL_UNKNOWN;
            }
        }
    }

    return {
        width: coarseWidth,
        height: coarseHeight,
        cells: coarseCells,
        channels,
        values: coarseValues
    };
}

/**
 * Bilinear grid value at `(x, y)`, where cell `(i, j)` is centered at `(i, j)`; absent cells drop
 * out with weights renormalized. Writes to `out` at `at`; `false` if all four cells are absent.
 */
export function sampleMembrane(
    grid: MembraneGrid,
    x: number,
    y: number,
    out: Float32Array,
    at: number
): boolean {
    const { width, height, cells, channels, values } = grid;
    const fx = Math.min(Math.max(x, 0), width - 1);
    const fy = Math.min(Math.max(y, 0), height - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, width - 1);
    const y1 = Math.min(y0 + 1, height - 1);
    const tx = fx - x0;
    const ty = fy - y0;

    const a = y0 * width + x0;
    const b = y0 * width + x1;
    const d = y1 * width + x0;
    const e = y1 * width + x1;
    const wa = cells[a] === CELL_ABSENT ? 0 : (1 - tx) * (1 - ty);
    const wb = cells[b] === CELL_ABSENT ? 0 : tx * (1 - ty);
    const wd = cells[d] === CELL_ABSENT ? 0 : (1 - tx) * ty;
    const we = cells[e] === CELL_ABSENT ? 0 : tx * ty;
    const weight = wa + wb + wd + we;
    if (weight === 0) return false;
    for (let c = 0; c < channels; c++) {
        const sum =
            values[a * channels + c] * wa +
            values[b * channels + c] * wb +
            values[d * channels + c] * wd +
            values[e * channels + c] * we;
        out[at + c] = sum / weight;
    }
    return true;
}

/** Interpolates the coarse solution into unknown cells; their parent cell is never absent. */
function prolong(coarse: MembraneGrid, fine: MembraneGrid): void {
    const { width, height, cells, channels, values } = fine;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const index = y * width + x;
            if (cells[index] !== CELL_UNKNOWN) continue;
            sampleMembrane(
                coarse,
                (x + 0.5) / 2 - 0.5,
                (y + 0.5) / 2 - 0.5,
                values,
                index * channels
            );
        }
    }
}

function fillWithKnownMean(grid: MembraneGrid): void {
    const { cells, channels, values } = grid;
    const mean = new Float64Array(channels);
    let count = 0;
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] !== CELL_KNOWN) continue;
        count++;
        for (let c = 0; c < channels; c++) mean[c] += values[i * channels + c];
    }
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] !== CELL_UNKNOWN) continue;
        for (let c = 0; c < channels; c++) values[i * channels + c] = mean[c] / count;
    }
}

const LEFT = 1;
const RIGHT = 2;
const UP = 4;
const DOWN = 8;

/** SOR sweeps until corrections drop below [`TOLERANCE`]; absent neighbors are free (Neumann). */
function relax(grid: MembraneGrid, sweeps: number, omega: number): void {
    const { width, height, cells, channels, values } = grid;
    const present = (x: number, y: number) =>
        x >= 0 && y >= 0 && x < width && y < height && cells[y * width + x] !== CELL_ABSENT;

    let total = 0;
    for (const cell of cells) if (cell === CELL_UNKNOWN) total++;
    const indices = new Int32Array(total);
    const neighbours = new Uint8Array(total);
    const counts = new Uint8Array(total);
    let k = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (cells[y * width + x] !== CELL_UNKNOWN) continue;
            let mask = 0;
            if (present(x - 1, y)) mask |= LEFT;
            if (present(x + 1, y)) mask |= RIGHT;
            if (present(x, y - 1)) mask |= UP;
            if (present(x, y + 1)) mask |= DOWN;
            indices[k] = y * width + x;
            neighbours[k] = mask;
            counts[k] = (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) + ((mask >> 3) & 1);
            k++;
        }
    }

    const row = width * channels;
    for (let sweep = 0; sweep < sweeps; sweep++) {
        let largest = 0;
        for (let n = 0; n < total; n++) {
            const count = counts[n];
            if (count === 0) continue;
            const mask = neighbours[n];
            const base = indices[n] * channels;
            for (let c = 0; c < channels; c++) {
                const i = base + c;
                let sum = 0;
                if (mask & LEFT) sum += values[i - channels];
                if (mask & RIGHT) sum += values[i + channels];
                if (mask & UP) sum += values[i - row];
                if (mask & DOWN) sum += values[i + row];
                const delta = omega * (sum / count - values[i]);
                values[i] += delta;
                const size = delta < 0 ? -delta : delta;
                if (size > largest) largest = size;
            }
        }
        if (largest < TOLERANCE) break;
    }
}
