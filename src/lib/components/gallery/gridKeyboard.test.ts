import { describe, it, expect } from 'vitest';
import { isFocusKey, nextFocus, scrollToShow } from './gridKeyboard';

describe('focus in the gallery grid', () => {
    it('movement keys are distinguished from the rest', () => {
        expect(isFocusKey('ArrowRight')).toBe(true);
        expect(isFocusKey('Home')).toBe(true);
        expect(isFocusKey('Enter')).toBe(false);
        expect(isFocusKey('a')).toBe(false);
    });

    it('the first press focuses the first tile', () => {
        expect(nextFocus('ArrowRight', -1, 10, 4)).toBe(0);
        expect(nextFocus('ArrowUp', -1, 10, 4)).toBe(0);
    });

    it('left and right arrows move by one tile', () => {
        expect(nextFocus('ArrowRight', 3, 10, 4)).toBe(4);
        expect(nextFocus('ArrowLeft', 3, 10, 4)).toBe(2);
    });

    it('up and down arrows move by rows', () => {
        expect(nextFocus('ArrowDown', 1, 10, 4)).toBe(5);
        expect(nextFocus('ArrowUp', 6, 10, 4)).toBe(2);
    });

    it('the edges do not wrap around', () => {
        expect(nextFocus('ArrowLeft', 0, 10, 4)).toBe(0);
        expect(nextFocus('ArrowRight', 9, 10, 4)).toBe(9);
        expect(nextFocus('ArrowUp', 1, 10, 4)).toBe(0);
        expect(nextFocus('ArrowDown', 8, 10, 4)).toBe(9);
    });

    it('Home and End jump to the list edges', () => {
        expect(nextFocus('Home', 5, 10, 4)).toBe(0);
        expect(nextFocus('End', 5, 10, 4)).toBe(9);
    });

    it('there is nothing to move in an empty grid', () => {
        expect(nextFocus('ArrowRight', -1, 0, 4)).toBeNull();
    });

    it('a zero column count is treated as one', () => {
        expect(nextFocus('ArrowDown', 0, 10, 0)).toBe(1);
    });
});

describe('scrolling a tile into the viewport', () => {
    it('a tile above the window is pulled to its top with a gap', () => {
        expect(scrollToShow({ y: 100, height: 200 }, 300, 500, 8)).toBe(92);
    });

    it('a tile below the window is pulled to its bottom with a gap', () => {
        expect(scrollToShow({ y: 900, height: 200 }, 300, 500, 8)).toBe(608);
    });

    it('a fully visible tile leaves the scroll position alone', () => {
        expect(scrollToShow({ y: 350, height: 100 }, 300, 500, 8)).toBeNull();
    });

    it('the first tile does not push the scroll position negative', () => {
        expect(scrollToShow({ y: 0, height: 200 }, 100, 500, 8)).toBe(0);
    });
});
