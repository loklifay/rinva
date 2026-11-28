import { describe, it, expect } from 'vitest';
import {
    GridSampler,
    buildLattice,
    isGridAtRest,
    latticeBounds,
    latticeCoverage,
    renderLattice,
    restGrid,
    type WarpGrid
} from './meshWarp';
import type { PixelBuffer } from './quadWarp';
import type { PixelRect } from '#lib/types/designer.js';

function buffer(width: number, height: number, pixel: (x: number, y: number) => number[]) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
    }
    return { data, width, height };
}

function moveNode(grid: WarpGrid, column: number, row: number, x: number, y: number): void {
    const at = (row * (grid.columns + 1) + column) * 2;
    grid.nodes[at] = x;
    grid.nodes[at + 1] = y;
}

function render(source: PixelBuffer, grid: WarpGrid): { rect: PixelRect; out: Uint8ClampedArray } {
    const lattice = buildLattice(new GridSampler(grid), source.width, source.height, 1, 1, 8);
    const coverage = latticeCoverage(source, lattice);
    const rect = latticeBounds(lattice, coverage);
    if (!rect) throw new Error('nothing to rasterize');
    const out = new Uint8ClampedArray(rect.width * rect.height * 4);
    renderLattice(source, lattice, coverage, rect, out);
    return { rect, out };
}

describe('spline over mesh nodes', () => {
    it('an untouched mesh is the identity, both inside and beyond the edge', () => {
        const sampler = new GridSampler(restGrid(3, 2, 90, 40));
        for (const [x, y] of [
            [0, 0],
            [17.3, 31.9],
            [90, 40],
            [-1, 41]
        ]) {
            const mapped = sampler.map(x, y);
            expect(mapped.x).toBeCloseTo(x, 9);
            expect(mapped.y).toBeCloseTo(y, 9);
        }
    });

    it('a point under a node moves exactly with it and a distant node stays in place', () => {
        const grid = restGrid(3, 3, 90, 90);
        moveNode(grid, 1, 1, 40, 22);
        const sampler = new GridSampler(grid);

        expect(sampler.map(30, 30)).toEqual({ x: 40, y: 22 });
        expect(sampler.map(90, 90)).toEqual({ x: 90, y: 90 });
        expect(isGridAtRest(grid)).toBe(false);
        expect(isGridAtRest(restGrid(3, 3, 90, 90))).toBe(true);
    });
});

describe('mesh rasterization', () => {
    it('an untouched mesh returns the source byte for byte', () => {
        const source = buffer(37, 23, (x, y) => [
            x * 6,
            y * 11,
            200,
            (x + y) % 3 === 0 ? 0 : 90 + x
        ]);
        const { rect, out } = render(source, restGrid(3, 3, 37, 23));

        const copy = new Uint8ClampedArray(37 * 23 * 4);
        for (let y = 0; y < 23; y++) {
            for (let x = 0; x < 37; x++) {
                const from = ((y - rect.y) * rect.width + (x - rect.x)) * 4;
                copy.set(out.subarray(from, from + 4), (y * 37 + x) * 4);
            }
        }
        const visible = (data: Uint8ClampedArray) =>
            Array.from(data).map((value, index, all) => (all[index - (index % 4) + 3] ? value : 0));
        expect(visible(copy)).toEqual(visible(source.data));
    });

    // A solid fill warped by a rotated grid: only opaque pixels inside, partial ones at the edge.
    it('there are no gaps between triangles', () => {
        const side = 64;
        const source = buffer(side, side, () => [255, 0, 0, 255]);
        const grid = restGrid(4, 4, side, side);
        const angle = 0.37;
        for (let row = 0; row <= 4; row++) {
            for (let column = 0; column <= 4; column++) {
                const x = (column / 4) * side - side / 2;
                const y = (row / 4) * side - side / 2;
                moveNode(
                    grid,
                    column,
                    row,
                    side / 2 + x * Math.cos(angle) - y * Math.sin(angle),
                    side / 2 + x * Math.sin(angle) + y * Math.cos(angle)
                );
            }
        }
        const { rect, out } = render(source, grid);

        const alpha = (x: number, y: number) =>
            x < 0 || y < 0 || x >= rect.width || y >= rect.height
                ? 0
                : out[(y * rect.width + x) * 4 + 3];
        const outside = new Uint8Array(rect.width * rect.height);
        const queue: [number, number][] = [];
        for (let x = 0; x < rect.width; x++) queue.push([x, 0], [x, rect.height - 1]);
        for (let y = 0; y < rect.height; y++) queue.push([0, y], [rect.width - 1, y]);
        while (queue.length > 0) {
            const [x, y] = queue.pop() as [number, number];
            if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) continue;
            if (outside[y * rect.width + x] || alpha(x, y) !== 0) continue;
            outside[y * rect.width + x] = 1;
            queue.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
        }
        const nearOutside = (x: number, y: number) => {
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    const nx = x + dx;
                    const ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= rect.width || ny >= rect.height) return true;
                    if (outside[ny * rect.width + nx]) return true;
                }
            }
            return false;
        };

        const seams: [number, number][] = [];
        for (let y = 0; y < rect.height; y++) {
            for (let x = 0; x < rect.width; x++) {
                if (alpha(x, y) < 255 && !outside[y * rect.width + x] && !nearOutside(x, y)) {
                    seams.push([x, y]);
                }
            }
        }
        expect(seams).toEqual([]);
        expect(
            out.filter((_, index) => index % 4 === 3 && out[index] === 255).length
        ).toBeGreaterThan(side * side * 0.9);
    });

    it('the image edge fades into transparency instead of cutting off', () => {
        const source = buffer(16, 16, () => [0, 0, 255, 255]);
        const grid = restGrid(1, 1, 16, 16);
        for (const [column, row] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1]
        ]) {
            moveNode(grid, column, row, column * 16 + 0.5, row * 16);
        }
        const { rect, out } = render(source, grid);

        const row = 8 - rect.y;
        const alphaAt = (x: number) => out[(row * rect.width + (x - rect.x)) * 4 + 3];
        expect(alphaAt(0)).toBeGreaterThan(0);
        expect(alphaAt(0)).toBeLessThan(255);
        expect(alphaAt(8)).toBe(255);
    });
});
