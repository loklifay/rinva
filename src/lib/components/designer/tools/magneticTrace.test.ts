import { describe, it, expect } from 'vitest';
import type { Point } from '#lib/types/designer.js';
import { EdgeField, fasteningSpacing, type PixelSource } from './magneticTrace';

// The border must land on the edge the pointer approaches, and only on it: the pointer path runs
// a few pixels from the edge while a stronger edge may lie just beyond the detection width.

const SETTINGS = { width: 10, contrast: 0.1 };

/** Gray document from a 0-1 luminance function; edges are antialiased with 4×4 supersampling. */
function source(
    width: number,
    height: number,
    inside: (x: number, y: number) => number
): PixelSource {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let sum = 0;
            for (let sy = 0; sy < 4; sy++) {
                for (let sx = 0; sx < 4; sx++)
                    sum += inside(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4);
            }
            const value = Math.round((sum / 16) * 255);
            data.set([value, value, value, 255], (y * width + x) * 4);
        }
    }
    return {
        width,
        height,
        read(left, top, w, h) {
            const out = new Uint8ClampedArray(w * h * 4);
            for (let row = 0; row < h; row++) {
                const from = ((top + row) * width + left) * 4;
                out.set(data.subarray(from, from + w * 4), row * w * 4);
            }
            return { data: out };
        }
    };
}

/** Pointer path: straight lines between `corners` in one-pixel steps like a hand on a mouse. */
function walk(corners: Point[]): Point[] {
    const out: Point[] = [corners[0]];
    for (let i = 1; i < corners.length; i++) {
        const a = corners[i - 1];
        const b = corners[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y)));
        for (let k = 1; k <= steps; k++) {
            out.push({ x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps });
        }
    }
    return out;
}

function traceAlong(field: EdgeField, guide: Point[]): Point[] {
    const from = field.snap(guide[0], SETTINGS);
    const to = field.snap(guide[guide.length - 1], SETTINGS);
    return field.trace(from, to, guide, SETTINGS);
}

/** Polyline points every half pixel, so the whole border is checked, not just vertices. */
function dense(points: Point[]): Point[] {
    return walk(points).flatMap((p, i, all) => {
        if (i === 0) return [p];
        const prev = all[i - 1];
        return [{ x: (prev.x + p.x) / 2, y: (prev.y + p.y) / 2 }, p];
    });
}

describe('magnetic lasso boundary', () => {
    it('snaps to the step instead of the pointer path three pixels away from it', () => {
        const field = new EdgeField(source(100, 100, (x) => (x < 50 ? 0 : 1)));

        const border = traceAlong(
            field,
            walk([
                { x: 47, y: 10 },
                { x: 47, y: 90 }
            ])
        );

        for (const point of dense(border)) expect(Math.abs(point.x - 50)).toBeLessThan(0.1);
        expect(Math.abs(border[0].y - 10)).toBeLessThanOrEqual(1);
        expect(Math.abs(border[border.length - 1].y - 90)).toBeLessThanOrEqual(1);
    });

    it('follows a sloped boundary within half a pixel', () => {
        const line = (x: number) => 0.4 * x + 30;
        const field = new EdgeField(source(160, 120, (x, y) => (y < line(x) ? 0 : 1)));

        const border = traceAlong(
            field,
            walk([
                { x: 10, y: line(10) + 4 },
                { x: 150, y: line(150) + 4 }
            ])
        );

        const normal = Math.hypot(0.4, 1);
        for (const point of dense(border).slice(4, -4)) {
            expect(Math.abs(point.y - line(point.x)) / normal).toBeLessThan(0.5);
        }
    });

    it('goes around a circle along its edge instead of the pointer path outside it', () => {
        const centre = { x: 100, y: 100 };
        const radius = 40;
        const field = new EdgeField(
            source(200, 200, (x, y) => (Math.hypot(x - centre.x, y - centre.y) < radius ? 0 : 1))
        );
        const around = (angle: number) => ({
            x: centre.x + (radius + 5) * Math.cos(angle),
            y: centre.y + (radius + 5) * Math.sin(angle)
        });
        const guide = walk(Array.from({ length: 33 }, (_, i) => around((i / 32) * Math.PI)));

        const border = traceAlong(field, guide);

        for (const point of dense(border).slice(4, -4)) {
            const distance = Math.hypot(point.x - centre.x, point.y - centre.y);
            expect(Math.abs(distance - radius)).toBeLessThan(0.5);
        }
    });

    it('does not jump to a strong edge beyond the detection width', () => {
        const field = new EdgeField(source(120, 100, (x) => (x < 50 ? 0.3 : x < 75 ? 0.6 : 1)));

        const border = traceAlong(
            field,
            walk([
                { x: 52, y: 10 },
                { x: 52, y: 90 }
            ])
        );

        for (const point of dense(border)) expect(Math.abs(point.x - 50)).toBeLessThan(0.1);
    });

    it('stays on the pointer path when there is no edge in the corridor', () => {
        const field = new EdgeField(source(100, 100, (x) => (x < 40 ? 0 : 1)));

        const border = traceAlong(
            field,
            walk([
                { x: 20, y: 10 },
                { x: 20, y: 90 }
            ])
        );

        for (const point of dense(border)) expect(Math.abs(point.x - 20)).toBeLessThan(2);
    });

    it('an edge weaker than the contrast threshold does not count as an edge', () => {
        const field = new EdgeField(source(100, 100, (x) => (x < 50 ? 0.5 : 0.55)));

        expect(field.snap({ x: 47, y: 50 }, SETTINGS)).toEqual({ x: 47, y: 50 });
        expect(field.snap({ x: 47, y: 50 }, { width: 10, contrast: 0.03 }).x).toBeCloseTo(50, 1);
    });

    it('a long path is cut into pieces and still follows the edge', () => {
        const field = new EdgeField(source(40, 700, (x) => (x < 20 ? 0 : 1)));

        const border = traceAlong(
            field,
            walk([
                { x: 17, y: 5 },
                { x: 17, y: 695 }
            ])
        );

        for (const point of dense(border)) expect(Math.abs(point.x - 20)).toBeLessThan(0.1);
    });
});

describe('anchor point frequency', () => {
    it('at 100 places a point every 24 screen pixels, lower values place them further apart, at zero never', () => {
        expect(fasteningSpacing(100)).toBe(24);
        expect(fasteningSpacing(50)).toBe(48);
        expect(fasteningSpacing(0)).toBe(Infinity);
    });
});
