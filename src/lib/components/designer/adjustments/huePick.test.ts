import { describe, it, expect } from 'vitest';
import { onImageRange, pickHueBounds, sampledHue } from './huePick';
import { neutralHueRanges } from './types';

describe('hue and saturation eyedroppers', () => {
    const ranges = neutralHueRanges();

    it('a gray sample has no hue', () => {
        expect(sampledHue({ r: 90, g: 90, b: 90 })).toBeNull();
        expect(sampledHue(null)).toBeNull();
        expect(sampledHue({ r: 255, g: 128, b: 0 })).toBeCloseTo(30.1, 1);
    });

    it('"Pick color" on "All" switches to the nearest range and places it on the sample', () => {
        expect(pickHueBounds(ranges, 'master', 70, 'set')).toEqual({
            range: 'yellows',
            bounds: [25, 55, 85, 115]
        });
    });

    it('on a selected range "Pick color" moves it, even to a foreign hue', () => {
        expect(pickHueBounds(ranges, 'reds', 70, 'set')).toEqual({
            range: 'reds',
            bounds: [25, 55, 85, 115]
        });
    });

    it('on "All" there is nothing to add to or subtract from', () => {
        expect(pickHueBounds(ranges, 'master', 70, 'add')).toBeNull();
        expect(pickHueBounds(ranges, 'master', 70, 'subtract')).toBeNull();
        expect(pickHueBounds(ranges, 'greens', 160, 'add')).toEqual({
            range: 'greens',
            bounds: [75, 105, 160, 190]
        });
    });

    it('an edit on the image stays in the range if the sample fell into it, otherwise it takes the nearest one', () => {
        expect(onImageRange(ranges, 'reds', 40)).toBe('reds');
        expect(onImageRange(ranges, 'reds', 200)).toBe('cyans');
        expect(onImageRange(ranges, 'master', 230)).toBe('blues');
    });
});
