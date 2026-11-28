import type { Rgb } from '../colorRange';
import { rgbToHsl01 } from '#lib/services/color.js';
import {
    addHueToBounds,
    centerHueBounds,
    hueBoundsWeight,
    subtractHueFromBounds
} from './hueBounds';
import { nearestHueRange, type HueBounds, type HueRange, type HueRangeSettings } from './types';

/** Hue/Saturation eyedroppers: set, add, subtract. */
export type HuePick = 'set' | 'add' | 'subtract';

/** Hue of a sample in degrees; grey has no hue and yields `null`. */
export function sampledHue(color: Rgb | null): number | null {
    if (!color) return null;
    const [hue, saturation] = rgbToHsl01(color.r, color.g, color.b);
    return saturation > 0 ? hue * 360 : null;
}

/**
 * Range and bounds an eyedropper produces for a sampled `hue`. Master has no bounds, so Set
 * picks the range with the nearest midpoint, and Add and Subtract return `null`.
 */
export function pickHueBounds(
    ranges: Readonly<Record<HueRange, HueRangeSettings>>,
    selected: HueRange | 'master',
    hue: number,
    pick: HuePick
): { range: HueRange; bounds: HueBounds } | null {
    if (selected === 'master' && pick !== 'set') return null;
    const range = selected === 'master' ? nearestHueRange(hue) : selected;
    const bounds = ranges[range].bounds;
    switch (pick) {
        case 'set':
            return { range, bounds: centerHueBounds(bounds, hue) };
        case 'add':
            return { range, bounds: addHueToBounds(bounds, hue) };
        case 'subtract':
            return { range, bounds: subtractHueFromBounds(bounds, hue) };
    }
}

/** Range edited by an on-image drag: the selected one if the sample is in it, else the nearest. */
export function onImageRange(
    ranges: Readonly<Record<HueRange, HueRangeSettings>>,
    selected: HueRange | 'master',
    hue: number
): HueRange {
    return selected !== 'master' && hueBoundsWeight(hue, ranges[selected].bounds) > 0
        ? selected
        : nearestHueRange(hue);
}
