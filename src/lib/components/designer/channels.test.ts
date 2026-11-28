import { describe, it, expect } from 'vitest';
import {
    ALL_CHANNELS_VISIBLE,
    channelMatrix,
    channelToGray,
    maskThumbnail,
    soloChannel,
    thumbnailSize,
    toggleChannel
} from './channels';

/** Applies an `feColorMatrix` matrix to an RGBA pixel in 0…1. */
function applyMatrix(matrix: number[], pixel: number[]): number[] {
    return [0, 1, 2, 3].map((row) =>
        matrix
            .slice(row * 5, row * 5 + 4)
            .reduce((sum, weight, column) => sum + weight * pixel[column], matrix[row * 5 + 4])
    );
}

describe('channel display', () => {
    it('all channels means no filter', () => {
        expect(channelMatrix(ALL_CHANNELS_VISIBLE)).toBeNull();
    });

    it('a single channel is shown as gray by its value', () => {
        const matrix = channelMatrix(soloChannel('green'));

        expect(matrix && applyMatrix(matrix, [0.2, 0.6, 0.9, 0.5])).toEqual([0.6, 0.6, 0.6, 0.5]);
    });

    it('two channels stay colored, the hidden one goes dark', () => {
        const matrix = channelMatrix({ red: true, green: false, blue: true });

        expect(matrix && applyMatrix(matrix, [0.2, 0.6, 0.9, 1])).toEqual([0.2, 0, 0.9, 1]);
    });

    it('the last visible channel is not turned off', () => {
        const red = soloChannel('red');

        expect(toggleChannel(red, 'red')).toBe(red);
        expect(toggleChannel(red, 'blue')).toEqual({ red: true, green: false, blue: true });
    });
});

describe('channel thumbnails', () => {
    it('fit into a square keeping the document aspect ratio', () => {
        expect(thumbnailSize(400, 100, 32)).toEqual({ width: 32, height: 8 });
        expect(thumbnailSize(10, 3000, 32)).toEqual({ width: 1, height: 32 });
    });

    it('a channel row is gray by its value, alpha untouched', () => {
        const pixels = new Uint8ClampedArray([10, 20, 30, 40]);

        channelToGray(pixels, 'blue');

        expect([...pixels]).toEqual([30, 30, 30, 40]);
    });

    it('an alpha channel mask is white where selected', () => {
        const mask = {
            width: 4,
            height: 2,
            data: new Uint8Array([0, 0, 255, 255, 0, 0, 255, 255])
        };

        expect([...maskThumbnail(mask, 2, 1)]).toEqual([0, 0, 0, 255, 255, 255, 255, 255]);
    });
});
