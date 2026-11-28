/**
 * Photoshop's Color Range: coverage by pixel colour, either by proximity to sampled colours or
 * by a preset range of hues and brightnesses. Pure RGBA arithmetic: the dialog previews with it
 * on a downscaled copy and applies it at full size.
 */

export interface Rgb {
    r: number;
    g: number;
    b: number;
}

export const COLOR_RANGE_PRESETS = [
    'reds',
    'yellows',
    'greens',
    'cyans',
    'blues',
    'magentas',
    'highlights',
    'midtones',
    'shadows'
] as const;

export type ColorRangePreset = (typeof COLOR_RANGE_PRESETS)[number];

/** Where the result goes: the selection or the active layer's mask. */
export type ColorRangeTarget = 'selection' | 'mask';

/** Where the range comes from: eyedropper samples or a preset. */
export type ColorRangeSource = 'sampled' | ColorRangePreset;

export interface ColorRangeOptions {
    source: ColorRangeSource;
    /** Samples the selection adds. */
    samples: readonly Rgb[];
    /** Samples subtracted from the selection. */
    excluded: readonly Rgb[];
    /** Fuzziness, 0–200: the distance from a sample at which coverage reaches zero. */
    fuzziness: number;
    invert: boolean;
}

export const FUZZINESS_MAX = 200;

/** Dialog eyedropper mode: replace, add or subtract samples. */
export type ColorRangePick = 'sample' | 'add' | 'subtract';

/** Shift and Alt switch the eyedropper mode for the duration of a click, as in Photoshop. */
export function pickFor(
    keys: { shiftKey: boolean; altKey: boolean },
    chosen: ColorRangePick
): ColorRangePick {
    if (keys.shiftKey) return 'add';
    if (keys.altKey) return 'subtract';
    return chosen;
}

export interface ColorRangeSamples {
    samples: readonly Rgb[];
    excluded: readonly Rgb[];
}

/** Samples after an eyedropper click of kind `pick` on `color`. */
export function withSample(
    current: ColorRangeSamples,
    color: Rgb,
    pick: ColorRangePick
): ColorRangeSamples {
    if (pick === 'add') return { ...current, samples: [...current.samples, color] };
    if (pick === 'subtract') return { ...current, excluded: [...current.excluded, color] };
    return { samples: [color], excluded: [] };
}

/** Document pixel under a point; `null` when the point is outside the document. */
export function documentPixel(
    point: { x: number; y: number },
    width: number,
    height: number
): { x: number; y: number } | null {
    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    if (x < 0 || y < 0 || x >= width || y >= height) return null;
    return { x, y };
}

const PRESET_HUES: Partial<Record<ColorRangePreset, number>> = {
    reds: 0,
    yellows: 60,
    greens: 120,
    cyans: 180,
    blues: 240,
    magentas: 300
};

/** A hue within this deviation is selected fully, */
const HUE_CORE = 15;
/** and falls to zero at this one. */
const HUE_EDGE = 45;

/**
 * Saturation from which a colour counts as chromatic; gray has no meaningful hue.
 */
const FULL_CHROMA = 64;

/** Shadow and highlight brightness bounds and the width of their transition to midtones. */
const SHADOWS_END = 64;
const HIGHLIGHTS_START = 192;
const TONE_FALLOFF = 64;

function luminance(r: number, g: number, b: number): number {
    return (r * 299 + g * 587 + b * 114) / 1000;
}

function clamp01(value: number): number {
    return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function hueOf(r: number, g: number, b: number, chroma: number, max: number): number {
    if (chroma === 0) return 0;
    let hue: number;
    if (max === r) hue = ((g - b) / chroma) % 6;
    else if (max === g) hue = (b - r) / chroma + 2;
    else hue = (r - g) / chroma + 4;
    return (hue * 60 + 360) % 360;
}

/** Weight of a preset range for a colour, 0…1. */
export function presetWeight(preset: ColorRangePreset, r: number, g: number, b: number): number {
    const center = PRESET_HUES[preset];
    if (center !== undefined) {
        const max = Math.max(r, g, b);
        const chroma = max - Math.min(r, g, b);
        const distance = Math.abs(((hueOf(r, g, b, chroma, max) - center + 540) % 360) - 180);
        const hue = clamp01((HUE_EDGE - distance) / (HUE_EDGE - HUE_CORE));
        return hue * clamp01(chroma / FULL_CHROMA);
    }
    const light = luminance(r, g, b);
    if (preset === 'shadows') return clamp01((SHADOWS_END + TONE_FALLOFF - light) / TONE_FALLOFF);
    if (preset === 'highlights') {
        return clamp01((light - (HIGHLIGHTS_START - TONE_FALLOFF)) / TONE_FALLOFF);
    }
    const middle = (SHADOWS_END + HIGHLIGHTS_START) / 2;
    return clamp01(1 - Math.abs(light - middle) / TONE_FALLOFF);
}

/**
 * Proximity of a colour to the nearest sample, 0…1: one at the sample itself, zero at RGB
 * distance `fuzziness` and beyond. With zero fuzziness only an exact match counts.
 */
function nearness(r: number, g: number, b: number, samples: readonly Rgb[], fuzz: number): number {
    let best = 0;
    for (const sample of samples) {
        const dr = r - sample.r;
        const dg = g - sample.g;
        const db = b - sample.b;
        const distance = Math.sqrt(dr * dr + dg * dg + db * db);
        const weight = fuzz <= 0 ? (distance === 0 ? 1 : 0) : clamp01(1 - distance / fuzz);
        if (weight > best) best = weight;
        if (best === 1) break;
    }
    return best;
}

/**
 * Range coverage per RGBA pixel, 0…255. Subtracted samples suppress coverage by proximity;
 * transparency attenuates it.
 */
export function colorRangeCoverage(
    pixels: ArrayLike<number>,
    options: ColorRangeOptions
): Uint8Array {
    const count = Math.floor(pixels.length / 4);
    const out = new Uint8Array(count);
    const fuzz = Math.min(FUZZINESS_MAX, Math.max(0, options.fuzziness));
    const source = options.source;
    for (let i = 0; i < count; i++) {
        const r = pixels[i * 4];
        const g = pixels[i * 4 + 1];
        const b = pixels[i * 4 + 2];
        let weight =
            source === 'sampled'
                ? nearness(r, g, b, options.samples, fuzz) *
                  (1 - nearness(r, g, b, options.excluded, fuzz))
                : presetWeight(source, r, g, b);
        weight *= pixels[i * 4 + 3] / 255;
        if (options.invert) weight = 1 - weight;
        out[i] = Math.round(weight * 255);
    }
    return out;
}

/**
 * Average colour of a `size` square around a point. Transparent pixels are excluded, as the
 * eyedropper does. `null` when there are no opaque pixels under the point.
 */
export function sampleColor(
    pixels: ArrayLike<number>,
    width: number,
    height: number,
    x: number,
    y: number,
    size: number
): Rgb | null {
    const side = Math.max(1, Math.round(size));
    const half = Math.floor(side / 2);
    const px = Math.max(0, Math.min(Math.floor(x), width - 1));
    const py = Math.max(0, Math.min(Math.floor(y), height - 1));
    let r = 0;
    let g = 0;
    let b = 0;
    let weight = 0;
    for (let row = Math.max(0, py - half); row < Math.min(height, py - half + side); row++) {
        for (
            let column = Math.max(0, px - half);
            column < Math.min(width, px - half + side);
            column++
        ) {
            const offset = (row * width + column) * 4;
            const alpha = pixels[offset + 3];
            if (alpha === 0) continue;
            r += pixels[offset] * alpha;
            g += pixels[offset + 1] * alpha;
            b += pixels[offset + 2] * alpha;
            weight += alpha;
        }
    }
    if (weight === 0) return null;
    return { r: Math.round(r / weight), g: Math.round(g / weight), b: Math.round(b / weight) };
}
