import { describe, it, expect } from 'vitest';
import { placementRect } from './documentOps';

describe('placing a file', () => {
    it('an image smaller than the canvas is centered at its own size', () => {
        expect(placementRect(100, 50, 400, 300)).toEqual({
            x: 150,
            y: 125,
            width: 100,
            height: 50
        });
    });

    it('an image larger than the canvas is fitted into it keeping its proportions', () => {
        expect(placementRect(2000, 500, 400, 300)).toEqual({
            x: 0,
            y: 100,
            width: 400,
            height: 100
        });
    });
});
