import { describe, it, expect } from 'vitest';
import { colorFieldValues, editColorField } from './colorFields';

describe('color picker fields', () => {
    it('show hue in degrees, saturation and brightness in percent', () => {
        expect(colorFieldValues('#ff8000', null)).toEqual({
            hue: 30,
            saturation: 100,
            brightness: 100,
            red: 255,
            green: 128,
            blue: 0
        });
    });

    it('editing one HSB coordinate leaves the other two', () => {
        const { hex } = editColorField('#ff0000', null, 'brightness', 50);

        expect(colorFieldValues(hex, null)).toMatchObject({
            hue: 0,
            saturation: 100,
            brightness: 50
        });
    });

    it('raising the saturation of gray goes to the remembered hue, not to red', () => {
        const gray = editColorField('#336699', null, 'saturation', 0);
        const back = editColorField(gray.hex, gray.hue, 'saturation', 50);

        expect(colorFieldValues(back.hex, back.hue).hue).toBe(210);
    });

    it('the hue of gray is remembered although the color does not change', () => {
        const edited = editColorField('#808080', null, 'hue', 120);

        expect(edited.hex).toBe('#808080');
        expect(edited.hue).toBe(120);
    });

    it('a value outside the field range is clamped to the edge', () => {
        expect(editColorField('#000000', null, 'red', 300).hex).toBe('#ff0000');
        expect(editColorField('#ffffff', null, 'brightness', -5).hex).toBe('#000000');
    });
});
