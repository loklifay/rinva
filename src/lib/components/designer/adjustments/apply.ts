import type {
    Adjustment,
    ChannelKey,
    ChannelMix,
    CmykShift,
    ColorBalanceShift,
    ColorLook,
    CurvePoint,
    HueRange,
    LevelsChannel,
    GradientStop,
    SelectiveRange
} from './types';
import { HUE_RANGES, hueShiftIsNeutral, isNeutral, SELECTIVE_RANGES } from './types';
import { hueBoundsWeight } from './hueBounds';
import { hexToRgb } from '#lib/utils.js';
import { clampChannel, linearToSrgb, rec601Luma, srgbToLinear } from '../colorMath';
import { hslToRgb01, rgbToHsl01 } from '#lib/services/color.js';
import { gradientTable } from '../gradientGeometry';

/**
 * Applies corrections to pixels. Per-channel mappings use a 256-entry table; the others
 * read the whole pixel. Alpha is never modified.
 */

function identityLut(): Uint8ClampedArray {
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) lut[i] = i;
    return lut;
}

function lutFrom(map: (value: number) => number): Uint8ClampedArray {
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) lut[i] = clampChannel(map(i));
    return lut;
}

/**
 * Curve values at all 256 inputs. Nodes are joined by monotone cubic interpolation
 * (Fritsch-Carlson); a plain cubic spline dips between rising nodes and bands gradients.
 */
export function curveLut(points: CurvePoint[]): Uint8ClampedArray {
    if (points.length === 0) return identityLut();
    return lutFrom(monotoneCurve(points));
}

/** Curve through the nodes in node units. Empty is the identity, a single node is constant. */
export function monotoneCurve(points: readonly CurvePoint[]): (value: number) => number {
    const sorted = [...points].sort((a, b) => a.input - b.input);
    if (sorted.length === 0) return (value) => value;
    if (sorted.length === 1) {
        const only = sorted[0].output;
        return () => only;
    }

    const xs = sorted.map((point) => point.input);
    const ys = sorted.map((point) => point.output);
    const count = xs.length;

    const slopes: number[] = [];
    for (let i = 0; i < count - 1; i++) {
        const dx = xs[i + 1] - xs[i];
        slopes.push(dx === 0 ? 0 : (ys[i + 1] - ys[i]) / dx);
    }

    const tangents: number[] = new Array(count);
    tangents[0] = slopes[0];
    tangents[count - 1] = slopes[count - 2];
    for (let i = 1; i < count - 1; i++) {
        tangents[i] = slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2;
    }
    for (let i = 0; i < count - 1; i++) {
        if (slopes[i] === 0) {
            tangents[i] = 0;
            tangents[i + 1] = 0;
            continue;
        }
        const alpha = tangents[i] / slopes[i];
        const beta = tangents[i + 1] / slopes[i];
        const length = Math.hypot(alpha, beta);
        if (length > 3) {
            tangents[i] = (3 / length) * alpha * slopes[i];
            tangents[i + 1] = (3 / length) * beta * slopes[i];
        }
    }

    return (value) => {
        if (value <= xs[0]) return ys[0];
        if (value >= xs[count - 1]) return ys[count - 1];

        let segment = 0;
        while (segment < count - 2 && value > xs[segment + 1]) segment++;

        const dx = xs[segment + 1] - xs[segment];
        if (dx === 0) return ys[segment];
        const t = (value - xs[segment]) / dx;
        const t2 = t * t;
        const t3 = t2 * t;
        return (
            (2 * t3 - 3 * t2 + 1) * ys[segment] +
            (t3 - 2 * t2 + t) * dx * tangents[segment] +
            (-2 * t3 + 3 * t2) * ys[segment + 1] +
            (t3 - t2) * dx * tangents[segment + 1]
        );
    };
}

export function levelsLut(levels: LevelsChannel): Uint8ClampedArray {
    const { inputBlack, inputWhite, gamma, outputBlack, outputWhite } = levels;
    const span = Math.max(1, inputWhite - inputBlack);
    const safeGamma = gamma > 0 ? gamma : 1;
    return lutFrom((value) => {
        const normalized = Math.min(1, Math.max(0, (value - inputBlack) / span));
        return outputBlack + Math.pow(normalized, 1 / safeGamma) * (outputWhite - outputBlack);
    });
}

function sameLuts(lut: Uint8ClampedArray): Uint8ClampedArray[] {
    return [lut, lut, lut];
}

/** Per-channel tables: the channel's own mapping first, then the shared one (the GIMP order). */
function perChannelLuts(lutOf: (channel: ChannelKey) => Uint8ClampedArray): Uint8ClampedArray[] {
    const master = lutOf('rgb');
    return (['red', 'green', 'blue'] as const).map((channel) => {
        const own = lutOf(channel);
        return lutFrom((value) => master[own[value]]);
    });
}

function applyChannelLuts(pixels: Uint8ClampedArray, luts: Uint8ClampedArray[]): void {
    const [red, green, blue] = luts;
    for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = red[pixels[i]];
        pixels[i + 1] = green[pixels[i + 1]];
        pixels[i + 2] = blue[pixels[i + 2]];
    }
}

// The RGB/HSL core is shared with the sponge tool. Byte truncation (`Math.trunc`) defines the
// Hue/Saturation result, so changing either changes the colours existing settings produce.
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
    const [h, s, l] = rgbToHsl01(r, g, b);
    return [h * 360, s * 100, l * 100];
}

function hslToRgb(
    h: number,
    s: number,
    l: number,
    toByte: (value: number) => number = Math.trunc
): [number, number, number] {
    const [rn, gn, bn] = hslToRgb01(h / 360, s / 100, l / 100);
    return [toByte(rn * 255), toByte(gn * 255), toByte(bn * 255)];
}

/** Positive shifts divide saturation by `1 - shift`; negative ones multiply by `1 + shift`. */
function scaleRangeSaturation(saturation: number, shift: number): number {
    const scaled = shift > 0 ? saturation / Math.max(1 - shift, 1 / 512) : saturation * (1 + shift);
    return Math.min(100, scaled);
}

/** Moves each channel toward the pixel's largest (positive) or smallest (negative) channel. */
function rangeLightness(channel: number, max: number, min: number, shift: number): number {
    const target = shift > 0 ? max : min;
    return Math.round(channel + (target - channel) * Math.abs(shift));
}

/**
 * Global shifts use HSL arithmetic with byte truncation; ranges apply on top, weighted by hue.
 * Without global shifts the round trip rounds, so pixels outside all ranges are unchanged.
 */
function applyHueSaturation(
    pixels: Uint8ClampedArray,
    adjustment: Extract<Adjustment, { kind: 'hueSaturation' }>
): void {
    const { hue, saturation, lightness, colorize } = adjustment;
    const ranged = colorize
        ? []
        : HUE_RANGES.map((range) => adjustment.ranges[range]).filter(
              (shift) => !hueShiftIsNeutral(shift)
          );
    const toByte = !colorize && hueShiftIsNeutral(adjustment) ? Math.round : Math.trunc;
    for (let i = 0; i < pixels.length; i += 4) {
        const [sourceHue, sourceSaturation, sourceLightness] = rgbToHsl(
            pixels[i],
            pixels[i + 1],
            pixels[i + 2]
        );
        let rangeHue = 0;
        let rangeSaturation = 0;
        let rangeLight = 0;
        if (sourceSaturation > 0) {
            for (const shift of ranged) {
                const weight = hueBoundsWeight(sourceHue, shift.bounds);
                if (weight === 0) continue;
                rangeHue += weight * shift.hue;
                rangeSaturation += (weight * shift.saturation) / 100;
                rangeLight += (weight * shift.lightness) / 100;
            }
        }
        const nextHue = colorize
            ? ((hue % 360) + 360) % 360
            : (((sourceHue + hue + rangeHue) % 360) + 360) % 360;
        const masterSaturation = colorize
            ? Math.min(100, Math.max(0, 50 + saturation))
            : Math.min(100, Math.max(0, sourceSaturation + saturation));
        const nextSaturation =
            rangeSaturation === 0
                ? masterSaturation
                : scaleRangeSaturation(
                      masterSaturation,
                      Math.max(-1, Math.min(1, rangeSaturation))
                  );
        const nextLightness = Math.min(100, Math.max(0, sourceLightness + lightness));
        let [r, g, b] = hslToRgb(nextHue, nextSaturation, nextLightness, toByte);
        if (rangeLight !== 0) {
            const shift = Math.max(-1, Math.min(1, rangeLight));
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            r = rangeLightness(r, max, min, shift);
            g = rangeLightness(g, max, min, shift);
            b = rangeLightness(b, max, min, shift);
        }
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = b;
    }
}

/** Tonal weights by luminance: shadows and highlights fall off toward the middle, midtones peak. */
function toneWeights(value: number): [number, number, number] {
    const normalized = value / 255;
    const shadows = Math.max(0, 1 - normalized * 2);
    const highlights = Math.max(0, normalized * 2 - 1);
    const midtones = 1 - shadows - highlights;
    return [shadows, midtones, highlights];
}

function applyColorBalance(
    pixels: Uint8ClampedArray,
    shadows: ColorBalanceShift,
    midtones: ColorBalanceShift,
    highlights: ColorBalanceShift,
    preserveLuminosity: boolean
): void {
    for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        const before = rec601Luma(r, g, b);
        const [shadowWeight, midWeight, highlightWeight] = toneWeights(before);

        const shift = (pick: (band: ColorBalanceShift) => number): number =>
            (pick(shadows) * shadowWeight +
                pick(midtones) * midWeight +
                pick(highlights) * highlightWeight) *
            1.275;

        let nextR = clampChannel(r + shift((band) => band.redCyan));
        let nextG = clampChannel(g + shift((band) => band.greenMagenta));
        let nextB = clampChannel(b + shift((band) => band.blueYellow));

        if (preserveLuminosity) {
            const after = rec601Luma(nextR, nextG, nextB);
            const delta = before - after;
            nextR = clampChannel(nextR + delta);
            nextG = clampChannel(nextG + delta);
            nextB = clampChannel(nextB + delta);
        }

        pixels[i] = nextR;
        pixels[i + 1] = nextG;
        pixels[i + 2] = nextB;
    }
}

function mixChannel(mix: ChannelMix, r: number, g: number, b: number): number {
    return (mix.red * r + mix.green * g + mix.blue * b) / 100 + (mix.constant / 100) * 255;
}

/** In monochrome mode the red mix defines all three channels. */
function applyChannelMixer(
    pixels: Uint8ClampedArray,
    red: ChannelMix,
    green: ChannelMix,
    blue: ChannelMix,
    monochrome: boolean
): void {
    for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        if (monochrome) {
            const gray = clampChannel(mixChannel(red, r, g, b));
            pixels[i] = gray;
            pixels[i + 1] = gray;
            pixels[i + 2] = gray;
            continue;
        }
        pixels[i] = clampChannel(mixChannel(red, r, g, b));
        pixels[i + 1] = clampChannel(mixChannel(green, r, g, b));
        pixels[i + 2] = clampChannel(mixChannel(blue, r, g, b));
    }
}

function applyGradientMap(pixels: Uint8ClampedArray, stops: GradientStop[]): void {
    const lut = gradientTable(stops);
    for (let i = 0; i < pixels.length; i += 4) {
        const index = Math.round(rec601Luma(pixels[i], pixels[i + 1], pixels[i + 2])) * 4;
        pixels[i] = lut[index];
        pixels[i + 1] = lut[index + 1];
        pixels[i + 2] = lut[index + 2];
    }
}

function applyPerPixelGray(
    pixels: Uint8ClampedArray,
    map: (r: number, g: number, b: number) => number
): void {
    for (let i = 0; i < pixels.length; i += 4) {
        const gray = clampChannel(map(pixels[i], pixels[i + 1], pixels[i + 2]));
        pixels[i] = gray;
        pixels[i + 1] = gray;
        pixels[i + 2] = gray;
    }
}

/** Exposure in linear light: gain 2^stops, offset added, gamma as the power 1/gamma. */
export function exposureLut(exposure: number, offset: number, gamma: number): Uint8ClampedArray {
    const gain = 2 ** exposure;
    const power = 1 / (gamma > 0 ? gamma : 1);
    return lutFrom((value) => {
        const exposed = Math.max(0, srgbToLinear(value / 255) * gain + offset);
        return linearToSrgb(Math.min(1, exposed ** power)) * 255;
    });
}

/**
 * Vibrance boosts pale pixels more: the chroma multiplier is `1 + vibrance * (1 - HSV
 * saturation)`. Saturation applies uniformly. There is no skin-tone protection.
 */
export function applyVibrance(
    pixels: Uint8ClampedArray,
    vibrance: number,
    saturation: number
): void {
    const vibranceAmount = vibrance / 100;
    const saturationScale = 1 + saturation / 100;
    for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        const max = Math.max(r, g, b);
        const chroma = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
        const scale = (1 + vibranceAmount * (1 - chroma)) * saturationScale;
        const gray = rec601Luma(r, g, b);
        pixels[i] = clampChannel(gray + (r - gray) * scale);
        pixels[i + 1] = clampChannel(gray + (g - gray) * scale);
        pixels[i + 2] = clampChannel(gray + (b - gray) * scale);
    }
}

/**
 * Grey of Black and White: the smallest channel passes as is, the mid-minus-min difference
 * takes the secondary colour weight, the max-minus-mid difference the primary one. A grey
 * pixel is unchanged for any weights.
 */
export function blackWhiteGray(
    r: number,
    g: number,
    b: number,
    weights: Record<HueRange, number>
): number {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const mid = r + g + b - max - min;
    const primary = max === r ? weights.reds : max === g ? weights.greens : weights.blues;
    const secondary = min === b ? weights.yellows : min === r ? weights.cyans : weights.magentas;
    return min + ((mid - min) * secondary + (max - mid) * primary) / 100;
}

function applyBlackWhite(
    pixels: Uint8ClampedArray,
    weights: Record<HueRange, number>,
    tint: string | null
): void {
    let tintHue = 0;
    let tintSaturation = 0;
    if (tint) {
        const { r, g, b } = hexToRgb(tint);
        [tintHue, tintSaturation] = rgbToHsl01(r, g, b);
    }
    for (let i = 0; i < pixels.length; i += 4) {
        const gray = clampChannel(blackWhiteGray(pixels[i], pixels[i + 1], pixels[i + 2], weights));
        if (!tint) {
            pixels[i] = gray;
            pixels[i + 1] = gray;
            pixels[i + 2] = gray;
            continue;
        }
        const [r, g, b] = hslToRgb01(tintHue, tintSaturation, gray / 255);
        pixels[i] = r * 255;
        pixels[i + 1] = g * 255;
        pixels[i + 2] = b * 255;
    }
}

/**
 * Each channel is multiplied by the filter transmittance, blended with the source by
 * density. With luminance preserved, Rec. 601 luma is restored by shifting all channels.
 */
function applyPhotoFilter(
    pixels: Uint8ClampedArray,
    color: string,
    density: number,
    preserveLuminosity: boolean
): void {
    const filter = hexToRgb(color);
    const amount = density / 100;
    const red = 1 + (filter.r / 255 - 1) * amount;
    const green = 1 + (filter.g / 255 - 1) * amount;
    const blue = 1 + (filter.b / 255 - 1) * amount;
    for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        let nextR = r * red;
        let nextG = g * green;
        let nextB = b * blue;
        if (preserveLuminosity) {
            const delta = rec601Luma(r, g, b) - rec601Luma(nextR, nextG, nextB);
            nextR += delta;
            nextG += delta;
            nextB += delta;
        }
        pixels[i] = clampChannel(nextR);
        pixels[i + 1] = clampChannel(nextG);
        pixels[i + 2] = clampChannel(nextB);
    }
}

/** Nodes per edge of the look table cube; 17 is a common `.cube` size for previews. */
const LOOK_SIZE = 17;

/** S-curve around the midpoint; monotone for `amount` up to 1. */
function sCurve(value: number, amount: number): number {
    return value - (amount * Math.sin(2 * Math.PI * value)) / (2 * Math.PI);
}

function clamp01(value: number): number {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

function lerp(from: number, to: number, t: number): number {
    return from + (to - from) * t;
}

/** Looks are formulas, not files. A formula is baked into a node cube and sampled trilinearly. */
function lookColor(look: ColorLook, r: number, g: number, b: number): [number, number, number] {
    const gray = rec601Luma(r, g, b);
    switch (look) {
        case 'tealOrange': {
            const shadows = (1 - gray) ** 2;
            const highlights = gray ** 2;
            return [
                sCurve(clamp01(r - 0.12 * shadows + 0.12 * highlights), 0.4),
                sCurve(clamp01(g + 0.03 * shadows + 0.02 * highlights), 0.4),
                sCurve(clamp01(b + 0.12 * shadows - 0.14 * highlights), 0.4)
            ];
        }
        case 'bleachBypass':
            return [r, g, b].map((value) => sCurve(gray + (value - gray) * 0.4, 0.8)) as [
                number,
                number,
                number
            ];
        case 'warmFilm':
            return [
                sCurve(clamp01(0.03 + r * 1.04), 0.3),
                sCurve(clamp01(0.02 + g * 0.98), 0.3),
                sCurve(clamp01(0.04 + b * 0.84), 0.3)
            ];
        case 'moonlight': {
            const muted = [r, g, b].map((value) => gray + (value - gray) * 0.3);
            return [muted[0] * 0.7, muted[1] * 0.8, clamp01(0.04 + muted[2] * 0.95)];
        }
        case 'fadedFilm':
            return [r, g, b].map((value, channel) =>
                clamp01(0.08 + (gray + (value - gray) * 0.75) * 0.84 + (channel === 0 ? 0.02 : 0))
            ) as [number, number, number];
        case 'nightVision': {
            const level = sCurve(gray ** 0.8, 0.5);
            return [level * 0.25, level, level * 0.3];
        }
    }
}

const lookTables = new Map<ColorLook, Float32Array>();

export function lookTable(look: ColorLook): Float32Array {
    let table = lookTables.get(look);
    if (table) return table;
    table = new Float32Array(LOOK_SIZE ** 3 * 3);
    const last = LOOK_SIZE - 1;
    for (let bi = 0; bi < LOOK_SIZE; bi++) {
        for (let gi = 0; gi < LOOK_SIZE; gi++) {
            for (let ri = 0; ri < LOOK_SIZE; ri++) {
                const color = lookColor(look, ri / last, gi / last, bi / last);
                const at = ((bi * LOOK_SIZE + gi) * LOOK_SIZE + ri) * 3;
                table[at] = clamp01(color[0]) * 255;
                table[at + 1] = clamp01(color[1]) * 255;
                table[at + 2] = clamp01(color[2]) * 255;
            }
        }
    }
    lookTables.set(look, table);
    return table;
}

function applyColorLookup(pixels: Uint8ClampedArray, look: ColorLook, intensity: number): void {
    const table = lookTable(look);
    const amount = intensity / 100;
    const last = LOOK_SIZE - 1;
    const node = (ri: number, gi: number, bi: number): number =>
        ((bi * LOOK_SIZE + gi) * LOOK_SIZE + ri) * 3;
    for (let i = 0; i < pixels.length; i += 4) {
        const rf = (pixels[i] / 255) * last;
        const gf = (pixels[i + 1] / 255) * last;
        const bf = (pixels[i + 2] / 255) * last;
        const r0 = Math.min(last - 1, Math.floor(rf));
        const g0 = Math.min(last - 1, Math.floor(gf));
        const b0 = Math.min(last - 1, Math.floor(bf));
        const tr = rf - r0;
        const tg = gf - g0;
        const tb = bf - b0;
        for (let channel = 0; channel < 3; channel++) {
            const c00 = lerp(
                table[node(r0, g0, b0) + channel],
                table[node(r0 + 1, g0, b0) + channel],
                tr
            );
            const c10 = lerp(
                table[node(r0, g0 + 1, b0) + channel],
                table[node(r0 + 1, g0 + 1, b0) + channel],
                tr
            );
            const c01 = lerp(
                table[node(r0, g0, b0 + 1) + channel],
                table[node(r0 + 1, g0, b0 + 1) + channel],
                tr
            );
            const c11 = lerp(
                table[node(r0, g0 + 1, b0 + 1) + channel],
                table[node(r0 + 1, g0 + 1, b0 + 1) + channel],
                tr
            );
            const looked = lerp(lerp(c00, c10, tg), lerp(c01, c11, tg), tb);
            pixels[i + channel] = pixels[i + channel] + (looked - pixels[i + channel]) * amount;
        }
    }
}

/**
 * Share of the pixel in each selective-colour range: a colour range is weighted by the gap
 * between its channel and the adjacent one; whites and blacks by distance from the midpoint.
 */
export function selectiveWeights(r: number, g: number, b: number): Record<SelectiveRange, number> {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const mid = r + g + b - max - min;
    const top = max - mid;
    const bottom = mid - min;
    return {
        reds: max === r ? top : 0,
        greens: max === g && max !== r ? top : 0,
        blues: max === b && max !== r && max !== g ? top : 0,
        cyans: min === r ? bottom : 0,
        magentas: min === g && min !== r ? bottom : 0,
        yellows: min === b && min !== r && min !== g ? bottom : 0,
        whites: Math.max(0, min * 2 - 1),
        blacks: Math.max(0, 1 - max * 2),
        neutrals: Math.max(0, 1 - (Math.abs(max - 0.5) + Math.abs(min - 0.5)))
    };
}

const INKS = ['cyan', 'magenta', 'yellow'] as const;

/**
 * Edits CMY inks. A relative shift is a fraction of the ink already present (a channel with
 * no ink is unchanged); an absolute shift is added to it. Black ink applies to all channels alike.
 */
function applySelectiveColor(
    pixels: Uint8ClampedArray,
    method: 'relative' | 'absolute',
    ranges: Record<SelectiveRange, CmykShift>
): void {
    const active = SELECTIVE_RANGES.filter((range) => {
        const shift = ranges[range];
        return shift.cyan !== 0 || shift.magenta !== 0 || shift.yellow !== 0 || shift.black !== 0;
    });
    for (let i = 0; i < pixels.length; i += 4) {
        const weights = selectiveWeights(pixels[i] / 255, pixels[i + 1] / 255, pixels[i + 2] / 255);
        for (let channel = 0; channel < 3; channel++) {
            const ink = 1 - pixels[i + channel] / 255;
            let next = ink;
            for (const range of active) {
                const weight = weights[range];
                if (weight <= 0) continue;
                const shift = ranges[range];
                const amount = shift[INKS[channel]] / 100;
                const black = shift.black / 100;
                const changed =
                    method === 'relative' ? ink * (1 + amount) * (1 + black) : ink + amount + black;
                next += (changed - ink) * weight;
            }
            pixels[i + channel] = (1 - clamp01(next)) * 255;
        }
    }
}

/**
 * Red, green and blue tables for corrections fully expressed by them, `null` otherwise.
 * The GPU compositor uses the same tables so the screen matches the exported file.
 */
export function channelLuts(adjustment: Adjustment): Uint8ClampedArray[] | null {
    switch (adjustment.kind) {
        case 'brightnessContrast': {
            // Brightness is clamped to the channel range before contrast, or the bright end drifts.
            const offset = adjustment.brightness * 2.55;
            const contrast = Math.min(258, Math.max(-255, adjustment.contrast));
            const factor = (259 * (contrast + 255)) / (255 * (259 - contrast));
            return sameLuts(
                lutFrom((value) => factor * (clampChannel(value + offset) - 128) + 128)
            );
        }
        case 'levels': {
            const { channels } = adjustment;
            return perChannelLuts((key) => levelsLut(channels[key]));
        }
        case 'curves': {
            const { channels } = adjustment;
            return perChannelLuts((key) => curveLut(channels[key]));
        }
        case 'posterize': {
            const steps = Math.max(2, Math.min(255, Math.round(adjustment.levels)));
            return sameLuts(
                lutFrom((value) => Math.round((value * (steps - 1)) / 255) * (255 / (steps - 1)))
            );
        }
        case 'exposure': {
            const { exposure, offset, gamma } = adjustment;
            return sameLuts(exposureLut(exposure, offset, gamma));
        }
        case 'invert':
            return sameLuts(lutFrom((value) => 255 - value));
        default:
            return null;
    }
}

/** Modifies pixels in place. A neutral correction changes nothing. */
export function applyAdjustment(pixels: Uint8ClampedArray, adjustment: Adjustment): void {
    if (isNeutral(adjustment)) return;
    const luts = channelLuts(adjustment);
    if (luts) {
        applyChannelLuts(pixels, luts);
        return;
    }

    switch (adjustment.kind) {
        case 'hueSaturation':
            applyHueSaturation(pixels, adjustment);
            return;
        case 'colorBalance':
            applyColorBalance(
                pixels,
                adjustment.shadows,
                adjustment.midtones,
                adjustment.highlights,
                adjustment.preserveLuminosity
            );
            return;
        case 'channelMixer':
            applyChannelMixer(
                pixels,
                adjustment.red,
                adjustment.green,
                adjustment.blue,
                adjustment.monochrome
            );
            return;
        case 'gradientMap':
            applyGradientMap(pixels, adjustment.stops);
            return;
        case 'threshold':
            applyPerPixelGray(pixels, (r, g, b) =>
                rec601Luma(r, g, b) >= adjustment.level ? 255 : 0
            );
            return;
        case 'desaturate':
            applyPerPixelGray(pixels, rec601Luma);
            return;
        case 'vibrance':
            applyVibrance(pixels, adjustment.vibrance, adjustment.saturation);
            return;
        case 'blackWhite':
            applyBlackWhite(
                pixels,
                adjustment.weights,
                adjustment.tint ? adjustment.tintColor : null
            );
            return;
        case 'photoFilter':
            applyPhotoFilter(
                pixels,
                adjustment.color,
                adjustment.density,
                adjustment.preserveLuminosity
            );
            return;
        case 'colorLookup':
            applyColorLookup(pixels, adjustment.look, adjustment.intensity);
            return;
        case 'selectiveColor':
            applySelectiveColor(pixels, adjustment.method, adjustment.ranges);
            return;
    }
}
