import { describe, it, expect } from 'vitest';
import { gradientPosition, renderGradient, type GradientSpec } from './gradientFill';

const BLACK = { r: 0, g: 0, b: 0, a: 1 };
const WHITE = { r: 255, g: 255, b: 255, a: 1 };

function spec(kind: GradientSpec['kind'], overrides: Partial<GradientSpec> = {}): GradientSpec {
    return {
        kind,
        start: { x: 0, y: 0 },
        end: { x: 100, y: 0 },
        from: BLACK,
        to: WHITE,
        ...overrides
    };
}

function image(width: number, height: number): ImageData {
    return {
        data: new Uint8ClampedArray(width * height * 4),
        width,
        height,
        colorSpace: 'srgb'
    } as ImageData;
}

describe('position on the gradient', () => {
    it('linear runs from start to end and holds the edges', () => {
        const linear = spec('linear');

        expect(gradientPosition(linear, -10, 0)).toBe(0);
        expect(gradientPosition(linear, 50, 30)).toBe(0.5);
        expect(gradientPosition(linear, 200, 0)).toBe(1);
    });

    it('radial is measured from the press point', () => {
        const radial = spec('radial');

        expect(gradientPosition(radial, 0, 0)).toBe(0);
        expect(gradientPosition(radial, 0, 50)).toBe(0.5);
        expect(gradientPosition(radial, 0, -100)).toBe(1);
    });

    it('reflected repeats the transition on both sides of the start', () => {
        const reflected = spec('reflected');

        expect(gradientPosition(reflected, -50, 0)).toBe(0.5);
        expect(gradientPosition(reflected, 50, 0)).toBe(0.5);
    });

    it('angle sweeps a circle from the drag direction', () => {
        const angle = spec('angle');

        expect(gradientPosition(angle, 10, 0)).toBe(0);
        expect(gradientPosition(angle, 0, 10)).toBeCloseTo(0.25, 10);
        expect(gradientPosition(angle, -10, 0)).toBeCloseTo(0.5, 10);
    });
});

describe('final gradient', () => {
    // A 1000-pixel transition over 256 levels makes bands about four pixels wide.
    it('dithering does not shift the average color', () => {
        const width = 1000;
        const height = 64;
        const out = image(width, height);
        renderGradient(
            out,
            { x: 0, y: 0, width, height },
            spec('linear', { end: { x: width, y: 0 } })
        );

        for (const column of [100, 333, 777]) {
            let sum = 0;
            for (let row = 0; row < height; row++) sum += out.data[(row * width + column) * 4];
            const expected = ((column + 0.5) / width) * 255;
            expect(sum / height).toBeCloseTo(expected, 0);
        }
    });

    it('neighbouring rows of one column differ - there is no banding', () => {
        const width = 1000;
        const height = 16;
        const out = image(width, height);
        renderGradient(
            out,
            { x: 0, y: 0, width, height },
            spec('linear', { end: { x: width, y: 0 } })
        );

        const column = Array.from(
            { length: height },
            (_, row) => out.data[(row * width + 500) * 4]
        );
        expect(new Set(column).size).toBeGreaterThan(1);
    });

    it('a transition to transparent preserves the color', () => {
        const red = { r: 255, g: 0, b: 0, a: 1 };
        const out = image(100, 1);
        renderGradient(
            out,
            { x: 0, y: 0, width: 100, height: 1 },
            spec('linear', {
                from: red,
                to: { ...red, a: 0 }
            })
        );

        const middle = 50 * 4;
        expect(out.data[middle]).toBeGreaterThanOrEqual(253);
        expect(out.data[middle + 3]).toBeCloseTo(127, -1);
    });

    it('pixels are placed by the area position in the document', () => {
        const out = image(10, 1);
        renderGradient(out, { x: 90, y: 0, width: 10, height: 1 }, spec('linear'));

        expect(out.data[0]).toBeGreaterThan(225);
    });
});
