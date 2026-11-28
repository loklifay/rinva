import { describe, it, expect } from 'vitest';
import { MAX_COMPARE, compareGrid, supportsPairModes } from './compareLayout';

describe('comparison grid layout', () => {
    it('up to three frames the grid stays a single row', () => {
        expect(compareGrid(1)).toEqual({ columns: 1, rows: 1 });
        expect(compareGrid(2)).toEqual({ columns: 2, rows: 1 });
        expect(compareGrid(3)).toEqual({ columns: 3, rows: 1 });
    });

    it('four frames form a square, five and six form three by two', () => {
        expect(compareGrid(4)).toEqual({ columns: 2, rows: 2 });
        expect(compareGrid(5)).toEqual({ columns: 3, rows: 2 });
        expect(compareGrid(6)).toEqual({ columns: 3, rows: 2 });
    });

    it('an out-of-range count is clamped instead of breaking the grid', () => {
        expect(compareGrid(0)).toEqual({ columns: 1, rows: 1 });
        expect(compareGrid(-3)).toEqual({ columns: 1, rows: 1 });
        expect(compareGrid(42)).toEqual(compareGrid(MAX_COMPARE));
        expect(compareGrid(2.7)).toEqual({ columns: 2, rows: 1 });
        expect(compareGrid(Number.NaN)).toEqual({ columns: 1, rows: 1 });
    });

    it('overlay and difference exist only for a pair', () => {
        expect(supportsPairModes(1)).toBe(false);
        expect(supportsPairModes(2)).toBe(true);
        expect(supportsPairModes(3)).toBe(false);
        expect(supportsPairModes(MAX_COMPARE)).toBe(false);
    });
});
