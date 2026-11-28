import { describe, it, expect } from 'vitest';
import { parsePropertyValue, snapToRange, steppedByKey, steppedByWheel } from './propertySlider';

describe('numeric field of a parameter slider', () => {
    it('understands a comma and a plus sign, and keeps the step and limits', () => {
        const gamma = { min: 0.1, max: 4, step: 0.01 };

        expect(parsePropertyValue('1,25', gamma)).toBe(1.25);
        expect(parsePropertyValue('+2.004', gamma)).toBe(2);
        expect(parsePropertyValue('9', gamma)).toBe(4);
        expect(parsePropertyValue('-3', { min: -100, max: 100, step: 1 })).toBe(-3);
    });

    it('step increments are counted from the lower limit, not from zero', () => {
        expect(snapToRange(4, { min: 1, max: 9, step: 2 })).toBe(5);
        expect(snapToRange(0.1 * 3, { min: 0, max: 1, step: 0.1 })).toBe(0.3);
    });

    it('keys: arrows move by one step, with Shift by ten, and page keys by a tenth of the range', () => {
        const percent = { min: 0, max: 100, step: 1 };

        expect(steppedByKey(50, 'ArrowUp', false, percent)).toBe(51);
        expect(steppedByKey(50, 'ArrowLeft', true, percent)).toBe(40);
        expect(steppedByKey(50, 'PageUp', false, percent)).toBe(60);
        expect(steppedByKey(95, 'PageUp', false, percent)).toBe(100);
        expect(steppedByKey(50, 'Home', false, percent)).toBe(0);
        expect(steppedByKey(50, 'End', true, percent)).toBe(100);
        expect(steppedByKey(50, 'Enter', false, percent)).toBeNull();
    });

    it('a page of a fractional range is not shorter than the step and stays on its increments', () => {
        const gamma = { min: 0.1, max: 4, step: 0.01 };
        const coarse = { min: 0, max: 1, step: 0.3 };

        expect(steppedByKey(1, 'PageUp', false, gamma)).toBe(1.39);
        expect(steppedByKey(0.3, 'PageDown', false, coarse)).toBe(0);
    });

    it('wheel: up increases, down decreases, and Shift multiplies the step by ten', () => {
        const percent = { min: 0, max: 100, step: 1 };

        expect(steppedByWheel(50, -120, false, percent)).toBe(51);
        expect(steppedByWheel(50, 120, true, percent)).toBe(40);
        expect(steppedByWheel(98, -120, true, percent)).toBe(100);
    });

    it('rejects a non-number', () => {
        expect(parsePropertyValue('abc', { min: 0, max: 100, step: 1 })).toBeNull();
        expect(parsePropertyValue('', { min: 0, max: 100, step: 1 })).toBeNull();
    });
});
