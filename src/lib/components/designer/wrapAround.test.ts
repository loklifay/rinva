import { describe, it, expect } from 'vitest';
import { wrapShifts } from './wrapAround';

// In seamless tiling a dab is placed in every copy that touches the document. An extra shift
// costs an extra stamp; a missed one leaves half a dab clipped at the seam.

const WIDTH = 300;
const HEIGHT = 200;

describe('stamp copies in a seamless tile', () => {
    it('a stamp inside the document is placed once, in place', () => {
        expect(wrapShifts({ x: 10, y: 20, width: 30, height: 30 }, WIDTH, HEIGHT)).toEqual([
            { x: 0, y: 0 }
        ]);
    });

    it('a stamp crossing the right edge continues at the left', () => {
        expect(wrapShifts({ x: 290, y: 20, width: 20, height: 20 }, WIDTH, HEIGHT)).toEqual([
            { x: -300, y: 0 },
            { x: 0, y: 0 }
        ]);
    });

    it('a stamp crossing a corner is repeated in all four corners', () => {
        expect(wrapShifts({ x: -5, y: 190, width: 10, height: 20 }, WIDTH, HEIGHT)).toEqual([
            { x: 0, y: -200 },
            { x: 300, y: -200 },
            { x: 0, y: 0 },
            { x: 300, y: 0 }
        ]);
    });

    it('an edge that the stamp only touches produces no copy', () => {
        expect(wrapShifts({ x: 280, y: 20, width: 20, height: 20 }, WIDTH, HEIGHT)).toEqual([
            { x: 0, y: 0 }
        ]);
    });

    /// Strokes are not wrapped: one started on a neighboring tile has coordinates outside the
    /// document and still lands in it.
    it('a stamp on a distant tile is brought back into the document', () => {
        expect(wrapShifts({ x: 700, y: -390, width: 20, height: 20 }, WIDTH, HEIGHT)).toEqual([
            { x: -600, y: 400 }
        ]);
    });
});
