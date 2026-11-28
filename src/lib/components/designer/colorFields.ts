import { hsvKeepingHue, hsvToHex } from '#lib/services/color.js';
import { hexToRgb, rgbToHex } from '#lib/utils.js';

/** Numeric colour picker fields: hue, saturation, brightness and RGB channels. */
export type ColorField = 'hue' | 'saturation' | 'brightness' | 'red' | 'green' | 'blue';

export const HSB_FIELDS: readonly ColorField[] = ['hue', 'saturation', 'brightness'];
export const RGB_FIELDS: readonly ColorField[] = ['red', 'green', 'blue'];

/** Hue in degrees, saturation and brightness in percent, channels in 0…255. */
export const COLOR_FIELD_MAX: Record<ColorField, number> = {
    hue: 359,
    saturation: 100,
    brightness: 100,
    red: 255,
    green: 255,
    blue: 255
};

/** Field values as displayed: integers in the field's unit. */
export function colorFieldValues(hex: string, hue: number | null): Record<ColorField, number> {
    const hsv = hsvKeepingHue(hex, hue);
    const { r, g, b } = hexToRgb(hex);
    return {
        hue: Math.round(hsv.h) % 360,
        saturation: Math.round(hsv.s * 100),
        brightness: Math.round(hsv.v * 100),
        red: r,
        green: g,
        blue: b
    };
}

/**
 * Colour after editing one field, and the hue to remember. HSB edits use the remembered hue,
 * so saturating a gray restores it; an RGB edit that yields gray keeps it.
 */
export function editColorField(
    hex: string,
    hue: number | null,
    field: ColorField,
    value: number
): { hex: string; hue: number } {
    const amount = Math.max(0, Math.min(COLOR_FIELD_MAX[field], Math.round(value)));
    const hsv = hsvKeepingHue(hex, hue);
    let next: string;
    if (field === 'hue') next = hsvToHex({ ...hsv, h: amount });
    else if (field === 'saturation') next = hsvToHex({ ...hsv, s: amount / 100 });
    else if (field === 'brightness') next = hsvToHex({ ...hsv, v: amount / 100 });
    else {
        const rgb = hexToRgb(hex);
        const channel = field === 'red' ? 'r' : field === 'green' ? 'g' : 'b';
        next = rgbToHex({ ...rgb, [channel]: amount });
    }
    const keptHue = field === 'hue' ? amount : hsv.h;
    return { hex: next, hue: hsvKeepingHue(next, keptHue).h };
}
