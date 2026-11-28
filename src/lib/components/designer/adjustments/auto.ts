import { curveLut } from './apply';
import { rec601Luma } from '../colorMath';
import {
    identityCurve,
    neutralLevels,
    perChannel,
    type Adjustment,
    type CurvePoint,
    type LevelsChannel
} from './types';

/** Automatic Levels and Curves. The result is parameters, not pixels, so it stays editable. */

/** Weighted histograms: a pixel on a feathered edge counts fractionally. */
export interface ChannelHistograms {
    red: Float64Array;
    green: Float64Array;
    blue: Float64Array;
    luma: Float64Array;
}

export type AutoMode = 'contrast' | 'color' | 'equalize';

/** Auto modes that the given correction kind can express. */
export function autoModes(kind: Adjustment['kind']): AutoMode[] {
    if (kind === 'levels') return ['contrast', 'color'];
    if (kind === 'curves') return ['contrast', 'color', 'equalize'];
    return [];
}

/** Histogram fraction clipped at each end, so isolated highlights and dead pixels do not pin it. */
const CLIP = 0.005;

/** Curve node limit; more nodes are impractical to edit by hand. */
const MAX_CURVE_POINTS = 12;

/** Tolerance of the node approximation of a table, in channel levels. */
const CURVE_TOLERANCE = 1.5;

/** Histograms of RGBA pixels. A pixel's weight is its alpha times the selection coverage. */
export function channelHistograms(
    pixels: Uint8ClampedArray,
    coverage: Uint8Array | null = null
): ChannelHistograms {
    const red = new Float64Array(256);
    const green = new Float64Array(256);
    const blue = new Float64Array(256);
    const lumaBins = new Float64Array(256);
    for (let i = 0, p = 0; i < pixels.length; i += 4, p++) {
        const weight = pixels[i + 3] * (coverage ? coverage[p] : 255);
        if (weight === 0) continue;
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        red[r] += weight;
        green[g] += weight;
        blue[b] += weight;
        lumaBins[Math.round(rec601Luma(r, g, b))] += weight;
    }
    return { red, green, blue, luma: lumaBins };
}

/** Histogram bounds without the clipped ends; `null` when there is nothing to stretch. */
export function stretchRange(histogram: Float64Array): { low: number; high: number } | null {
    let total = 0;
    for (const count of histogram) total += count;
    if (total === 0) return null;

    const clip = total * CLIP;
    let low = 0;
    for (let sum = histogram[0]; sum <= clip && low < 255;) sum += histogram[++low];
    let high = 255;
    for (let sum = histogram[255]; sum <= clip && high > 0;) sum += histogram[--high];
    return high > low ? { low, high } : null;
}

function stretchLevels(histogram: Float64Array): LevelsChannel {
    const range = stretchRange(histogram);
    if (!range) return neutralLevels();
    return { ...neutralLevels(), inputBlack: range.low, inputWhite: range.high };
}

function stretchCurve(histogram: Float64Array): CurvePoint[] {
    const range = stretchRange(histogram);
    if (!range) return identityCurve();
    return [
        { input: range.low, output: 0 },
        { input: range.high, output: 255 }
    ];
}

/** Soft equalization: cumulative histogram at bin centres with square-root counts. */
export function equalizeLut(histogram: Float64Array): Uint8ClampedArray {
    const roots = Array.from(histogram, (count) => Math.sqrt(count));
    const total = roots.reduce((sum, root) => sum + root, 0);
    const lut = new Uint8ClampedArray(256);
    if (total === 0) {
        for (let i = 0; i < 256; i++) lut[i] = i;
        return lut;
    }
    let below = 0;
    for (let i = 0; i < 256; i++) {
        lut[i] = (255 * (below + roots[i] / 2)) / total;
        below += roots[i];
    }
    return lut;
}

/**
 * Curve nodes approximating the table: a node is added where the curve deviates most, until
 * the deviation is within tolerance. The check uses [`curveLut`], as the correction does.
 */
export function curveFromLut(lut: Uint8ClampedArray): CurvePoint[] {
    const points: CurvePoint[] = [
        { input: 0, output: lut[0] },
        { input: 255, output: lut[255] }
    ];
    while (points.length < MAX_CURVE_POINTS) {
        const curve = curveLut(points);
        let worst = -1;
        let worstError = CURVE_TOLERANCE;
        for (let i = 1; i < 255; i++) {
            const error = Math.abs(curve[i] - lut[i]);
            if (error > worstError) {
                worst = i;
                worstError = error;
            }
        }
        if (worst < 0) break;
        points.push({ input: worst, output: lut[worst] });
        points.sort((a, b) => a.input - b.input);
    }
    return points;
}

/**
 * Automatic correction of `kind` from the source histograms. Contrast stretches luminance
 * in the shared channel, so the hue is preserved; colour stretches each channel separately,
 * which also removes a colour cast. Equalization is curves-only.
 */
export function autoAdjustment(
    kind: 'levels' | 'curves',
    mode: AutoMode,
    histograms: ChannelHistograms
): Adjustment | null {
    if (kind === 'levels') {
        if (mode === 'contrast') {
            return {
                kind,
                channels: { ...perChannel(neutralLevels), rgb: stretchLevels(histograms.luma) }
            };
        }
        if (mode === 'color') {
            return {
                kind,
                channels: {
                    rgb: neutralLevels(),
                    red: stretchLevels(histograms.red),
                    green: stretchLevels(histograms.green),
                    blue: stretchLevels(histograms.blue)
                }
            };
        }
        return null;
    }

    switch (mode) {
        case 'contrast':
            return {
                kind,
                channels: { ...perChannel(identityCurve), rgb: stretchCurve(histograms.luma) }
            };
        case 'color':
            return {
                kind,
                channels: {
                    rgb: identityCurve(),
                    red: stretchCurve(histograms.red),
                    green: stretchCurve(histograms.green),
                    blue: stretchCurve(histograms.blue)
                }
            };
        case 'equalize':
            return {
                kind,
                channels: {
                    ...perChannel(identityCurve),
                    rgb: curveFromLut(equalizeLut(histograms.luma))
                }
            };
    }
}
