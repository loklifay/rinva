import { describe, it, expect } from 'vitest';
import type { BrushPoint } from '#lib/types/designer.js';
import { DabWalker, type Dab } from './dabWalker';

function point(x: number, y: number, pressure = 1): BrushPoint {
    return { x, y, pressure };
}

function walk(points: BrushPoint[], spacing: number): Dab[] {
    const dabs: Dab[] = [];
    const walker = new DabWalker();
    const emit = (dab: Dab) => dabs.push(dab);
    const [first, ...rest] = points;
    walker.begin(first, () => spacing, emit);
    for (const next of rest) walker.walk(next, () => spacing, emit);
    return dabs;
}

function xs(dabs: Dab[]): number[] {
    return dabs.map((dab) => Math.round(dab.x * 1000) / 1000);
}

describe('dab layout', () => {
    /// A pen sending a point per pixel and a mouse sending one per segment lay the same chain.
    it('frequent pointer events produce the same dabs as a single one', () => {
        const coarse = walk([point(0, 0), point(100, 0)], 25);
        const fine = walk(
            Array.from({ length: 101 }, (_, i) => point(i, 0)),
            25
        );

        expect(xs(coarse)).toEqual([0, 25, 50, 75, 100]);
        expect(xs(fine)).toEqual(xs(coarse));
    });

    /// A repeated dab at an event seam shows as a dark spot on a translucent stroke.
    it('the joint between segments is not stamped twice', () => {
        const dabs = walk([point(0, 0), point(10, 0), point(20, 0)], 10);

        expect(xs(dabs)).toEqual([0, 10, 20]);
    });

    it('a click without a drag yields one dab', () => {
        expect(walk([point(5, 5), point(5, 5)], 4)).toHaveLength(1);
    });

    it('pressure is interpolated along the segment', () => {
        const dabs = walk([point(0, 0, 0), point(100, 0, 1)], 50);

        expect(dabs.map((dab) => dab.pressure)).toEqual([0, 0.5, 1]);
    });

    it('a zero spacing does not make the layout loop forever', () => {
        const dabs = walk([point(0, 0), point(10, 0)], 0);

        expect(dabs.length).toBeGreaterThan(1);
        expect(dabs.length).toBeLessThanOrEqual(21);
    });
});

describe('stroke sensors', () => {
    function timed(x: number, y: number, time: number, tilt = 1): BrushPoint {
        return { x, y, pressure: 1, tilt, time };
    }

    /// A 240 Hz pen and a 60 Hz mouse moving at the same speed reach the same smoothed speed in the
    /// same time.
    it('speed is smoothed by timestamps, not by the number of events', () => {
        const frame = 1000 / 60;
        const mouse = walk(
            Array.from({ length: 7 }, (_, i) => timed(i * 30, 0, i * frame)),
            5
        );
        const pen = walk(
            Array.from({ length: 25 }, (_, i) => timed(i * 7.5, 0, (i * frame) / 4)),
            5
        );

        expect(mouse.at(-1)?.speed).toBeCloseTo(pen.at(-1)?.speed ?? 0, 9);
        expect(mouse.at(-1)?.speed).toBeLessThan(30 / frame);
        expect(mouse.at(-1)?.speed).toBeGreaterThan(0.9 * (30 / frame));
    });

    it('speed is not measured without timestamps', () => {
        const dabs = walk([point(0, 0), point(100, 0)], 25);

        expect(dabs.map((dab) => dab.speed)).toEqual([0, 0, 0, 0, 0]);
    });

    it('direction is a fraction of a turn from the X axis, clockwise', () => {
        const right = walk([point(0, 0), point(100, 0)], 50);
        const down = walk([point(0, 0), point(0, 100)], 50);
        const left = walk([point(100, 0), point(0, 0)], 50);

        expect(right.at(-1)?.direction).toBe(0);
        expect(down.at(-1)?.direction).toBe(0.25);
        expect(left.at(-1)?.direction).toBe(0.5);
    });

    it('tilt is interpolated along the segment, without it the pen counts as vertical', () => {
        const dabs = walk([timed(0, 0, 0, 0.2), timed(100, 0, 10, 0.6)], 50);

        expect(dabs.map((dab) => Math.round(dab.tilt * 100) / 100)).toEqual([0.2, 0.4, 0.6]);
        expect(walk([point(0, 0)], 1)[0].tilt).toBe(1);
    });

    it('every dab of a stroke has its own index', () => {
        const dabs = walk([point(0, 0), point(10, 0), point(20, 0)], 5);

        expect(dabs.map((dab) => dab.index)).toEqual([0, 1, 2, 3, 4]);
    });
});
