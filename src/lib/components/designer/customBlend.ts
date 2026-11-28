import type { BlendMode, PixelRect } from '#lib/types/designer.js';

/** Blend modes missing from `globalCompositeOperation`; the composite computes them per pixel. */
export const CUSTOM_BLEND_MODES = [
    'dissolve',
    'linear-burn',
    'darker-color',
    'linear-dodge',
    'lighter-color',
    'vivid-light',
    'linear-light',
    'pin-light',
    'hard-mix',
    'subtract',
    'divide'
] as const;

export type CustomBlendMode = (typeof CUSTOM_BLEND_MODES)[number];

/** Per-pixel modes that mix colors; dissolve instead picks pixels by noise. */
export type ChannelBlendMode = Exclude<CustomBlendMode, 'dissolve'>;

const CUSTOM: ReadonlySet<string> = new Set(CUSTOM_BLEND_MODES);

export function isCustomBlend(mode: string): mode is CustomBlendMode {
    return CUSTOM.has(mode);
}

/** Modes supported by adjustments, smart filters, strokes and fills: canvas modes plus dissolve. */
export function isCorrectionBlend(mode: string): boolean {
    return mode === 'dissolve' || !isCustomBlend(mode);
}

/** Deterministic noise 0…1 for a document point, identical across partial and screen builds. */
export function noiseAt(x: number, y: number, salt: number): number {
    let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(salt, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    return (h >>> 0) / 0x100000000;
}

const DISSOLVE_SALT = 7;

/** Whether dissolve takes document pixel (`x`, `y`) at `coverage` 0…1. */
export function dissolves(x: number, y: number, coverage: number): boolean {
    return noiseAt(x, y, DISSOLVE_SALT) < coverage;
}

/** Top-left corner of the target in the document and target pixels per document pixel. */
export interface DocumentOrigin {
    x: number;
    y: number;
    scale: number;
}

/**
 * Dissolve: a `source` pixel lands opaque in `target` with probability alpha × `opacity`. Both
 * arrays hold the pixels of `area`. With `keepAlpha` a taken pixel changes only the color.
 */
export function dissolvePixels(
    target: Uint8ClampedArray,
    source: Uint8ClampedArray,
    opacity: number,
    area: PixelRect,
    origin: DocumentOrigin,
    keepAlpha = false
): void {
    for (let row = 0; row < area.height; row++) {
        const docY = Math.floor(origin.y + (area.y + row + 0.5) / origin.scale);
        for (let column = 0; column < area.width; column++) {
            const i = (row * area.width + column) * 4;
            const coverage = (source[i + 3] / 255) * opacity;
            if (coverage <= 0) continue;
            const docX = Math.floor(origin.x + (area.x + column + 0.5) / origin.scale);
            if (!dissolves(docX, docY, coverage)) continue;
            target[i] = source[i];
            target[i + 1] = source[i + 1];
            target[i + 2] = source[i + 2];
            if (!keepAlpha) target[i + 3] = 255;
        }
    }
}

/**
 * Dissolve by replacement for pixel-less layer results: where noise is below the weight (alpha of
 * `weight` × `opacity`; `null` is full) the target pixel becomes the `source` pixel.
 */
export function dissolveReplace(
    target: Uint8ClampedArray,
    source: Uint8ClampedArray,
    weight: Uint8ClampedArray | null,
    opacity: number,
    area: PixelRect,
    origin: DocumentOrigin
): void {
    for (let row = 0; row < area.height; row++) {
        const docY = Math.floor(origin.y + (area.y + row + 0.5) / origin.scale);
        for (let column = 0; column < area.width; column++) {
            const i = (row * area.width + column) * 4;
            const coverage = weight ? (weight[i + 3] / 255) * opacity : opacity;
            if (coverage <= 0) continue;
            const docX = Math.floor(origin.x + (area.x + column + 0.5) / origin.scale);
            if (!dissolves(docX, docY, coverage)) continue;
            target[i] = source[i];
            target[i + 1] = source[i + 1];
            target[i + 2] = source[i + 2];
            target[i + 3] = source[i + 3];
        }
    }
}

function clamp(value: number): number {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Separable modes on a channel in 0…1: `b` is the backdrop, `s` the source. Vivid light and hard
 * mix follow Photoshop, where extreme source values win.
 */
export function blendChannel(mode: ChannelBlendMode, b: number, s: number): number {
    switch (mode) {
        case 'linear-burn':
            return Math.max(0, b + s - 1);
        case 'linear-dodge':
            return Math.min(1, b + s);
        case 'subtract':
            return Math.max(0, b - s);
        case 'divide':
            if (s <= 0) return b <= 0 ? 0 : 1;
            return Math.min(1, b / s);
        case 'vivid-light':
            if (s <= 0) return 0;
            if (s >= 1) return 1;
            if (s <= 0.5) return 1 - Math.min(1, (1 - b) / (2 * s));
            return Math.min(1, b / (2 * (1 - s)));
        case 'linear-light':
            return clamp(b + 2 * s - 1);
        case 'pin-light':
            return s <= 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1);
        case 'hard-mix':
            return b + s >= 1 ? 1 : 0;
        default:
            return s;
    }
}

function luminosity(r: number, g: number, b: number): number {
    return 0.3 * r + 0.59 * g + 0.11 * b;
}

/**
 * Blends `source` onto `target` with the W3C straight-alpha formula
 * `Co = [(1−αs)·αb·Cb + (1−αb)·αs·Cs + αs·αb·B(Cb, Cs)] / αo`.
 */
export function blendPixels(
    target: Uint8ClampedArray,
    source: Uint8ClampedArray,
    mode: ChannelBlendMode,
    opacity: number
): void {
    const perPixel = mode === 'darker-color' || mode === 'lighter-color';
    for (let i = 0; i < target.length; i += 4) {
        const as = (source[i + 3] / 255) * opacity;
        if (as <= 0) continue;
        const ab = target[i + 3] / 255;
        const ao = as + ab * (1 - as);

        const br = target[i] / 255;
        const bg = target[i + 1] / 255;
        const bb = target[i + 2] / 255;
        const sr = source[i] / 255;
        const sg = source[i + 1] / 255;
        const sb = source[i + 2] / 255;

        let mr: number;
        let mg: number;
        let mb: number;
        if (perPixel) {
            const sourceWins =
                mode === 'darker-color'
                    ? luminosity(sr, sg, sb) < luminosity(br, bg, bb)
                    : luminosity(sr, sg, sb) > luminosity(br, bg, bb);
            [mr, mg, mb] = sourceWins ? [sr, sg, sb] : [br, bg, bb];
        } else {
            mr = blendChannel(mode, br, sr);
            mg = blendChannel(mode, bg, sg);
            mb = blendChannel(mode, bb, sb);
        }

        const own = (1 - as) * ab;
        const bare = (1 - ab) * as;
        const mixed = as * ab;
        target[i] = Math.round(((own * br + bare * sr + mixed * mr) / ao) * 255);
        target[i + 1] = Math.round(((own * bg + bare * sg + mixed * mg) / ao) * 255);
        target[i + 2] = Math.round(((own * bb + bare * sb + mixed * mb) / ao) * 255);
        target[i + 3] = Math.round(ao * 255);
    }
}

const WHOLE_COLOR: ReadonlySet<BlendMode> = new Set<BlendMode>([
    'hue',
    'saturation',
    'color',
    'luminosity',
    'darker-color',
    'lighter-color'
]);

/** Whether the mode mixes each channel independently, so [`mixChannel`] suffices. */
export function isSeparable(mode: BlendMode): boolean {
    return !WHOLE_COLOR.has(mode);
}

/** `B(Cb, Cs)` of a separable mode for one channel in 0…1. */
export function mixChannel(mode: BlendMode, b: number, s: number): number {
    switch (mode) {
        case 'multiply':
            return b * s;
        case 'screen':
            return b + s - b * s;
        case 'overlay':
            return mixChannel('hard-light', s, b);
        case 'darken':
            return Math.min(b, s);
        case 'lighten':
            return Math.max(b, s);
        case 'color-dodge':
            if (b <= 0) return 0;
            return s >= 1 ? 1 : Math.min(1, b / (1 - s));
        case 'color-burn':
            if (b >= 1) return 1;
            return s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s);
        case 'hard-light':
            return s <= 0.5 ? 2 * b * s : mixChannel('screen', b, 2 * s - 1);
        case 'soft-light': {
            if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
            const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
            return b + (2 * s - 1) * (d - b);
        }
        case 'difference':
            return Math.abs(b - s);
        case 'exclusion':
            return b + s - 2 * b * s;
        case 'dissolve':
            return s;
        default:
            return isCustomBlend(mode) ? blendChannel(mode, b, s) : s;
    }
}

type Rgb = [number, number, number];

function lum([r, g, b]: Rgb): number {
    return luminosity(r, g, b);
}

function clipColor(color: Rgb): Rgb {
    const l = lum(color);
    const low = Math.min(...color);
    const high = Math.max(...color);
    return color.map((c) => {
        let value = c;
        if (low < 0) value = l + ((value - l) * l) / (l - low);
        if (high > 1) value = l + ((value - l) * (1 - l)) / (high - l);
        return value;
    }) as Rgb;
}

function withLum(color: Rgb, l: number): Rgb {
    const d = l - lum(color);
    return clipColor([color[0] + d, color[1] + d, color[2] + d]);
}

function withSat(color: Rgb, saturation: number): Rgb {
    const low = Math.min(...color);
    const high = Math.max(...color);
    if (high <= low) return [0, 0, 0];
    return color.map((c) => ((c - low) * saturation) / (high - low)) as Rgb;
}

function satOf(color: Rgb): number {
    return Math.max(...color) - Math.min(...color);
}

/**
 * Mix color `B(Cb, Cs)` for any layer mode, channels in 0…1: W3C formulas for canvas modes,
 * [`blendChannel`] for per-pixel ones. For code that blends pixels itself, such as layer styles.
 */
export function mixColor(mode: BlendMode, backdrop: Rgb, source: Rgb): Rgb {
    switch (mode) {
        case 'hue':
            return withLum(withSat(source, satOf(backdrop)), lum(backdrop));
        case 'saturation':
            return withLum(withSat(backdrop, satOf(source)), lum(backdrop));
        case 'color':
            return withLum(source, lum(backdrop));
        case 'luminosity':
            return withLum(backdrop, lum(source));
        case 'darker-color':
            return lum(source) < lum(backdrop) ? source : backdrop;
        case 'lighter-color':
            return lum(source) > lum(backdrop) ? source : backdrop;
        default:
            return [
                mixChannel(mode, backdrop[0], source[0]),
                mixChannel(mode, backdrop[1], source[1]),
                mixChannel(mode, backdrop[2], source[2])
            ];
    }
}
