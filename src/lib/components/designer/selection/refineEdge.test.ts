import { describe, it, expect, afterEach, vi } from 'vitest';
import { createMask } from './mask';
import {
    REFINE_EDGE_DEFAULTS,
    REFINE_TILE,
    coverageBlocks,
    decontaminateColors,
    refineCoverage,
    refineEdge,
    refineLayout,
    shiftCoverage,
    type GuidePlanes,
    type RefineEdgeOptions,
    type RgbaImage
} from './refineEdge';
import { createRefineEdgeSession } from './refineEdgeSession';
import {
    createTilePool,
    runRefineJob,
    type RefineReply,
    type RefineRequest,
    type TilePool
} from './refineEdgeThreads';
import type { SelectionMask } from '#lib/types/designer.js';

// Stripes with a vertical edge: coverage depends only on the column, so one row shows the edge.

const WIDTH = 64;
const HEIGHT = 16;

function options(overrides: Partial<RefineEdgeOptions>): RefineEdgeOptions {
    return { ...REFINE_EDGE_DEFAULTS, ...overrides };
}

function stripe(edge: number, width = WIDTH, height = HEIGHT): Float32Array {
    const alpha = new Float32Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = i % width < edge ? 1 : 0;
    return alpha;
}

function grayGuide(level: (x: number) => number, width = WIDTH, height = HEIGHT): GuidePlanes {
    const plane = new Float32Array(width * height);
    for (let i = 0; i < plane.length; i++) plane[i] = level(i % width);
    return { red: plane, green: Float32Array.from(plane), blue: Float32Array.from(plane) };
}

function row(alpha: Float32Array, y = HEIGHT / 2, width = WIDTH): number[] {
    return Array.from(alpha.subarray(y * width, (y + 1) * width));
}

function softColumns(alpha: Float32Array): number[] {
    return row(alpha).flatMap((value, x) => (value > 0.02 && value < 0.98 ? [x] : []));
}

describe('edge from the image', () => {
    it('moves the selection edge to the image step within the radius', () => {
        const guide = grayGuide((x) => (x < 34 ? 0.1 : 0.9));
        const refined = row(
            refineCoverage(stripe(32), guide, WIDTH, HEIGHT, options({ radius: 8 }))
        );

        expect(refined[32]).toBeGreaterThan(0.5);
        expect(refined[33]).toBeGreaterThan(0.5);
        expect(refined[34]).toBeLessThan(0.05);
    });

    it('a smooth image transition gives smooth coverage of the same width', () => {
        const ramp = (x: number) => Math.min(1, Math.max(0, (40 - x) / 16));
        const guide = grayGuide((x) => 0.1 + 0.8 * (1 - ramp(x)));
        const refined = refineCoverage(stripe(32), guide, WIDTH, HEIGHT, options({ radius: 12 }));
        const values = row(refined);

        expect(softColumns(refined).length).toBeGreaterThanOrEqual(10);
        for (let x = 26; x < 38; x++)
            expect(values[x]).toBeGreaterThanOrEqual(values[x + 1] - 1e-3);
    });

    it('a sharp image step keeps the edge sharp', () => {
        const guide = grayGuide((x) => (x < 32 ? 0.1 : 0.9));
        const refined = refineCoverage(stripe(32), guide, WIDTH, HEIGHT, options({ radius: 12 }));

        expect(softColumns(refined).length).toBeLessThanOrEqual(2);
    });

    it('coverage outside the radius does not change', () => {
        const guide = grayGuide((x) => (x < 50 ? 0.1 : 0.9));
        const refined = row(
            refineCoverage(stripe(32), guide, WIDTH, HEIGHT, options({ radius: 4 }))
        );

        expect(refined.slice(0, 26).every((value) => value === 1)).toBe(true);
        expect(refined.slice(38).every((value) => value === 0)).toBe(true);
    });

    it('smart radius narrows the band at a sharp step', () => {
        const guide = grayGuide((x) => (x < 36 ? 0.1 : 0.9));
        const plain = refineCoverage(stripe(32), guide, WIDTH, HEIGHT, options({ radius: 12 }));
        const smart = refineCoverage(
            stripe(32),
            guide,
            WIDTH,
            HEIGHT,
            options({ radius: 12, smartRadius: true })
        );

        expect(softColumns(smart).length).toBeLessThan(softColumns(plain).length);
    });
});

describe('coverage operations', () => {
    it('smoothing cuts off a one-pixel protrusion, keeping the edge sharp', () => {
        const alpha = stripe(32);
        for (let x = 32; x < 36; x++) alpha[(HEIGHT / 2) * WIDTH + x] = 1;

        const smoothed = refineCoverage(alpha, null, WIDTH, HEIGHT, options({ smooth: 50 }));

        expect(smoothed[(HEIGHT / 2) * WIDTH + 34]).toBeLessThan(0.5);
        expect(smoothed[(HEIGHT / 2) * WIDTH + 28]).toBeGreaterThan(0.98);
    });

    it('feather of 8 px is a Gaussian with σ = 4: at 3.5 px from the edge the coverage is 0.19', () => {
        const feathered = row(
            refineCoverage(stripe(32), null, WIDTH, HEIGHT, options({ feather: 8 }))
        );

        expect(feathered[35]).toBeCloseTo(0.19, 1);
        expect(feathered[28]).toBeCloseTo(0.81, 1);
        expect(feathered[31] + feathered[32]).toBeCloseTo(1, 1);
    });

    it('contrast compresses the feathered transition around half coverage', () => {
        const soft = row(refineCoverage(stripe(32), null, WIDTH, HEIGHT, options({ feather: 8 })));
        const hard = row(
            refineCoverage(stripe(32), null, WIDTH, HEIGHT, options({ feather: 8, contrast: 60 }))
        );

        expect(hard[29]).toBeGreaterThan(soft[29]);
        expect(hard[34]).toBeLessThan(soft[34]);
    });

    it('edge shift scales the coverage odds and leaves 0 and 1 alone', () => {
        expect(shiftCoverage(0.5, 49)).toBeCloseTo(0.98, 5);
        expect(shiftCoverage(0.5, 1 / 49)).toBeCloseTo(0.02, 5);
        expect(shiftCoverage(1, 49)).toBe(1);
        expect(shiftCoverage(0, 49)).toBe(0);
    });

    it('edge shift does not move a hard edge', () => {
        const shifted = refineCoverage(
            stripe(32),
            null,
            WIDTH,
            HEIGHT,
            options({ shiftEdge: 100 })
        );

        expect(row(shifted)).toEqual(row(stripe(32)));
    });
});

describe('operation order', () => {
    it('contrast runs after feathering', () => {
        const contrastOnly = refineCoverage(
            stripe(32),
            null,
            WIDTH,
            HEIGHT,
            options({ contrast: 60 })
        );
        const both = refineCoverage(
            stripe(32),
            null,
            WIDTH,
            HEIGHT,
            options({ feather: 8, contrast: 60 })
        );
        const featherOnly = refineCoverage(
            stripe(32),
            null,
            WIDTH,
            HEIGHT,
            options({ feather: 8 })
        );

        expect(softColumns(contrastOnly)).toEqual([]);
        expect(softColumns(both).length).toBeLessThan(softColumns(featherOnly).length);
    });

    it('edge shift runs after feathering', () => {
        const feathered = row(
            refineCoverage(stripe(32), null, WIDTH, HEIGHT, options({ feather: 8 }))
        );
        const shifted = row(
            refineCoverage(stripe(32), null, WIDTH, HEIGHT, options({ feather: 8, shiftEdge: 50 }))
        );

        expect(shifted[32]).toBeCloseTo(shiftCoverage(feathered[32], 7), 5);
    });

    it('smoothing runs before feathering', () => {
        const alpha = stripe(32);
        for (let x = 32; x < 36; x++) alpha[(HEIGHT / 2) * WIDTH + x] = 1;
        const both = row(
            refineCoverage(alpha, null, WIDTH, HEIGHT, options({ smooth: 50, feather: 8 }))
        );
        const featherOnly = row(
            refineCoverage(stripe(32), null, WIDTH, HEIGHT, options({ feather: 8 }))
        );

        expect(both[34]).toBeCloseTo(featherOnly[34], 1);
    });
});

function circleMask(width: number, height: number, radius: number): SelectionMask {
    const mask = createMask(width, height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const dx = x + 0.5 - width / 2;
            const dy = y + 0.5 - height / 2;
            if (dx * dx + dy * dy <= radius * radius) mask.data[y * width + x] = 255;
        }
    }
    return mask;
}

function noiseImage(width: number, height: number): RgbaImage {
    const data = new Uint8ClampedArray(width * height * 4);
    let seed = 7;
    for (let i = 0; i < data.length; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        data[i] = i % 4 === 3 ? 255 : seed & 255;
    }
    return { width, height, data };
}

describe('tiles', () => {
    it('processing by tiles gives the same result as processing the whole frame', () => {
        const width = 300;
        const height = 260;
        const mask = circleMask(width, height, 90);
        const guide = noiseImage(width, height);
        const settings = options({
            radius: 6,
            smooth: 20,
            feather: 6,
            contrast: 10,
            shiftEdge: 20
        });

        const whole = refineCoverage(
            Float32Array.from(mask.data, (value) => value / 255),
            {
                red: Float32Array.from(
                    { length: width * height },
                    (_, i) => guide.data[i * 4] / 255
                ),
                green: Float32Array.from(
                    { length: width * height },
                    (_, i) => guide.data[i * 4 + 1] / 255
                ),
                blue: Float32Array.from(
                    { length: width * height },
                    (_, i) => guide.data[i * 4 + 2] / 255
                )
            },
            width,
            height,
            settings
        );
        const tiled = refineEdge(mask, guide, settings);

        const worst = Array.from(tiled.data).reduce(
            (max, value, i) => Math.max(max, Math.abs(value - Math.round(whole[i] * 255))),
            0
        );
        expect(worst).toBeLessThanOrEqual(1);
    });

    it('computes only the tiles the edge reaches', () => {
        const side = REFINE_TILE * 4;
        const mask = createMask(side, side);
        for (let y = 10; y < 40; y++) mask.data.fill(255, y * side + 10, y * side + 40);

        const layout = refineLayout(side, side, coverageBlocks(mask), options({ feather: 4 }));

        expect(layout.map((tile) => tile.index)).toEqual([0]);
    });
});

describe('color decontamination', () => {
    const SIDE = 64;

    /** Red disc on a blue background; colors are mixed on the soft edge. */
    function scene(): { pixels: RgbaImage; coverage: SelectionMask } {
        const coverage = createMask(SIDE, SIDE);
        const data = new Uint8ClampedArray(SIDE * SIDE * 4);
        for (let y = 0; y < SIDE; y++) {
            for (let x = 0; x < SIDE; x++) {
                const distance = Math.hypot(x + 0.5 - SIDE / 2, y + 0.5 - SIDE / 2);
                const alpha = Math.min(1, Math.max(0, (20 - distance) / 4 + 0.5));
                const i = y * SIDE + x;
                coverage.data[i] = Math.round(alpha * 255);
                data[i * 4] = Math.round(220 * alpha);
                data[i * 4 + 2] = Math.round(220 * (1 - alpha));
                data[i * 4 + 3] = 255;
            }
        }
        return { pixels: { width: SIDE, height: SIDE, data }, coverage };
    }

    const at = (image: RgbaImage, x: number, y: number) =>
        Array.from(image.data.subarray((y * SIDE + x) * 4, (y * SIDE + x) * 4 + 4));

    it('the fringe takes the object color', () => {
        const { pixels, coverage } = scene();
        const fringe = { x: SIDE / 2 + 20, y: SIDE / 2 };
        const before = at(pixels, fringe.x, fringe.y);

        decontaminateColors(pixels, coverage, 4, 100);
        const after = at(pixels, fringe.x, fringe.y);

        expect(before[2]).toBeGreaterThan(80);
        expect(after[0]).toBeGreaterThan(200);
        expect(after[2]).toBeLessThan(20);
    });

    it('fully selected and unselected pixels do not change', () => {
        const { pixels, coverage } = scene();
        const original = new Uint8ClampedArray(pixels.data);

        decontaminateColors(pixels, coverage, 4, 100);

        expect(at(pixels, SIDE / 2, SIDE / 2)).toEqual(
            Array.from(
                original.subarray(
                    (SIDE / 2) * SIDE * 4 + (SIDE / 2) * 4,
                    (SIDE / 2) * SIDE * 4 + (SIDE / 2) * 4 + 4
                )
            )
        );
        expect(at(pixels, 0, 0)).toEqual(Array.from(original.subarray(0, 4)));
    });

    it('the amount weakens the decontamination', () => {
        const full = scene();
        const half = scene();
        const fringe = (SIDE / 2) * SIDE + SIDE / 2 + 20;

        decontaminateColors(full.pixels, full.coverage, 4, 100);
        decontaminateColors(half.pixels, half.coverage, 4, 50);

        expect(half.pixels.data[fringe * 4 + 2]).toBeGreaterThan(full.pixels.data[fringe * 4 + 2]);
    });
});

describe('dialog session', () => {
    it('returns to the original mask the tiles that the new computation does not touch', async () => {
        const width = REFINE_TILE * 3;
        const height = REFINE_TILE * 3;
        const mask = circleMask(width, height, REFINE_TILE);
        const session = createRefineEdgeSession(
            mask,
            () => null,
            () => {}
        );

        await session.preview(options({ feather: 60 }));
        const refined = await session.refined(options({ feather: 0 }));

        expect(refined && Array.from(refined.data)).toEqual(Array.from(mask.data));
    });

    it('reports every recomputed tile', async () => {
        const width = REFINE_TILE * 2;
        const mask = circleMask(width, width, REFINE_TILE / 2);
        const rects: number[] = [];
        const session = createRefineEdgeSession(
            mask,
            () => null,
            (_, rect) => rects.push(rect.width)
        );

        await session.preview(options({ feather: 4 }));

        expect(rects.length).toBe(
            refineLayout(width, width, coverageBlocks(mask), options({ feather: 4 })).length
        );
    });

    it('reads the image colors once, on the first preview with a radius', async () => {
        const width = REFINE_TILE * 2;
        const mask = circleMask(width, width, REFINE_TILE / 2);
        const image: RgbaImage = {
            width,
            height: width,
            data: new Uint8ClampedArray(width * width * 4)
        };
        let reads = 0;
        const session = createRefineEdgeSession(
            mask,
            () => {
                reads++;
                return image;
            },
            () => {}
        );

        await session.preview(options({ feather: 4 }));
        expect(reads).toBe(0);

        await session.preview(options({ radius: 4 }));
        await session.preview(options({ radius: 8 }));
        expect(reads).toBe(1);
    });

    it('a failed computation does not block the same settings from running again', async () => {
        const width = REFINE_TILE * 2;
        const mask = circleMask(width, width, REFINE_TILE / 2);
        let failures = 1;
        const pool: TilePool = {
            run: async () => {
                if (failures-- > 0) throw new Error('worker failed');
                return true;
            },
            dispose: () => {}
        };
        const session = createRefineEdgeSession(
            mask,
            () => null,
            () => {},
            pool
        );

        await expect(session.preview(options({ feather: 4 }))).rejects.toThrow('worker failed');
        await expect(session.preview(options({ feather: 4 }))).resolves.toBe(true);
    });
});

describe('worker pool', () => {
    /** Runs jobs on the main thread. The first job sent to a worker can be made to crash it. */
    class FakeWorker {
        static crashNext = false;
        static created = 0;
        onmessage: ((event: { data: RefineReply }) => void) | null = null;
        onerror: ((event: { message: string }) => void) | null = null;

        constructor() {
            FakeWorker.created += 1;
        }

        postMessage(request: RefineRequest): void {
            const crash = FakeWorker.crashNext;
            FakeWorker.crashNext = false;
            queueMicrotask(() => {
                if (crash) this.onerror?.({ message: 'crashed' });
                else
                    this.onmessage?.({ data: { id: request.id, data: runRefineJob(request.job) } });
            });
        }

        terminate(): void {}
    }

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('replaces a crashed worker and keeps taking jobs', async () => {
        vi.stubGlobal('Worker', FakeWorker);
        FakeWorker.created = 0;
        const width = REFINE_TILE * 2;
        const mask = circleMask(width, width, REFINE_TILE / 2);
        const session = createRefineEdgeSession(
            mask,
            () => null,
            () => {},
            createTilePool(1)
        );

        FakeWorker.crashNext = true;
        await expect(session.preview(options({ feather: 4 }))).rejects.toThrow('crashed');

        await expect(session.preview(options({ feather: 4 }))).resolves.toBe(true);
        expect(FakeWorker.created).toBe(2);
        session.dispose();
    });

    it('a tile that cannot be shown fails the computation, and the next one runs', async () => {
        vi.stubGlobal('Worker', FakeWorker);
        const width = REFINE_TILE * 2;
        let failures = 1;
        const session = createRefineEdgeSession(
            circleMask(width, width, REFINE_TILE / 2),
            () => null,
            () => {
                if (failures-- > 0) throw new Error('no preview canvas');
            },
            createTilePool(1)
        );

        await expect(session.preview(options({ feather: 4 }))).rejects.toThrow('no preview canvas');
        await expect(session.preview(options({ feather: 4 }))).resolves.toBe(true);
        session.dispose();
    });
});
