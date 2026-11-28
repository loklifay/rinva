import { describe, it, expect } from 'vitest';
import { installFakeCanvas } from '#lib/components/designer/history/fakeCanvas.js';
import { FULL_RANGE, channelStats, computeHistogram, histogramOfImage } from './histogram';

function frame(pixels: number[][]): ImageData {
    const data = new Uint8ClampedArray(pixels.flat());
    return { data, width: pixels.length, height: 1, colorSpace: 'srgb' } as ImageData;
}

describe('histogram', () => {
    it('counts the bins of each channel separately', () => {
        const histogram = computeHistogram(
            frame([
                [10, 20, 30, 255],
                [10, 40, 30, 255]
            ])
        );

        expect(histogram.red[10]).toBe(2);
        expect(histogram.green[20]).toBe(1);
        expect(histogram.green[40]).toBe(1);
        expect(histogram.blue[30]).toBe(2);
        expect(histogram.total).toBe(2);
    });

    it('luminance is computed per Rec. 601', () => {
        // Pure green: 0.587 * 255 = 149.7, truncated to 149.
        const histogram = computeHistogram(frame([[0, 255, 0, 255]]));
        expect(histogram.luma[149]).toBe(1);
    });

    it('fully transparent pixels are ignored', () => {
        const histogram = computeHistogram(
            frame([
                [0, 0, 0, 0],
                [128, 128, 128, 255]
            ])
        );

        expect(histogram.total).toBe(1);
        expect(histogram.red[0]).toBe(0);
        expect(histogram.red[128]).toBe(1);
    });

    it('the peak is the largest bin across all channels', () => {
        const histogram = computeHistogram(
            frame([
                [5, 5, 5, 255],
                [5, 6, 7, 255],
                [5, 6, 8, 255]
            ])
        );

        // Red hits one level three times; the other channels spread out.
        expect(histogram.peak).toBe(3);
    });

    it('an empty frame yields neither a peak nor pixels', () => {
        const histogram = computeHistogram(frame([[0, 0, 0, 0]]));
        expect(histogram.total).toBe(0);
        expect(histogram.peak).toBe(0);
    });
});

describe('channel statistics', () => {
    /** Gray pixels at the given levels; all channels and luma are equal for gray. */
    function grays(levels: number[]) {
        return computeHistogram(frame(levels.map((level) => [level, level, level, 255])));
    }

    it('over the full range: channel mean, deviation and median', () => {
        const stats = channelStats(grays([10, 20, 30, 40]), 'red', FULL_RANGE);

        expect(stats.mean).toBe(25);
        expect(stats.stdDev).toBeCloseTo(Math.sqrt(125), 10);
        expect(stats.median).toBe(20);
        expect(stats.count).toBe(4);
        expect(stats.fraction).toBe(1);
    });

    it('a range narrows both the mean and the share', () => {
        const stats = channelStats(grays([10, 20, 30, 40]), 'green', { from: 25, to: 255 });

        expect(stats.mean).toBe(35);
        expect(stats.median).toBe(30);
        expect(stats.count).toBe(2);
        expect(stats.fraction).toBe(0.5);
    });

    it('a reversed range reads the same as a forward one', () => {
        const histogram = grays([10, 20, 30, 40]);
        expect(channelStats(histogram, 'blue', { from: 35, to: 15 })).toEqual(
            channelStats(histogram, 'blue', { from: 15, to: 35 })
        );
    });

    it('an empty range does not invent a mean', () => {
        const stats = channelStats(grays([10, 20]), 'luma', { from: 100, to: 200 });

        expect(stats).toEqual({ mean: null, stdDev: null, median: null, count: 0, fraction: 0 });
    });

    it('the pixel count is scaled from the sample to the frame', () => {
        const histogram = { ...grays([10, 20, 30, 40]), pixelsPerSample: 16 };

        expect(channelStats(histogram, 'red', { from: 0, to: 20 }).count).toBe(32);
    });

    it('a downscaled copy is counted in document pixels', () => {
        installFakeCanvas();
        const copy = new OffscreenCanvas(512, 256);
        const ctx = copy.getContext('2d');
        if (!ctx) throw new Error('no context');
        ctx.fillStyle = '#404040';
        ctx.fillRect(0, 0, 512, 256);

        const histogram = histogramOfImage(copy, 2048, 1024);

        expect(histogram?.total).toBe(512 * 256);
        expect(histogram?.pixelsPerSample).toBe(16);
        expect(histogram?.red[0x40]).toBe(512 * 256);
    });
});
