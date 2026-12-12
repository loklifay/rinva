import { describe, it, expect } from 'vitest';
import { CELL_ABSENT, CELL_KNOWN, CELL_UNKNOWN, solveMembrane, type MembraneGrid } from './poisson';

const WIDTH = 96;
const HEIGHT = 72;

function disc(cx: number, cy: number, radius: number): Uint8Array {
    const cells = new Uint8Array(WIDTH * HEIGHT);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            cells[y * WIDTH + x] = Math.hypot(x - cx, y - cy) < radius ? CELL_UNKNOWN : CELL_KNOWN;
        }
    }
    return cells;
}

function grid(cells: Uint8Array, value: (x: number, y: number) => number): MembraneGrid {
    const values = new Float32Array(WIDTH * HEIGHT);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const i = y * WIDTH + x;
            if (cells[i] === CELL_KNOWN) values[i] = value(x, y);
        }
    }
    return { width: WIDTH, height: HEIGHT, cells, channels: 1, values };
}

/** Successive over-relaxation from zero to full convergence, independent of the cascade. */
function reference(membrane: MembraneGrid): Float32Array {
    const { width, height, cells } = membrane;
    const values = Float64Array.from(membrane.values);
    const relaxation = 1.9;
    for (let sweep = 0; sweep < 100_000; sweep++) {
        let largest = 0;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = y * width + x;
                if (cells[i] !== CELL_UNKNOWN) continue;
                let sum = 0;
                let count = 0;
                const add = (neighbour: number) => {
                    if (cells[neighbour] === CELL_ABSENT) return;
                    sum += values[neighbour];
                    count++;
                };
                if (x > 0) add(i - 1);
                if (x < width - 1) add(i + 1);
                if (y > 0) add(i - width);
                if (y < height - 1) add(i + width);
                const step = sum / count - values[i];
                largest = Math.max(largest, Math.abs(step));
                values[i] += relaxation * step;
            }
        }
        if (largest < 1e-5) break;
    }
    return Float32Array.from(values);
}

function worstDifference(a: Float32Array, b: Float32Array): number {
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    return worst;
}

describe('membrane', () => {
    it('a linear field is harmonic and is reproduced exactly inside', () => {
        const linear = (x: number, y: number) => 50 + 1.2 * x + 0.8 * y;
        const membrane = grid(disc(48, 36, 26), linear);

        solveMembrane(membrane);

        const truth = grid(new Uint8Array(WIDTH * HEIGHT).fill(CELL_KNOWN), linear).values;
        expect(worstDifference(membrane.values, truth)).toBeLessThan(0.3);
    });

    it('the cascade converges to the full solution within less than one channel step', () => {
        const wavy = (x: number, y: number) =>
            128 + 70 * Math.sin(x * 0.21) + 50 * Math.cos(y * 0.13);
        const membrane = grid(disc(45, 36, 28), wavy);
        const expected = reference(membrane);

        solveMembrane(membrane);

        expect(worstDifference(membrane.values, expected)).toBeLessThan(0.5);
    });

    it('missing cells form a free boundary: a flat field stays flat', () => {
        const cells = disc(48, 36, 26);
        for (let x = 0; x < WIDTH; x++) cells[36 * WIDTH + x] = CELL_ABSENT;
        const membrane = grid(cells, () => 90);

        solveMembrane(membrane);

        for (let i = 0; i < cells.length; i++) {
            if (cells[i] === CELL_UNKNOWN) expect(membrane.values[i]).toBeCloseTo(90, 1);
        }
    });
});
