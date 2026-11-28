/**
 * Channel arithmetic for pixel processing: sRGB ↔ linear light conversions, luminance and
 * channel clamping. The RGB ↔ HSL core shared with the viewer lives in `services/color.ts`.
 */

/**
 * Perceived luminance per Rec. 601, as used by Photoshop's desaturate, in channel scale. The
 * caller rounds or divides by 255.
 */
export function rec601Luma(r: number, g: number, b: number): number {
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** Channel clamped to 0–255 without rounding; `Uint8ClampedArray` rounds on write. */
export function clampChannel(value: number): number {
    return value < 0 ? 0 : value > 255 ? 255 : value;
}

/** sRGB channel fraction to linear light (IEC 61966-2-1). */
export function srgbToLinear(value: number): number {
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Linear light to an sRGB fraction; the power segment continues above one. */
export function linearToSrgb(value: number): number {
    return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}
