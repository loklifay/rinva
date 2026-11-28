import { describe, it, expect } from 'vitest';
import { colorHudHex, openColorHud, pickColorHud } from './colorHud';

describe('color picker popup', () => {
    it('opening and releasing in place leave the color unchanged', () => {
        const hud = openColorHud(200, 150, '#3366cc');

        expect(colorHudHex(pickColorHud(hud, 200, 150)).toLowerCase()).toBe('#3366cc');
    });

    it('inside the square saturation grows to the right and brightness grows upward', () => {
        const hud = openColorHud(200, 150, '#808080');

        const moved = pickColorHud(hud, 220, 130);

        expect(moved.hsv.s).toBeGreaterThan(hud.hsv.s);
        expect(moved.hsv.v).toBeGreaterThan(hud.hsv.v);
        expect(moved.hsv.h).toBe(hud.hsv.h);
    });

    it('the square edge clamps saturation and brightness to their limits', () => {
        const hud = openColorHud(200, 150, '#808080');

        const corner = pickColorHud(hud, hud.x + 50, hud.y - 50);

        expect(corner.hsv.s).toBe(1);
        expect(corner.hsv.v).toBe(1);
    });

    /// Hue counts clockwise from the ring's right-hand point, like the canvas conic gradient.
    it('the ring sets the hue by angle and leaves saturation and brightness alone', () => {
        const hud = openColorHud(200, 150, '#cc3333');

        const below = pickColorHud(hud, hud.x, hud.y + 82);

        expect(below.hsv.h).toBeCloseTo(90, 6);
        expect(below.hsv.s).toBeCloseTo(hud.hsv.s, 6);
        expect(below.hsv.v).toBeCloseTo(hud.hsv.v, 6);
    });

    it('beyond the ring the hue keeps being picked', () => {
        const hud = openColorHud(200, 150, '#cc3333');

        const far = pickColorHud(hud, hud.x - 300, hud.y);

        expect(far.hsv.h).toBeCloseTo(180, 6);
    });

    it('after the hue is picked the square works within it', () => {
        const hud = openColorHud(200, 150, '#cc3333');

        const hue = pickColorHud(hud, hud.x, hud.y + 82);
        const back = pickColorHud(hue, hud.x + 48, hud.y - 48);

        expect(colorHudHex(back).toLowerCase()).toBe('#80ff00');
    });
});
