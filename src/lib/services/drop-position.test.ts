import { describe, it, expect } from 'vitest';
import { isDropOver } from './drop-position';

function strip(left: number, top: number, width: number, height: number): Element {
    return {
        getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height })
    } as Element;
}

describe('isDropOver', () => {
    it('compares the physical position with the CSS box at any scale', () => {
        const element = strip(100, 600, 800, 100);

        expect(isDropOver(element, { x: 500, y: 650 }, 1)).toBe(true);
        expect(isDropOver(element, { x: 750, y: 975 }, 1.5)).toBe(true);
        expect(isDropOver(element, { x: 500, y: 650 }, 1.5)).toBe(false);
    });

    it('an element that is not on screen catches nothing', () => {
        expect(isDropOver(null, { x: 0, y: 0 }, 1)).toBe(false);
    });
});
