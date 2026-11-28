import { describe, it, expect } from 'vitest';
import { hexToRgb } from '#lib/utils.js';
import { hueBars, hueScale, lightnessScale, saturationScale } from './scales';
import { defaultAdjustment, neutralHueRanges, type Adjustment } from './types';

/** Scale stop colours in order. */
function stops(scale: string): string[] {
    return scale.match(/#[0-9a-f]{6}/g) ?? [];
}

describe('slider scales', () => {
    it('the hue scale is centered on the range hue', () => {
        const reds = stops(hueScale(0));
        const blues = stops(hueScale(240));

        expect(reds[6]).toBe('#ff0000');
        expect(reds[0]).toBe('#00ffff');
        expect(blues[6]).toBe('#0000ff');
    });

    it('saturation and lightness are tinted with the range hue', () => {
        expect(stops(saturationScale(120))).toEqual(['#808080', '#00ff00']);
        expect(stops(lightnessScale(60))).toEqual(['#000000', '#ffff00', '#ffffff']);
    });

    it('the "After" strip shows pure colors passed through the correction', () => {
        const neutral = hueBars(defaultAdjustment('hueSaturation'));
        expect(neutral.after).toBe(neutral.before);

        const reds: Adjustment = {
            kind: 'hueSaturation',
            hue: 0,
            saturation: 0,
            lightness: 0,
            colorize: false,
            ranges: { ...neutralHueRanges(), reds: { ...neutralHueRanges().reds, lightness: -100 } }
        };
        const shifted = stops(hueBars(reds).after);
        expect(shifted[0]).toBe('#000000');
        expect(hexToRgb(shifted[12])).toEqual({ r: 0, g: 255, b: 255 });
    });
});
