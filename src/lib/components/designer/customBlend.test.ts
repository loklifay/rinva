import { describe, it, expect } from 'vitest';
import { blendChannel, blendPixels, dissolvePixels, dissolveReplace } from './customBlend';

function pixel(r: number, g: number, b: number, a = 255): Uint8ClampedArray {
    return new Uint8ClampedArray([r, g, b, a]);
}

describe('per-pixel blend modes', () => {
    it('linear burn and linear dodge add the channels', () => {
        expect(blendChannel('linear-dodge', 0.5, 0.3)).toBeCloseTo(0.8, 10);
        expect(blendChannel('linear-dodge', 0.8, 0.5)).toBe(1);
        expect(blendChannel('linear-burn', 0.8, 0.5)).toBeCloseTo(0.3, 10);
        expect(blendChannel('linear-burn', 0.2, 0.3)).toBe(0);
    });

    it('subtract and divide hold the range edges', () => {
        expect(blendChannel('subtract', 0.3, 0.5)).toBe(0);
        expect(blendChannel('divide', 0.25, 0.5)).toBe(0.5);
        expect(blendChannel('divide', 0.5, 0)).toBe(1);
        expect(blendChannel('divide', 0, 0)).toBe(0);
    });

    it('vivid light and hard mix follow the Photoshop variant', () => {
        expect(blendChannel('vivid-light', 1, 0)).toBe(0);
        expect(blendChannel('vivid-light', 0, 1)).toBe(1);
        expect(blendChannel('vivid-light', 0.5, 0.5)).toBe(0.5);
        expect(blendChannel('hard-mix', 1, 0)).toBe(1);
        expect(blendChannel('hard-mix', 0.4, 0.4)).toBe(0);
    });

    it('pin light and linear light', () => {
        expect(blendChannel('pin-light', 0.8, 0.25)).toBe(0.5);
        expect(blendChannel('pin-light', 0.2, 0.75)).toBe(0.5);
        expect(blendChannel('linear-light', 0.5, 0.75)).toBe(1);
    });

    it('"Darker Color" takes the whole color of whichever is darker', () => {
        const below = pixel(200, 0, 0);
        blendPixels(below, pixel(0, 0, 200), 'darker-color', 1);

        expect(Array.from(below)).toEqual([0, 0, 200, 255]);
    });

    it('over emptiness the mode has no effect - the source is placed as it is', () => {
        const below = pixel(0, 0, 0, 0);
        blendPixels(below, pixel(100, 150, 200), 'subtract', 1);

        expect(Array.from(below)).toEqual([100, 150, 200, 255]);
    });

    it('opacity blends the mode result with the backdrop', () => {
        const below = pixel(100, 100, 100);
        blendPixels(below, pixel(100, 100, 100), 'linear-dodge', 0.5);

        expect(Array.from(below)).toEqual([150, 150, 150, 255]);
    });
});

describe('dissolve', () => {
    const SIDE = 64;
    const AREA = { x: 0, y: 0, width: SIDE, height: SIDE };
    const ORIGIN = { x: 0, y: 0, scale: 1 };

    function filled(r: number, g: number, b: number, a: number): Uint8ClampedArray {
        const data = new Uint8ClampedArray(SIDE * SIDE * 4);
        for (let i = 0; i < data.length; i += 4) data.set([r, g, b, a], i);
        return data;
    }

    function takenShare(below: Uint8ClampedArray): number {
        let taken = 0;
        for (let i = 0; i < below.length; i += 4) if (below[i] === 200) taken++;
        return taken / (SIDE * SIDE);
    }

    it.each<[number, number, number]>([
        [255, 1, 1],
        [128, 1, 0.5],
        [255, 0.25, 0.25],
        [0, 1, 0]
    ])('alpha %s and opacity %s pick a pixel share of about %s', (alpha, opacity, share) => {
        const below = filled(10, 20, 30, 255);
        dissolvePixels(below, filled(200, 100, 50, alpha), opacity, AREA, ORIGIN);

        expect(takenShare(below)).toBeCloseTo(share, 1);
    });

    it('a picked pixel takes the opaque source color, the rest stay unchanged', () => {
        const below = filled(10, 20, 30, 0);
        dissolvePixels(below, filled(200, 100, 50, 128), 1, AREA, ORIGIN);

        const seen = new Set<string>();
        for (let i = 0; i < below.length; i += 4) seen.add(below.subarray(i, i + 4).join(','));
        expect([...seen].sort()).toEqual(['10,20,30,0', '200,100,50,255']);
    });

    it('the noise is tied to the document, not to the buffer', () => {
        const whole = filled(10, 20, 30, 255);
        dissolvePixels(whole, filled(200, 100, 50, 128), 1, AREA, ORIGIN);
        const shifted = new Uint8ClampedArray(16 * 16 * 4).fill(0);
        for (let i = 3; i < shifted.length; i += 4) shifted[i] = 255;
        const source = new Uint8ClampedArray(16 * 16 * 4);
        for (let i = 0; i < source.length; i += 4) source.set([200, 100, 50, 128], i);

        dissolvePixels(
            shifted,
            source,
            1,
            { x: 2, y: 3, width: 16, height: 16 },
            { x: 20, y: 30, scale: 1 }
        );

        for (let row = 0; row < 16; row++) {
            for (let column = 0; column < 16; column++) {
                const document = ((33 + row) * SIDE + 22 + column) * 4;
                expect(shifted[(row * 16 + column) * 4] === 200).toBe(whole[document] === 200);
            }
        }
    });

    it('with alpha preserved a picked pixel changes only its color', () => {
        const below = filled(10, 20, 30, 90);
        dissolvePixels(below, filled(200, 100, 50, 255), 0.5, AREA, ORIGIN, true);

        const seen = new Set<string>();
        for (let i = 0; i < below.length; i += 4) seen.add(below.subarray(i, i + 4).join(','));
        expect([...seen].sort()).toEqual(['10,20,30,90', '200,100,50,90']);
    });
});

describe('dissolve by replacement', () => {
    const SIDE = 64;
    const AREA = { x: 0, y: 0, width: SIDE, height: SIDE };
    const ORIGIN = { x: 0, y: 0, scale: 1 };

    function filled(r: number, g: number, b: number, a: number): Uint8ClampedArray {
        const data = new Uint8ClampedArray(SIDE * SIDE * 4);
        for (let i = 0; i < data.length; i += 4) data.set([r, g, b, a], i);
        return data;
    }

    function shares(below: Uint8ClampedArray): Record<string, number> {
        const counts: Record<string, number> = {};
        for (let i = 0; i < below.length; i += 4) {
            const color = below.subarray(i, i + 4).join(',');
            counts[color] = (counts[color] ?? 0) + 4 / below.length;
        }
        return counts;
    }

    it('takes the result pixel together with its alpha', () => {
        const below = filled(10, 20, 30, 255);
        dissolveReplace(below, filled(200, 100, 50, 60), null, 0.3, AREA, ORIGIN);

        const counts = shares(below);
        expect(Object.keys(counts).sort()).toEqual(['10,20,30,255', '200,100,50,60']);
        expect(counts['200,100,50,60']).toBeCloseTo(0.3, 1);
    });

    it('the coverage weight is multiplied by opacity, a zero weight picks nothing', () => {
        const below = filled(10, 20, 30, 255);
        const weight = filled(255, 255, 255, 128);
        weight.fill(0, 0, weight.length / 2);
        dissolveReplace(below, filled(200, 100, 50, 255), weight, 0.5, AREA, ORIGIN);

        const top = shares(below.subarray(0, below.length / 2));
        expect(Object.keys(top)).toEqual(['10,20,30,255']);
        expect(shares(below.subarray(below.length / 2))['200,100,50,255']).toBeCloseTo(0.25, 1);
    });

    it('in parts picks the same pixels as in one pass', () => {
        const whole = filled(10, 20, 30, 255);
        dissolveReplace(whole, filled(200, 100, 50, 255), null, 0.5, AREA, ORIGIN);
        const half = { x: 0, y: SIDE / 2, width: SIDE, height: SIDE / 2 };
        const part = new Uint8ClampedArray(SIDE * (SIDE / 2) * 4);
        for (let i = 0; i < part.length; i += 4) part.set([10, 20, 30, 255], i);
        const source = new Uint8ClampedArray(part.length);
        for (let i = 0; i < source.length; i += 4) source.set([200, 100, 50, 255], i);

        dissolveReplace(part, source, null, 0.5, half, ORIGIN);

        expect(part).toEqual(whole.subarray(whole.length / 2));
    });
});
