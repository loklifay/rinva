import { describe, it, expect } from 'vitest';
import { pixelReadout } from './infoReadout';

describe('pixel color in the "Info" panel', () => {
    it('shows channels, hue, saturation, brightness and opacity in percent', () => {
        expect(pixelReadout([255, 128, 0, 128])).toEqual({
            hex: '#ff8000',
            fields: {
                hue: 30,
                saturation: 100,
                brightness: 100,
                red: 255,
                green: 128,
                blue: 0
            },
            alpha: 50
        });
    });
});
