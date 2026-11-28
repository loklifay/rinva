import { describe, it, expect } from 'vitest';
import { hexToHsv, hsvKeepingHue, hsvToHex } from './color';

describe('HSB and RGB', () => {
    it('square corners: white, black and the pure hue', () => {
        expect(hsvToHex({ h: 210, s: 0, v: 1 })).toBe('#ffffff');
        expect(hsvToHex({ h: 210, s: 1, v: 0 })).toBe('#000000');
        expect(hsvToHex({ h: 120, s: 1, v: 1 })).toBe('#00ff00');
    });

    it('a color survives a round trip', () => {
        for (const hex of ['#ff8000', '#123456', '#7f7f7f', '#00ffff', '#c0ffee']) {
            expect(hsvToHex(hexToHsv(hex))).toBe(hex);
        }
    });
});

describe('remembered hue', () => {
    it('gray and black take the remembered hue', () => {
        expect(hsvKeepingHue('#808080', 200).h).toBe(200);
        expect(hsvKeepingHue('#000000', 45).h).toBe(45);
    });

    it('a chromatic color keeps its own hue', () => {
        expect(hsvKeepingHue('#ff0000', 200).h).toBe(0);
    });

    it('without a remembered hue gray takes the hue from the color', () => {
        expect(hsvKeepingHue('#808080', null).h).toBe(0);
    });
});
