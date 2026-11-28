import { describe, it, expect } from 'vitest';
import { createMask } from './mask';
import { borderMask, contractMask, expandMask, smoothMask } from './modify';
import type { SelectionMask } from '#lib/types/designer.js';

const SIDE = 41;
const CENTRE = 20;

function circle(radius: number): SelectionMask {
    const mask = createMask(SIDE, SIDE);
    for (let y = 0; y < SIDE; y++) {
        for (let x = 0; x < SIDE; x++) {
            const dx = x - CENTRE;
            const dy = y - CENTRE;
            if (dx * dx + dy * dy <= radius * radius) mask.data[y * SIDE + x] = 255;
        }
    }
    return mask;
}

function rightReach(mask: SelectionMask): number {
    let reach = -1;
    for (let x = CENTRE; x < SIDE; x++) {
        if (mask.data[CENTRE * SIDE + x] < 128) break;
        reach = x - CENTRE;
    }
    return reach;
}

function selectedCount(mask: SelectionMask): number {
    return mask.data.reduce((total, value) => total + (value >= 128 ? 1 : 0), 0);
}

describe('expand and contract', () => {
    it('expanding moves the edge out by exactly the radius', () => {
        expect(rightReach(expandMask(circle(8), 4))).toBe(12);
    });

    it('contracting pulls the edge in by exactly the radius', () => {
        expect(rightReach(contractMask(circle(8), 3))).toBe(5);
    });

    it('expanding is circular, not square', () => {
        const expanded = expandMask(circle(6), 5);
        // The corner of an 11×11 square would be inside; a circle of radius 11 excludes it.
        const diagonal = Math.round(11 / Math.SQRT2) + 1;
        expect(expanded.data[(CENTRE + diagonal) * SIDE + CENTRE + diagonal]).toBe(0);
        expect(expanded.data[CENTRE * SIDE + CENTRE + 11]).toBe(255);
    });

    it('a zero radius changes nothing', () => {
        const source = circle(7);
        expect(Array.from(expandMask(source, 0).data)).toEqual(Array.from(source.data));
        expect(Array.from(contractMask(source, 0).data)).toEqual(Array.from(source.data));
    });

    it('contracting by more than the shape itself clears the whole selection', () => {
        expect(selectedCount(contractMask(circle(4), 9))).toBe(0);
    });
});

describe('border', () => {
    it('keeps a band along the edge and frees the middle', () => {
        const border = borderMask(circle(10), 4);
        expect(border.data[CENTRE * SIDE + CENTRE]).toBe(0);
        expect(border.data[CENTRE * SIDE + CENTRE + 10]).toBe(255);
    });

    it('the band runs on both sides of the edge', () => {
        const border = borderMask(circle(10), 6);
        expect(border.data[CENTRE * SIDE + CENTRE + 8]).toBe(255);
        expect(border.data[CENTRE * SIDE + CENTRE + 12]).toBe(255);
    });

    it('a zero width clears the selection', () => {
        expect(selectedCount(borderMask(circle(10), 0))).toBe(0);
    });
});

describe('smoothing', () => {
    it('cuts off a protrusion narrower than the radius', () => {
        const mask = circle(8);
        // One-pixel spike sticking out of the circle to the right.
        for (let x = CENTRE + 9; x < CENTRE + 15; x++) mask.data[CENTRE * SIDE + x] = 255;

        const smoothed = smoothMask(mask, 3);

        expect(smoothed.data[CENTRE * SIDE + CENTRE + 13]).toBe(0);
        expect(smoothed.data[CENTRE * SIDE + CENTRE]).toBe(255);
    });

    it('keeps the edge sharp, not feathered', () => {
        const smoothed = smoothMask(circle(9), 2);
        const grays = Array.from(smoothed.data).filter((value) => value !== 0 && value !== 255);
        expect(grays).toEqual([]);
    });
});
