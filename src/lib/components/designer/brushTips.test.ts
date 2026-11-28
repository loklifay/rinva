import { describe, it, expect } from 'vitest';
import { tipFromImage, tipFromPixels, tipToImage } from './brushTips';
import type { PixelImage } from './filters';

function pixels(rows: number[][]): PixelImage {
    const height = rows.length;
    const width = rows[0].length / 4;
    return { data: new Uint8ClampedArray(rows.flat()), width, height };
}

describe('image brush tip', () => {
    it('black paints fully, white and transparent not at all, semi-transparent black halfway', () => {
        const image = pixels([
            [0, 0, 0, 255, 255, 255, 255, 255],
            [10, 200, 30, 0, 0, 0, 0, 128]
        ]);

        expect(
            Array.from(tipFromPixels(image, { x: 0, y: 0, width: 2, height: 2 })!.coverage)
        ).toEqual([255, 0, 0, 128]);
    });

    it('takes only the selection rectangle', () => {
        const image = pixels([[255, 255, 255, 255, 0, 0, 0, 255]]);
        const tip = tipFromPixels(image, { x: 1, y: 0, width: 5, height: 1 });

        expect(tip).toEqual({ width: 1, height: 1, coverage: new Uint8ClampedArray([255]) });
    });

    it('survives being saved as an image: coverage travels in alpha', () => {
        const tip = { width: 2, height: 1, coverage: new Uint8ClampedArray([40, 220]) };

        expect(tipFromImage(tipToImage(tip, { r: 0, g: 0, b: 0 }))).toEqual(tip);
    });
});
