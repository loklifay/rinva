import { rgbToHex } from '#lib/utils.js';
import { rgbToHsl01, rgbToHsv } from '#lib/services/color.js';
import type { ColorData } from './colorTracking.svelte';

export interface ColorValue {
    label: string;
    value: string;
}

/** Uppercase `#RRGGBB`, as editors write it. */
export function colorHex(color: ColorData): string {
    return rgbToHex(color).toUpperCase();
}

export function colorRgba(color: ColorData): string {
    return `rgba(${color.r}, ${color.g}, ${color.b}, ${(color.a / 255).toFixed(2)})`;
}

function percent(channel: number): string {
    return ((channel / 255) * 100).toFixed(1);
}

/** Whole hue degrees; 359.6 rounds to 0, not 360. */
function degrees(hue: number): number {
    return Math.round(hue) % 360;
}

function rounded(fraction: number): number {
    return Math.round(fraction * 100);
}

function cmyk({ r, g, b }: ColorData): string {
    const k = 1 - Math.max(r, g, b) / 255;
    if (k === 1) return 'cmyk(0%, 0%, 0%, 100%)';
    const ink = (channel: number) => Math.round(((1 - channel / 255 - k) / (1 - k)) * 100);
    return `cmyk(${ink(r)}%, ${ink(g)}%, ${ink(b)}%, ${Math.round(k * 100)}%)`;
}

/** The pixel in every panel format, each as a label and the string shown and copied. */
export function colorValues(color: ColorData): ColorValue[] {
    const { r, g, b, a } = color;
    const alpha = (a / 255).toFixed(2);
    const [hue, saturation, lightness] = rgbToHsl01(r, g, b);
    const hsl = `${degrees(hue * 360)}, ${rounded(saturation)}%, ${rounded(lightness)}%`;
    const hsv = rgbToHsv(color);
    const hex = colorHex(color);
    const rgbPercent = `${percent(r)}%, ${percent(g)}%, ${percent(b)}%`;

    return [
        { label: 'HEX', value: hex },
        { label: 'HEX (A)', value: `${hex}${a.toString(16).padStart(2, '0').toUpperCase()}` },
        { label: 'RGB', value: `rgb(${r}, ${g}, ${b})` },
        { label: 'RGBA', value: colorRgba(color) },
        { label: 'RGB %', value: `rgb(${rgbPercent})` },
        { label: 'RGBA %', value: `rgba(${rgbPercent}, ${((a / 255) * 100).toFixed(1)}%)` },
        { label: 'HSL', value: `hsl(${hsl})` },
        { label: 'HSLA', value: `hsla(${hsl}, ${alpha})` },
        {
            label: 'HSB/HSV',
            value: `hsb(${degrees(hsv.h)}, ${rounded(hsv.s)}%, ${rounded(hsv.v)}%)`
        },
        { label: 'CMYK', value: cmyk(color) }
    ];
}
