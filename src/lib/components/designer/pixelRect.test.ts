import { describe, it, expect } from 'vitest';
import { intersectRect } from './pixelRect';

const SQUARE = { x: 0, y: 0, width: 10, height: 10 };

describe('rectangle intersection', () => {
    it('an overlap yields the shared part', () => {
        expect(intersectRect(SQUARE, { x: 4, y: 6, width: 10, height: 10 })).toEqual({
            x: 4,
            y: 6,
            width: 6,
            height: 4
        });
    });

    it('touching along an edge yields no area', () => {
        expect(intersectRect(SQUARE, { x: 10, y: 0, width: 5, height: 10 })).toBeNull();
        expect(intersectRect(SQUARE, { x: 0, y: 10, width: 10, height: 5 })).toBeNull();
    });
});
