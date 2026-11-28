import { describe, it, expect } from 'vitest';
import { normalizeMaskProperties, refineCoverage } from './maskProperties';

function whole(width: number, height: number) {
    return { x: 0, y: 0, width, height };
}

/** Left half hidden, right half visible. */
function halfMask(width: number, height: number): Uint8Array {
    const coverage = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = width / 2; x < width; x++) coverage[y * width + x] = 255;
    }
    return coverage;
}

describe('mask density', () => {
    it('lifts hidden areas by the inverse of the density and leaves revealed areas untouched', () => {
        const coverage = Uint8Array.from([0, 128, 255]);

        expect(Array.from(refineCoverage(coverage, 3, 1, whole(3, 1), 0, 40))).toEqual([
            153, 204, 255
        ]);
        expect(Array.from(refineCoverage(coverage, 3, 1, whole(3, 1), 0, 0))).toEqual([
            255, 255, 255
        ]);
        expect(Array.from(refineCoverage(coverage, 3, 1, whole(3, 1), 0, 100))).toEqual([
            0, 128, 255
        ]);
    });
});

describe('mask feather', () => {
    it('blurs the edge and keeps the transition symmetric', () => {
        const refined = refineCoverage(halfMask(16, 1), 16, 1, whole(16, 1), 2, 100);

        expect(refined[0]).toBe(0);
        expect(refined[15]).toBe(255);
        expect(refined[7]).toBeGreaterThan(0);
        expect(refined[8]).toBeLessThan(255);
        expect(refined[7] + refined[8]).toBe(255);
    });

    it('the document edge does not feather into transparency', () => {
        const open = new Uint8Array(8 * 8).fill(255);

        expect(Array.from(refineCoverage(open, 8, 8, whole(8, 8), 3, 100))).toEqual(
            Array.from(open)
        );
    });

    it('a rectangle inside the region matches the same area of the whole mask bit for bit', () => {
        const width = 40;
        const height = 30;
        const coverage = new Uint8Array(width * height);
        let state = 7;
        for (let i = 0; i < coverage.length; i++) {
            state = (state * 1103515245 + 12345) % 2147483648;
            coverage[i] = state % 256;
        }
        const radius = 3;
        const inner = { x: 15, y: 11, width: 9, height: 6 };
        const full = refineCoverage(coverage, width, height, whole(width, height), radius, 70);

        const left = inner.x - 2 * radius;
        const top = inner.y - 2 * radius;
        const regionWidth = inner.width + 4 * radius;
        const regionHeight = inner.height + 4 * radius;
        const region = new Uint8Array(regionWidth * regionHeight);
        for (let y = 0; y < regionHeight; y++) {
            for (let x = 0; x < regionWidth; x++) {
                region[y * regionWidth + x] = coverage[(top + y) * width + left + x];
            }
        }
        const part = refineCoverage(
            region,
            regionWidth,
            regionHeight,
            { x: 2 * radius, y: 2 * radius, width: inner.width, height: inner.height },
            radius,
            70
        );

        const expected: number[] = [];
        for (let y = 0; y < inner.height; y++) {
            for (let x = 0; x < inner.width; x++) {
                expected.push(full[(inner.y + y) * width + inner.x + x]);
            }
        }
        expect(Array.from(part)).toEqual(expected);
    });
});

describe('mask properties from a project', () => {
    it('a non-number becomes the default and an out-of-range value becomes the limit', () => {
        expect(normalizeMaskProperties(undefined, 'wide')).toEqual({
            maskDensity: 100,
            maskFeather: 0
        });
        expect(normalizeMaskProperties(140, -3)).toEqual({ maskDensity: 100, maskFeather: 0 });
        expect(normalizeMaskProperties(33.4, 2.25)).toEqual({ maskDensity: 33, maskFeather: 2.3 });
    });
});
