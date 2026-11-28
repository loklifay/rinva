import { describe, it, expect } from 'vitest';
import { adjustBrush, drawBrushCursor, hardnessRingRadius, type BrushCursor } from './brushCursor';

interface Call {
    name: string;
    args: unknown[];
}

/** Context that draws nothing and records calls in order. */
function recorder(): { ctx: CanvasRenderingContext2D; calls: Call[] } {
    const calls: Call[] = [];
    const ctx = new Proxy({} as Record<string | symbol, unknown>, {
        get(target, property) {
            if (property in target) return target[property];
            if (property === 'measureText') return () => ({ width: 40 });
            return (...args: unknown[]) => {
                calls.push({ name: String(property), args });
            };
        },
        set(target, property, value) {
            target[property] = value;
            return true;
        }
    });
    return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

const VIEW = { zoom: 2, panX: 0, panY: 0, rotation: 0, mirrored: false };

function cursor(overrides: Partial<BrushCursor> = {}): BrushCursor {
    return {
        x: 100,
        y: 80,
        radius: 40,
        angle: 0,
        roundness: 100,
        hardness: 100,
        source: null,
        sample: null,
        label: null,
        ...overrides
    };
}

/** Matrix the source imprint was drawn under; `-0` from a zero sine counts as zero. */
function sampleMatrix(calls: Call[]): number[] | undefined {
    const transform = calls.find((call) => call.name === 'transform');
    return transform?.args.map((value) => (value as number) + 0);
}

/** Radii of all stroked ellipses; the outer ring and the dash each take two strokes. */
function ellipseRadii(calls: Call[]): number[] {
    return calls.filter((call) => call.name === 'ellipse').map((call) => call.args[2] as number);
}

describe('hardnessRingRadius', () => {
    it('a hard brush has no dashed ring', () => {
        expect(hardnessRingRadius(40, 100)).toBeNull();
    });

    it('sits at the fraction of the radius equal to the hardness', () => {
        expect(hardnessRingRadius(40, 50)).toBe(20);
    });

    it('is not drawn on a small ring: the lines would merge', () => {
        expect(hardnessRingRadius(8, 50)).toBeNull();
    });

    it('is not drawn right next to the center or the outer ring', () => {
        expect(hardnessRingRadius(40, 2)).toBeNull();
        expect(hardnessRingRadius(40, 98)).toBeNull();
    });
});

describe('adjustBrush', () => {
    const start = { size: 40, hardness: 50 };

    /// At zoom 2, a 10 screen pixel drag is 5 document pixels of radius, i.e. 10 of diameter.
    it('horizontally changes the size so that the edge follows the cursor', () => {
        expect(adjustBrush(start, 10, 0, 2)).toEqual({ size: 50, hardness: 50 });
        expect(adjustBrush(start, -10, 0, 0.5)).toEqual({ size: 1, hardness: 50 });
    });

    it('dragging up makes the brush harder, down makes it softer', () => {
        expect(adjustBrush(start, 0, -20, 1).hardness).toBe(60);
        expect(adjustBrush(start, 0, 20, 1).hardness).toBe(40);
    });

    it('does not go beyond the option bar field limits', () => {
        expect(adjustBrush(start, 10_000, -10_000, 1)).toEqual({ size: 500, hardness: 100 });
        expect(adjustBrush(start, -10_000, 10_000, 1)).toEqual({ size: 1, hardness: 0 });
    });
});

describe('drawBrushCursor', () => {
    it('a soft brush gets an inner dashed ring at its hardness', () => {
        const { ctx, calls } = recorder();

        drawBrushCursor(ctx, cursor({ hardness: 25 }), 1);

        expect(ellipseRadii(calls)).toEqual([40, 40, 10, 10]);
        expect(calls).toContainEqual({ name: 'setLineDash', args: [[3, 3]] });
    });

    it('a hard brush draws a single ring', () => {
        const { ctx, calls } = recorder();

        drawBrushCursor(ctx, cursor(), 1);

        expect(ellipseRadii(calls)).toEqual([40, 40]);
    });

    /// At zoom 2, a 40 screen pixel ring covers 20 document pixels.
    it('the source stamp takes pixels around the source and is clipped by the ring', () => {
        const { ctx, calls } = recorder();
        const image = {} as CanvasImageSource;

        drawBrushCursor(ctx, cursor({ sample: { image, x: 300, y: 200, view: VIEW } }), 1);

        const clip = calls.findIndex((call) => call.name === 'clip');
        const draw = calls.findIndex((call) => call.name === 'drawImage');
        expect(clip).toBeGreaterThan(-1);
        expect(draw).toBeGreaterThan(clip);
        expect(calls[draw].args).toEqual([image, 280, 180, 40, 40, -20, -20, 40, 40]);
        expect(calls.find((call) => call.name === 'translate')?.args).toEqual([100, 80]);
        expect(sampleMatrix(calls)).toEqual([2, 0, 0, 2, 0, 0]);
    });

    it('the source stamp is mirrored along with the mirrored view', () => {
        const { ctx, calls } = recorder();
        const image = {} as CanvasImageSource;
        const view = { ...VIEW, mirrored: true };

        drawBrushCursor(ctx, cursor({ sample: { image, x: 300, y: 200, view } }), 1);

        expect(sampleMatrix(calls)).toEqual([-2, 0, 0, 2, 0, 0]);
    });

    it('the quick-adjust label is drawn under the ring', () => {
        const { ctx, calls } = recorder();

        drawBrushCursor(ctx, cursor({ label: 'Size 80 px' }), 1);

        const text = calls.find((call) => call.name === 'fillText');
        expect(text?.args[0]).toBe('Size 80 px');
        expect(text?.args[2] as number).toBeGreaterThan(80 + 40);
    });
});
