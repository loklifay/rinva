/**
 * Color conversions and WCAG contrast. `luminance` in `utils.ts` uses Rec.601 and does
 * not fit WCAG thresholds; this module uses relative luminance in linear space.
 */
import { hexToRgb, rgbToHex, type Rgb } from '#lib/utils.js';

export interface Hsv {
    /** Hue, 0 to 360. */
    h: number;
    /** Saturation, 0 to 1. */
    s: number;
    /** Value, 0 to 1. */
    v: number;
}

export interface Oklch {
    /** Lightness, 0 to 1. */
    l: number;
    /** Chroma, 0 to about 0.4. */
    c: number;
    /** Hue, 0 to 360. */
    h: number;
}

export function clamp01(value: number): number {
    return Math.max(0, Math.min(1, value));
}

export function rgbToHsv({ r, g, b }: Rgb): Hsv {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;

    let h = 0;
    if (d !== 0) {
        if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
        else if (max === gn) h = ((bn - rn) / d + 2) / 6;
        else h = ((rn - gn) / d + 4) / 6;
    }

    return { h: h * 360, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToRgb({ h, s, v }: Hsv): Rgb {
    const hue = ((h % 360) + 360) % 360;
    const c = v * s;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = v - c;

    let r = 0;
    let g = 0;
    let b = 0;
    if (hue < 60) [r, g] = [c, x];
    else if (hue < 120) [r, g] = [x, c];
    else if (hue < 180) [g, b] = [c, x];
    else if (hue < 240) [g, b] = [x, c];
    else if (hue < 300) [r, b] = [x, c];
    else [r, b] = [c, x];

    return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

/*
 * Unrounded RGB/HSL core; each consumer rounds. Changing the formulas would change the
 * color that an existing setting produces.
 */

/** RGB (channels 0..255) to HSL, all three as fractions 0..1. */
export function rgbToHsl01(r: number, g: number, b: number): [number, number, number] {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];

    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h: number;
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
    return [h, s, l];
}

/** One channel of the HSL to RGB conversion; `t` is the hue fraction 0..1 offset for the channel. */
function hueToRgb(p: number, q: number, t: number): number {
    let shifted = t;
    if (shifted < 0) shifted += 1;
    if (shifted > 1) shifted -= 1;
    if (shifted < 1 / 6) return p + (q - p) * 6 * shifted;
    if (shifted < 1 / 2) return q;
    if (shifted < 2 / 3) return p + (q - p) * (2 / 3 - shifted) * 6;
    return p;
}

/** HSL to RGB; all values are fractions 0..1. */
export function hslToRgb01(h: number, s: number, l: number): [number, number, number] {
    if (s === 0) return [l, l, l];
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [hueToRgb(p, q, h + 1 / 3), hueToRgb(p, q, h), hueToRgb(p, q, h - 1 / 3)];
}

export function hexToHsv(hex: string): Hsv {
    return rgbToHsv(hexToRgb(hex));
}

export function hsvToHex(hsv: Hsv): string {
    return rgbToHex(hsvToRgb(hsv));
}

/** Below this, hue can no longer be recovered from the color. */
const ACHROMATIC = 1e-6;

/**
 * HSV of a color, using the remembered `hue` for gray and black, whose hue is undefined.
 * This keeps the hue slider from jumping to red.
 */
export function hsvKeepingHue(hex: string, hue: number | null): Hsv {
    const fromValue = hexToHsv(hex);
    const achromatic = fromValue.s < ACHROMATIC || fromValue.v < ACHROMATIC;
    return { ...fromValue, h: achromatic ? (hue ?? fromValue.h) : fromValue.h };
}

/** sRGB channel fraction to linear light (IEC 61966-2-1), unclamped. */
export function srgbToLinear(channel: number): number {
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

/** Linear light to an sRGB fraction, unclamped: the power segment continues above one. */
export function linearToSrgb(channel: number): number {
    return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

/** WCAG 2.1 relative luminance, 0..1. */
export function relativeLuminance({ r, g, b }: Rgb): number {
    return (
        0.2126 * srgbToLinear(r / 255) +
        0.7152 * srgbToLinear(g / 255) +
        0.0722 * srgbToLinear(b / 255)
    );
}

/** WCAG 2.1 contrast ratio of two colors, from 1:1 to 21:1. */
export function contrastRatio(a: string, b: string): number {
    const la = relativeLuminance(hexToRgb(a));
    const lb = relativeLuminance(hexToRgb(b));
    const [hi, lo] = la > lb ? [la, lb] : [lb, la];
    return (hi + 0.05) / (lo + 0.05);
}

/** sRGB/OKLab matrices from Björn Ottosson, "A perceptual color space for image processing". */
function linearToOklab(r: number, g: number, b: number): { l: number; a: number; b: number } {
    const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
    const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
    const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

    const l_ = Math.cbrt(l);
    const m_ = Math.cbrt(m);
    const s_ = Math.cbrt(s);

    return {
        l: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
        a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
        b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
    };
}

function oklabToLinear(l: number, a: number, b: number): { r: number; g: number; b: number } {
    const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = l - 0.0894841775 * a - 1.291485548 * b;

    const lc = l_ * l_ * l_;
    const mc = m_ * m_ * m_;
    const sc = s_ * s_ * s_;

    return {
        r: 4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
        g: -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
        b: -0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc
    };
}

export function hexToOklch(hex: string): Oklch {
    const { r, g, b } = hexToRgb(hex);
    const lab = linearToOklab(srgbToLinear(r / 255), srgbToLinear(g / 255), srgbToLinear(b / 255));
    const c = Math.hypot(lab.a, lab.b);
    const h = c < 1e-6 ? 0 : (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
    return { l: lab.l, c, h: (h + 360) % 360 };
}

/** Whether the linear channels fit the sRGB range, with a margin for rounding. */
function inGamut({ r, g, b }: { r: number; g: number; b: number }): boolean {
    const EPS = 1e-4;
    return [r, g, b].every((channel) => channel >= -EPS && channel <= 1 + EPS);
}

/**
 * OKLCH to `#rrggbb`. A color outside the sRGB gamut loses chroma; per-channel
 * clipping would shift the hue.
 */
export function oklchToHex({ l, c, h }: Oklch): string {
    const rad = (h * Math.PI) / 180;

    const at = (chroma: number) => oklabToLinear(l, chroma * Math.cos(rad), chroma * Math.sin(rad));

    let chroma = c;
    if (!inGamut(at(chroma))) {
        let lo = 0;
        let hi = c;
        for (let i = 0; i < 24; i += 1) {
            const mid = (lo + hi) / 2;
            if (inGamut(at(mid))) lo = mid;
            else hi = mid;
        }
        chroma = lo;
    }

    const linear = at(chroma);
    return rgbToHex({
        r: linearToSrgb(clamp01(linear.r)) * 255,
        g: linearToSrgb(clamp01(linear.g)) * 255,
        b: linearToSrgb(clamp01(linear.b)) * 255
    });
}
