import { hsvToHex } from '#lib/services/color.js';
import { hexToRgb, rgbToHex } from '#lib/utils.js';
import { applyAdjustment } from './apply';
import {
    HUE_RANGE_CENTERS,
    type Adjustment,
    type CmykShift,
    type ColorBalanceShift,
    type HueRange
} from './types';

/** Computed colour scales of correction sliders, as CSS backgrounds from `min` to `max`. */

const BLACK = '#000000';
const WHITE = '#ffffff';
const GRAY = '#808080';
const GRAY_CLEAR = 'rgba(128, 128, 128, 0)';

/** Hue step between rainbow stops; at 30 degrees the transitions look even. */
const HUE_STEP = 30;

/** Pure colour of `hue` in degrees. */
export function hueColor(hue: number): string {
    return hsvToHex({ h: hue, s: 1, v: 1 });
}

function gradient(colors: readonly string[]): string {
    return `linear-gradient(to right, ${colors.join(', ')})`;
}

/** Hue shift from -180 to +180 degrees: each value shows the colour `center` turns into. */
export function hueScale(center = 0): string {
    const colors: string[] = [];
    for (let shift = -180; shift <= 180; shift += HUE_STEP) colors.push(hueColor(center + shift));
    return gradient(colors);
}

/** Grey to the pure hue colour; without a hue, grey to all colours. */
export function saturationScale(hue: number | null = null): string {
    if (hue === null) return `${gradient([GRAY, GRAY_CLEAR])}, ${hueScale()}`;
    return gradient([GRAY, hueColor(hue)]);
}

/** Black through the pure hue colour to white; without a hue, black to white. */
export function lightnessScale(hue: number | null = null): string {
    return hue === null ? toneScale() : gradient([BLACK, hueColor(hue), WHITE]);
}

/** Dark to light, for brightness, exposure, gamma and levels points. */
export function toneScale(): string {
    return gradient([BLACK, WHITE]);
}

/** Colour balance: from the left label colour to the right one (cyan to red). */
export function balanceScale(field: keyof ColorBalanceShift): string {
    const [from, to] = { redCyan: [180, 0], greenMagenta: [300, 120], blueYellow: [60, 240] }[
        field
    ];
    return gradient([hueColor(from), hueColor(to)]);
}

/** Selective colour ink: from removed (the complementary colour) to added. */
export function inkScale(ink: keyof CmykShift): string {
    if (ink === 'black') return gradient([WHITE, BLACK]);
    const hue = { cyan: 180, magenta: 300, yellow: 60 }[ink];
    return gradient([hueColor(hue + 180), hueColor(hue)]);
}

/** Share of a source channel in the mixer: black to the pure channel colour. */
export function channelScale(channel: 'red' | 'green' | 'blue'): string {
    return gradient([BLACK, hueColor({ red: 0, green: 120, blue: 240 }[channel])]);
}

/** Photo filter density: neutral to the filter colour. */
export function filterScale(color: string): string {
    return gradient([GRAY, color]);
}

/** Camera Raw white balance: cool to warm. */
export function temperatureScale(): string {
    return gradient([hueColor(215), WHITE, hueColor(48)]);
}

/** Camera Raw tint: green to magenta. */
export function tintScale(): string {
    return gradient([hueColor(120), WHITE, hueColor(300)]);
}

/** Range swatch fill; master shows the whole hue circle. */
export function rangeSwatch(range: HueRange | 'master'): string {
    if (range !== 'master') return hueColor(HUE_RANGE_CENTERS[range]);
    const colors: string[] = [];
    for (let hue = 0; hue <= 360; hue += HUE_STEP) colors.push(hueColor(hue));
    return `conic-gradient(${colors.join(', ')})`;
}

/**
 * Before/After bars of hue and saturation: the hue circle as is and passed through the
 * correction itself, with the same arithmetic as flattening.
 */
export function hueBars(adjustment: Adjustment): { before: string; after: string } {
    const hues: number[] = [];
    for (let hue = 0; hue <= 360; hue += HUE_STEP / 2) hues.push(hue);
    const pixels = new Uint8ClampedArray(hues.length * 4);
    hues.forEach((hue, index) => {
        const { r, g, b } = hexToRgb(hueColor(hue));
        pixels.set([r, g, b, 255], index * 4);
    });
    const before = hues.map((_, index) => colorAt(pixels, index));
    applyAdjustment(pixels, adjustment);
    return {
        before: gradient(before),
        after: gradient(hues.map((_, index) => colorAt(pixels, index)))
    };
}

function colorAt(pixels: Uint8ClampedArray, index: number): string {
    return rgbToHex({ r: pixels[index * 4], g: pixels[index * 4 + 1], b: pixels[index * 4 + 2] });
}
