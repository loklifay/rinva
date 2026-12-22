import { describe, it, expect } from 'vitest';
import { MIN_CROP_SIDE, resizeCropBox, type CropBox, type CropHandle } from './cropBox';

const FRAME = { width: 1000, height: 600 };
const SQUARE: CropBox = { x: 100, y: 100, width: 300, height: 300 };

describe('resizeCropBox', () => {
    it('without a ratio only the dragged side changes', () => {
        expect(resizeCropBox(SQUARE, 'e', { width: 290, height: 300 }, null, FRAME)).toEqual({
            ...SQUARE,
            width: 290
        });
    });

    it('a side handle keeps the ratio by setting the other side', () => {
        expect(resizeCropBox(SQUARE, 'e', { width: 290, height: 300 }, 1, FRAME)).toEqual({
            ...SQUARE,
            width: 290,
            height: 290
        });
        const wide = { x: 0, y: 0, width: 320, height: 180 };
        expect(resizeCropBox(wide, 's', { width: 320, height: 90 }, 16 / 9, FRAME)).toEqual({
            x: 0,
            y: 0,
            width: 160,
            height: 90
        });
    });

    it('the edges opposite the handle stay in place', () => {
        expect(resizeCropBox(SQUARE, 'nw', { width: 200, height: 250 }, 1, FRAME)).toEqual({
            x: 200,
            y: 200,
            width: 200,
            height: 200
        });
    });

    it.each<CropHandle>(['e', 's', 'w', 'n', 'nw', 'se'])(
        'the "%s" handle keeps the smallest box usable under a ratio',
        (handle) => {
            const box = resizeCropBox(SQUARE, handle, { width: -50, height: -50 }, 16 / 9, FRAME);

            expect(box.height).toBeCloseTo(MIN_CROP_SIDE, 10);
            expect(box.width / box.height).toBeCloseTo(16 / 9, 10);
        }
    );

    it('growth stops at the nearer edge of the frame with the ratio kept', () => {
        expect(resizeCropBox(SQUARE, 'e', { width: 5000, height: 300 }, 1, FRAME)).toEqual({
            ...SQUARE,
            width: 500,
            height: 500
        });
    });

    it('a frame smaller than the minimum bounds the box', () => {
        const tiny = { x: 0, y: 0, width: 8, height: 8 };
        expect(
            resizeCropBox(tiny, 'e', { width: 4, height: 8 }, null, { width: 8, height: 8 })
        ).toEqual(tiny);
    });
});
