import { describe, it, expect } from 'vitest';
import {
    OpacityDigits,
    SECOND_DIGIT_WINDOW,
    digitOf,
    steppedBrushSize,
    steppedHardness
} from './toolOptionKeys';

describe('brush size from the keyboard', () => {
    it('the step is a tenth of the size', () => {
        expect(steppedBrushSize(100, 1, 1)).toBe(110);
        expect(steppedBrushSize(100, -1, 1)).toBe(90);
        expect(steppedBrushSize(400, 1, 1)).toBe(440);
    });

    it('a small brush changes by at least one pixel', () => {
        expect(steppedBrushSize(3, 1, 1)).toBe(4);
        expect(steppedBrushSize(3, -1, 1)).toBe(2);
    });

    it('the minimum step from settings keeps the step from getting smaller', () => {
        expect(steppedBrushSize(20, 1, 5)).toBe(25);
        expect(steppedBrushSize(200, 1, 5)).toBe(220);
    });

    it('the size does not leave the field limits', () => {
        expect(steppedBrushSize(1, -1, 1)).toBe(1);
        expect(steppedBrushSize(480, 1, 1)).toBe(500);
    });
});

describe('brush hardness from the keyboard', () => {
    it('the step is a quarter and stays within 0…100', () => {
        expect(steppedHardness(50, 1)).toBe(75);
        expect(steppedHardness(90, 1)).toBe(100);
        expect(steppedHardness(10, -1)).toBe(0);
    });
});

describe('opacity from digit keys', () => {
    it('one digit is tens of percent and zero is one hundred', () => {
        const digits = new OpacityDigits();

        expect(digits.press(4, 0)).toBe(40);
        expect(digits.press(0, 10_000)).toBe(100);
    });

    it('two digits in a row give the exact value', () => {
        const digits = new OpacityDigits();

        expect(digits.press(4, 0)).toBe(40);
        expect(digits.press(5, SECOND_DIGIT_WINDOW)).toBe(45);
    });

    it('after a pause a digit starts over', () => {
        const digits = new OpacityDigits();

        digits.press(4, 0);

        expect(digits.press(5, SECOND_DIGIT_WINDOW + 1)).toBe(50);
    });

    it('a third digit starts a new value instead of continuing the pair', () => {
        const digits = new OpacityDigits();

        digits.press(4, 0);
        digits.press(5, 100);

        expect(digits.press(7, 200)).toBe(70);
    });

    it('"0", "0" does not drop the opacity to zero', () => {
        const digits = new OpacityDigits();

        digits.press(0, 0);

        expect(digits.press(0, 100)).toBe(1);
    });

    it('a digit is recognized on the numeric keypad too, but not with a modifier', () => {
        expect(digitOf({ code: 'Digit7' } as KeyboardEvent)).toBe(7);
        expect(digitOf({ code: 'Numpad3' } as KeyboardEvent)).toBe(3);
        expect(digitOf({ code: 'Digit7', ctrlKey: true } as KeyboardEvent)).toBeNull();
        expect(digitOf({ code: 'KeyA' } as KeyboardEvent)).toBeNull();
    });
});
