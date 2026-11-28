import { rgbToHex } from '#lib/utils.js';
import { colorFieldValues, type ColorField } from './colorFields';

/** A pixel color as the Info panel shows it. */
export interface PixelReadout {
    hex: string;
    fields: Record<ColorField, number>;
    /** Opacity in percent. */
    alpha: number;
}

/** An RGBA pixel in color-picker field units: hue in degrees, S and B in percent. */
export function pixelReadout(rgba: ArrayLike<number>): PixelReadout {
    const hex = rgbToHex({ r: rgba[0], g: rgba[1], b: rgba[2] });
    return {
        hex,
        fields: colorFieldValues(hex, null),
        alpha: Math.round((rgba[3] / 255) * 100)
    };
}
