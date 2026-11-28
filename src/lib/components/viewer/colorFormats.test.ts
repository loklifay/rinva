import { describe, it, expect } from 'vitest';
import { colorValues } from './colorFormats';

function valuesOf(r: number, g: number, b: number, a = 255): Record<string, string> {
    return Object.fromEntries(
        colorValues({ r, g, b, a }).map(({ label, value }) => [label, value])
    );
}

describe('color formats in the eyedropper panel', () => {
    it('gray: no hue or saturation, CMYK has only black', () => {
        expect(valuesOf(128, 128, 128)).toEqual({
            HEX: '#808080',
            'HEX (A)': '#808080FF',
            RGB: 'rgb(128, 128, 128)',
            RGBA: 'rgba(128, 128, 128, 1.00)',
            'RGB %': 'rgb(50.2%, 50.2%, 50.2%)',
            'RGBA %': 'rgba(50.2%, 50.2%, 50.2%, 100.0%)',
            HSL: 'hsl(0, 0%, 50%)',
            HSLA: 'hsla(0, 0%, 50%, 1.00)',
            'HSB/HSV': 'hsb(0, 0%, 50%)',
            CMYK: 'cmyk(0%, 0%, 0%, 50%)'
        });
    });

    it('a nearly red hue rounds to 0°, not 360°', () => {
        const values = valuesOf(255, 0, 1);

        expect(values.HSL).toBe('hsl(0, 100%, 50%)');
        expect(values['HSB/HSV']).toBe('hsb(0, 100%, 100%)');
    });

    it('the alpha of a semi-transparent pixel goes into each format with its own precision', () => {
        const values = valuesOf(255, 0, 0, 128);

        expect(values['HEX (A)']).toBe('#FF000080');
        expect(values.RGBA).toBe('rgba(255, 0, 0, 0.50)');
        expect(values['RGBA %']).toBe('rgba(100.0%, 0.0%, 0.0%, 50.2%)');
        expect(values.HSLA).toBe('hsla(0, 100%, 50%, 0.50)');
    });
});
