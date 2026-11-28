import type { PixelRect } from '#lib/types/designer.js';
import { grownRect, intersectRect } from '../pixelRect';
import {
    CELL_ABSENT,
    CELL_KNOWN,
    CELL_UNKNOWN,
    sampleMembrane,
    solveMembrane,
    type MembraneGrid
} from '../poisson';
import type { StrokePixels } from './patchTransfer';

/** Cost grows with the stroke box area, and a diagonal stroke would need a frame-sized box. */
const HEAL_TILE = 1024;
/** Coarse values become edges at tile cuts, so a narrow stroke must span a few cells. */
const COARSE_SIDE = 512;
const CHANNELS = 3;

/** Membrane value outside the tile being solved; `false` drops the pixel from the problem. */
type Edge = (x: number, y: number, out: Float32Array, at: number) => boolean;

interface TileProblem extends MembraneGrid {
    stroke: ImageData;
    unknown: number;
}

/**
 * Adds a harmonic membrane of the residual on the ring around the stroke. Boxes larger than `tile`
 * are solved coarse first; a tile cut takes its edge from the neighbor or the coarse solution.
 */
export function healStroke(
    overlay: CanvasRenderingContext2D,
    pixels: StrokePixels,
    area: PixelRect,
    tile = HEAL_TILE
): void {
    const layerRect = { x: 0, y: 0, width: pixels.layer.width, height: pixels.layer.height };
    const bounds = intersectRect(grownRect(area, 1), layerRect);
    if (!bounds) return;

    const parts = tilesOf(bounds, tile);
    const coarse = parts.length > 1 ? coarseMembrane(overlay, pixels, bounds, parts) : null;
    const solved = new Map<number, Float32Array>();
    const layerWidth = pixels.layer.width;
    const edge: Edge = (x, y, out, at) => {
        const membrane = solved.get(y * layerWidth + x);
        if (membrane) {
            out.set(membrane, at);
            return true;
        }
        return coarse?.(x, y, out, at) ?? false;
    };

    for (const part of parts) {
        const grid = intersectRect(grownRect(part, 1), bounds) ?? part;
        const problem = tileProblem(overlay, pixels, grid, part, edge);
        if (problem.unknown === 0) continue;
        solveMembrane(problem);

        const { cells, values, stroke, width, height } = problem;
        const right = part.x + part.width;
        const bottom = part.y + part.height;
        for (let row = 0; row < height; row++) {
            const y = grid.y + row;
            for (let column = 0; column < width; column++) {
                const i = row * width + column;
                if (cells[i] !== CELL_UNKNOWN) continue;
                for (let c = 0; c < CHANNELS; c++)
                    stroke.data[i * 4 + c] += values[i * CHANNELS + c];
                const x = grid.x + column;
                if (x === right - 1 || y === bottom - 1) {
                    solved.set(y * layerWidth + x, values.slice(i * CHANNELS, (i + 1) * CHANNELS));
                }
            }
        }
        overlay.putImageData(stroke, grid.x, grid.y);
    }
}

function tilesOf(bounds: PixelRect, tile: number): PixelRect[] {
    const parts: PixelRect[] = [];
    const right = bounds.x + bounds.width;
    const bottom = bounds.y + bounds.height;
    for (let top = bounds.y; top < bottom; top += tile) {
        for (let left = bounds.x; left < right; left += tile) {
            parts.push({
                x: left,
                y: top,
                width: Math.min(tile, right - left),
                height: Math.min(tile, bottom - top)
            });
        }
    }
    return parts;
}

/** Pixels inside `core` are unknown, those outside come from `edge`. */
function tileProblem(
    overlay: CanvasRenderingContext2D,
    pixels: StrokePixels,
    grid: PixelRect,
    core: PixelRect,
    edge: Edge | null
): TileProblem {
    const { width, height } = grid;
    const stroke = overlay.getImageData(grid.x, grid.y, width, height);
    const painted = stroke.data;
    const cells = new Uint8Array(width * height);
    const values = new Float32Array(width * height * CHANNELS);
    const problem = { width, height, cells, channels: CHANNELS, values, stroke, unknown: 0 };
    const coreRight = core.x + core.width;
    const coreBottom = core.y + core.height;

    for (let row = 0; row < height; row++) {
        const y = grid.y + row;
        for (let column = 0; column < width; column++) {
            const i = row * width + column;
            if (painted[i * 4 + 3] === 0) continue;
            const x = grid.x + column;
            if (x >= core.x && x < coreRight && y >= core.y && y < coreBottom) {
                cells[i] = CELL_UNKNOWN;
                problem.unknown++;
            } else if (edge?.(x, y, values, i * CHANNELS)) {
                cells[i] = CELL_KNOWN;
            }
        }
    }
    if (problem.unknown === 0) return problem;

    const before = pixels.layer.read(grid.x, grid.y, width, height).data;
    const source = pixels.source.read(grid.x, grid.y, width, height).data;
    const neighbourSum = new Float64Array(CHANNELS);
    let neighbours = 0;
    const take = (n: number) => {
        if (cells[n] !== CELL_UNKNOWN) return;
        for (let c = 0; c < CHANNELS; c++) neighbourSum[c] += painted[n * 4 + c];
        neighbours++;
    };
    for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
            const i = row * width + column;
            const o = i * 4;
            if (cells[i] !== CELL_ABSENT || painted[o + 3] !== 0 || before[o + 3] === 0) continue;

            neighbourSum.fill(0);
            neighbours = 0;
            if (column > 0) take(i - 1);
            if (column + 1 < width) take(i + 1);
            if (row > 0) take(i - width);
            if (row + 1 < height) take(i + width);
            if (neighbours === 0) continue;

            cells[i] = CELL_KNOWN;
            const hasSource = source[o + 3] !== 0;
            for (let c = 0; c < CHANNELS; c++) {
                const guide = hasSource ? source[o + c] : neighbourSum[c] / neighbours;
                values[i * CHANNELS + c] = before[o + c] - guide;
            }
        }
    }
    return problem;
}

/** A cell is known (mean residual) if the ring hits it, else unknown if the stroke hits it. */
function coarseMembrane(
    overlay: CanvasRenderingContext2D,
    pixels: StrokePixels,
    bounds: PixelRect,
    parts: PixelRect[]
): Edge {
    const step = Math.ceil(Math.max(bounds.width, bounds.height) / COARSE_SIDE);
    const width = Math.ceil(bounds.width / step);
    const height = Math.ceil(bounds.height / step);
    const cells = new Uint8Array(width * height);
    const values = new Float32Array(width * height * CHANNELS);
    const counts = new Uint32Array(width * height);

    for (const part of parts) {
        const grid = intersectRect(grownRect(part, 1), bounds) ?? part;
        const problem = tileProblem(overlay, pixels, grid, grid, null);
        if (problem.unknown === 0) continue;
        for (let y = part.y; y < part.y + part.height; y++) {
            for (let x = part.x; x < part.x + part.width; x++) {
                const i = (y - grid.y) * grid.width + x - grid.x;
                const state = problem.cells[i];
                if (state === CELL_ABSENT) continue;
                const cell =
                    Math.floor((y - bounds.y) / step) * width + Math.floor((x - bounds.x) / step);
                if (state === CELL_UNKNOWN) {
                    cells[cell] = CELL_UNKNOWN;
                    continue;
                }
                counts[cell]++;
                for (let c = 0; c < CHANNELS; c++) {
                    values[cell * CHANNELS + c] += problem.values[i * CHANNELS + c];
                }
            }
        }
    }
    for (let cell = 0; cell < cells.length; cell++) {
        if (counts[cell] === 0) continue;
        cells[cell] = CELL_KNOWN;
        for (let c = 0; c < CHANNELS; c++) values[cell * CHANNELS + c] /= counts[cell];
    }

    const coarse = { width, height, cells, channels: CHANNELS, values };
    solveMembrane(coarse);
    return (x, y, out, at) =>
        sampleMembrane(
            coarse,
            (x - bounds.x + 0.5) / step - 0.5,
            (y - bounds.y + 0.5) / step - 0.5,
            out,
            at
        );
}
