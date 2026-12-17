import { describe, it, expect } from 'vitest';
import { intersectRect, pointsBounds } from './pixelRect';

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

describe('bounds of points', () => {
    it('cover fractional and negative coordinates exactly', () => {
        const points = [
            { x: 2.5, y: -1.25 },
            { x: -3.5, y: 4 },
            { x: 0, y: 0.5 }
        ];

        expect(pointsBounds(points)).toEqual({ x: -3.5, y: -1.25, width: 6, height: 5.25 });
    });

    it('a single point has a zero-size box, and no points have none', () => {
        expect(pointsBounds([{ x: 3, y: 4 }])).toEqual({ x: 3, y: 4, width: 0, height: 0 });
        expect(pointsBounds([])).toBeNull();
    });
});
