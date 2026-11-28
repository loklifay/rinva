import { describe, it, expect } from 'vitest';
import { redness, removeRedEye, type EyeArea } from './redEye';

const RED_PUPIL: [number, number, number, number] = [200, 40, 50, 255];
const SKIN: [number, number, number, number] = [220, 170, 140, 255];

function filled(width: number, height: number, color: number[]): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) pixels.set(color, i * 4);
    return pixels;
}

function pixel(pixels: Uint8ClampedArray, width: number, x: number, y: number): number[] {
    const i = (y * width + x) * 4;
    return Array.from(pixels.slice(i, i + 4));
}

const CENTER: EyeArea = { cx: 10, cy: 10, rx: 6, ry: 6 };

describe('redness', () => {
    it('zero when R does not exceed the other channels', () => {
        expect(redness(100, 100, 50)).toBe(0);
        expect(redness(50, 50, 200)).toBe(0);
    });

    it('measures a ratio, not a difference: dark red is just as red', () => {
        expect(redness(200, 40, 50)).toBeCloseTo(redness(100, 20, 25), 6);
    });
});

describe('removeRedEye', () => {
    it('in the middle of the pupil R becomes the mean of G and B, while G and B are unchanged', () => {
        const pixels = filled(20, 20, RED_PUPIL);

        removeRedEye(pixels, 20, 20, CENTER, 50);

        expect(pixel(pixels, 20, 10, 10)).toEqual([45, 40, 50, 255]);
    });

    it('leaves red outside the region untouched', () => {
        const pixels = filled(20, 20, RED_PUPIL);

        removeRedEye(pixels, 20, 20, { cx: 5, cy: 5, rx: 3, ry: 3 }, 50);

        expect(pixel(pixels, 20, 15, 15)).toEqual(RED_PUPIL);
        expect(pixel(pixels, 20, 5, 9)).toEqual(RED_PUPIL);
    });

    it('does not recolor skin inside the region at the default threshold', () => {
        const pixels = filled(20, 20, SKIN);

        expect(removeRedEye(pixels, 20, 20, CENTER, 50)).toBe(0);
        expect(pixel(pixels, 20, 10, 10)).toEqual(SKIN);
    });

    it('is weaker at the region edge than in the middle', () => {
        const pixels = filled(20, 20, RED_PUPIL);

        removeRedEye(pixels, 20, 20, CENTER, 50);

        const [edgeRed] = pixel(pixels, 20, 15, 10);
        expect(edgeRed).toBeGreaterThan(45);
        expect(edgeRed).toBeLessThan(RED_PUPIL[0]);
    });

    it('a high threshold leaves moderately red as is', () => {
        const moderate = [180, 90, 80, 255];
        const pixels = filled(20, 20, moderate);

        expect(removeRedEye(pixels, 20, 20, CENTER, 90)).toBe(0);
        expect(pixel(pixels, 20, 10, 10)).toEqual(moderate);
    });

    it('skips transparent pixels', () => {
        const pixels = filled(20, 20, [200, 40, 50, 0]);

        expect(removeRedEye(pixels, 20, 20, CENTER, 50)).toBe(0);
    });

    it('a region at the buffer edge does not go beyond its bounds', () => {
        const pixels = filled(4, 4, RED_PUPIL);

        expect(() =>
            removeRedEye(pixels, 4, 4, { cx: 0, cy: 0, rx: 10, ry: 10 }, 50)
        ).not.toThrow();
        expect(pixels.length).toBe(4 * 4 * 4);
    });
});
