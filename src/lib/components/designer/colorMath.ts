/**
 * Channel arithmetic for pixel processing: sRGB ↔ linear light conversions, luminance and
 * channel clamping. The sRGB transfer functions and the RGB ↔ HSL core shared with the viewer
 * live in `services/color.ts`.
 */

export { linearToSrgb, srgbToLinear } from '#lib/services/color.js';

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
