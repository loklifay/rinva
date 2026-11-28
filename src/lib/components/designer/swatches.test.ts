import { describe, it, expect } from 'vitest';
import { addSwatch, moveSwatch, readSwatches, removeSwatch } from './swatches';

describe('palette swatches', () => {
    it('a color is appended in full notation without duplicates', () => {
        const swatches = addSwatch(['#ff0000'], '#0F0');

        expect(swatches).toEqual(['#ff0000', '#00ff00']);
        expect(addSwatch(swatches, '#00FF00')).toBe(swatches);
    });

    it('moving shifts the neighbors instead of swapping', () => {
        expect(moveSwatch(['#000000', '#111111', '#222222'], 0, 2)).toEqual([
            '#111111',
            '#222222',
            '#000000'
        ]);
    });

    it('deletion removes a swatch by position, not by color', () => {
        expect(removeSwatch(['#000000', '#111111'], 1)).toEqual(['#000000']);
    });

    it('non-colors and duplicates are dropped when read from settings', () => {
        expect(readSwatches(['#ABCDEF', 'red', '#abcdef', '#123'])).toEqual(['#abcdef', '#112233']);
        expect(readSwatches(undefined)).toEqual([]);
    });
});
