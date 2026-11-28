import { describe, it, expect } from 'vitest';
import { applyAdjustment, curveLut } from './apply';
import { autoAdjustment, channelHistograms, curveFromLut, equalizeLut, stretchRange } from './auto';

function pixels(colors: [number, number, number][]): Uint8ClampedArray {
    return new Uint8ClampedArray(colors.flatMap(([r, g, b]) => [r, g, b, 255]));
}

/** Smooth grey ramp from `from` to `to`, one hundred pixels per tone. */
function grayRamp(from: number, to: number): Uint8ClampedArray {
    const colors: [number, number, number][] = [];
    for (let value = from; value <= to; value++) {
        for (let i = 0; i < 100; i++) colors.push([value, value, value]);
    }
    return pixels(colors);
}

function adjusted(source: Uint8ClampedArray, mode: 'contrast' | 'color' | 'equalize') {
    const adjustment = autoAdjustment('curves', mode, channelHistograms(source));
    const result = new Uint8ClampedArray(source);
    if (adjustment) applyAdjustment(result, adjustment);
    return result;
}

describe('histograms', () => {
    it('skip transparent pixels and take the selection coverage as a fraction', () => {
        const source = new Uint8ClampedArray([10, 10, 10, 255, 200, 200, 200, 0, 90, 90, 90, 255]);
        const histograms = channelHistograms(source, new Uint8Array([255, 255, 51]));
        expect(histograms.luma[10]).toBe(255 * 255);
        expect(histograms.luma[200]).toBe(0);
        expect(histograms.luma[90]).toBe(255 * 51);
    });
});

describe('stretch', () => {
    it('clips single outliers at the ends of the scale', () => {
        const histogram = new Float64Array(256);
        histogram[0] = 1;
        histogram[255] = 1;
        for (let value = 60; value <= 180; value++) histogram[value] = 100;
        expect(stretchRange(histogram)).toEqual({ low: 60, high: 180 });
    });

    it('a single-tone source has nothing to stretch', () => {
        const histogram = new Float64Array(256);
        histogram[128] = 1000;
        expect(stretchRange(histogram)).toBeNull();
    });

    it('auto contrast stretches a dull image over the whole scale', () => {
        const result = adjusted(grayRamp(60, 180), 'contrast');
        expect(result[0]).toBe(0);
        expect(result[result.length - 4]).toBe(255);
    });

    it('auto contrast leaves the tint alone', () => {
        const colors: [number, number, number][] = [];
        for (let value = 40; value <= 180; value++) colors.push([value + 20, value + 10, value]);
        const result = adjusted(pixels(colors), 'contrast');
        // All channels share one table, so a warm tone keeps red above green above blue.
        const middle = (colors.length >> 1) * 4;
        expect(result[middle]).toBeGreaterThan(result[middle + 1]);
        expect(result[middle + 1]).toBeGreaterThan(result[middle + 2]);
    });

    it('auto color removes a uniform tint', () => {
        const colors: [number, number, number][] = [];
        for (let value = 0; value <= 200; value++) colors.push([value + 40, value + 20, value]);
        const result = adjusted(pixels(colors), 'color');
        for (let i = 0; i < result.length; i += 4) {
            expect(Math.abs(result[i] - result[i + 2])).toBeLessThanOrEqual(2);
        }
    });

    it('levels express both stretches, but not equalization', () => {
        const histograms = channelHistograms(grayRamp(60, 180));
        expect(autoAdjustment('levels', 'contrast', histograms)?.kind).toBe('levels');
        expect(autoAdjustment('levels', 'color', histograms)?.kind).toBe('levels');
        expect(autoAdjustment('levels', 'equalize', histograms)).toBeNull();
    });
});

describe('equalization', () => {
    it('is monotonic and spreads out a dense part of the scale', () => {
        const histogram = new Float64Array(256);
        for (let value = 0; value < 256; value++) histogram[value] = 1;
        for (let value = 100; value < 120; value++) histogram[value] = 10_000;
        const lut = equalizeLut(histogram);
        for (let i = 1; i < 256; i++) expect(lut[i]).toBeGreaterThanOrEqual(lut[i - 1]);
        expect(lut[119] - lut[100]).toBeGreaterThan(19);
    });

    it('softer than the classic one: the square root does not give a dense tone the whole scale', () => {
        const histogram = new Float64Array(256);
        for (let value = 0; value < 256; value++) histogram[value] = 1;
        for (let value = 100; value < 120; value++) histogram[value] = 100;
        const lut = equalizeLut(histogram);
        // Classic equalization would give the twenty dense tones 2000/2236 of the scale, about
        // 228 levels; with the square root they get less than half.
        expect(lut[119] - lut[100]).toBeLessThan(128);
    });
});

describe('curve from a table', () => {
    it('fits the table within tolerance', () => {
        const histogram = new Float64Array(256);
        for (let value = 0; value < 256; value++) histogram[value] = 1 + ((value * 37) % 50);
        const lut = equalizeLut(histogram);
        const points = curveFromLut(lut);
        const curve = curveLut(points);
        expect(points.length).toBeLessThanOrEqual(12);
        let worst = 0;
        for (let i = 0; i < 256; i++) worst = Math.max(worst, Math.abs(curve[i] - lut[i]));
        expect(worst).toBeLessThanOrEqual(6);
    });

    it('a straight table needs only two nodes', () => {
        const lut = new Uint8ClampedArray(256);
        for (let i = 0; i < 256; i++) lut[i] = i;
        expect(curveFromLut(lut)).toEqual([
            { input: 0, output: 0 },
            { input: 255, output: 255 }
        ]);
    });
});
