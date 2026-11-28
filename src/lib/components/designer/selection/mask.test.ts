import { describe, it, expect } from 'vitest';
import type { SelectionData, SelectionMask } from '#lib/types/designer.js';
import {
    combineMasks,
    createMask,
    fitSelection,
    maskArea,
    maskBounds,
    rasterizeSelection,
    sameSelection,
    selectionFromMask,
    translateSelection
} from './mask';
import { traceMaskOutline } from './contour';
import { combineSelection, selectionBounds } from './ops';

function rect(x: number, y: number, width: number, height: number): SelectionData {
    return {
        type: 'rectangle',
        bounds: { x, y, width, height },
        feather: 0,
        antiAlias: true
    };
}

function at(mask: SelectionMask, x: number, y: number): number {
    return mask.data[y * mask.width + x];
}

describe('selection rasterization', () => {
    it('a rectangle on whole coordinates is filled without halftones', () => {
        const mask = rasterizeSelection(rect(2, 2, 4, 4), 10, 10);

        expect(at(mask, 2, 2)).toBe(255);
        expect(at(mask, 5, 5)).toBe(255);
        expect(at(mask, 1, 2)).toBe(0);
        expect(at(mask, 6, 5)).toBe(0);
        expect(maskArea(mask)).toBe(16);
    });

    it('a fractional boundary gives partial coverage of the outermost pixel', () => {
        const mask = rasterizeSelection(rect(1.5, 0, 2, 1), 6, 1);

        expect(at(mask, 1, 0)).toBe(128);
        expect(at(mask, 2, 0)).toBe(255);
        expect(at(mask, 3, 0)).toBe(128);
    });

    it('without anti-aliasing the edge stays sharp along the row too', () => {
        const mask = rasterizeSelection({ ...rect(1.4, 0, 2.2, 1), antiAlias: false }, 6, 1);

        expect(Array.from(mask.data)).toEqual([0, 255, 255, 255, 0, 0]);
    });

    it('an oval fits its bounds and its area is close to an ellipse', () => {
        const sel: SelectionData = {
            type: 'ellipse',
            bounds: { x: 0, y: 0, width: 40, height: 20 },
            feather: 0,
            antiAlias: true
        };
        const mask = rasterizeSelection(sel, 40, 20);

        expect(at(mask, 20, 10)).toBe(255);
        expect(at(mask, 0, 0)).toBe(0);
        expect(at(mask, 39, 19)).toBe(0);
        expect(maskArea(mask)).toBeCloseTo((Math.PI * 20 * 10) / 1, -1);
    });

    it('a lasso is filled along its own path, not its bounding rectangle', () => {
        const sel: SelectionData = {
            type: 'lasso',
            bounds: { x: 0, y: 0, width: 20, height: 20 },
            path: {
                points: [
                    { x: 0, y: 0 },
                    { x: 20, y: 0 },
                    { x: 0, y: 20 }
                ],
                closed: true
            },
            feather: 0,
            antiAlias: false
        };
        const mask = rasterizeSelection(sel, 20, 20);

        expect(at(mask, 2, 2)).toBe(255);
        // The bottom-right corner of the bounding box lies outside the triangle.
        expect(at(mask, 18, 18)).toBe(0);
    });

    it('inversion swaps the inside and the outside', () => {
        const sel = { ...rect(2, 2, 4, 4), inverted: true };
        const mask = rasterizeSelection(sel, 10, 10);

        expect(at(mask, 3, 3)).toBe(0);
        expect(at(mask, 0, 0)).toBe(255);
    });

    it('feathering blurs the edge and leaves the middle solid', () => {
        const sel = { ...rect(10, 10, 20, 20), feather: 4 };
        const mask = rasterizeSelection(sel, 40, 40);

        expect(at(mask, 20, 20)).toBe(255);
        const edge = at(mask, 10, 20);
        expect(edge).toBeGreaterThan(0);
        expect(edge).toBeLessThan(255);
    });

    it('feathering does not depend on the canvas size around the selection', () => {
        // Blur runs over the bounds plus reach, so a larger canvas must give identical pixels.
        const feather = 4;
        const small = rasterizeSelection({ ...rect(12, 12, 8, 8), feather }, 44, 44);
        const large = rasterizeSelection({ ...rect(212, 112, 8, 8), feather }, 400, 300);

        for (let y = 0; y < 44; y++) {
            for (let x = 0; x < 44; x++) {
                expect(at(large, x + 200, y + 100)).toBe(at(small, x, y));
            }
        }
    });

    it('the mask is cached by the selection object', () => {
        const sel = rect(0, 0, 4, 4);
        expect(rasterizeSelection(sel, 8, 8)).toBe(rasterizeSelection(sel, 8, 8));
        expect(rasterizeSelection(sel, 8, 8)).not.toBe(rasterizeSelection(sel, 16, 16));
    });
});

describe('mask combination', () => {
    function filled(value: number): SelectionMask {
        return createMask(2, 1, value);
    }

    it('adding takes the larger coverage', () => {
        expect(Array.from(combineMasks(filled(100), filled(200), 'add').data)).toEqual([200, 200]);
    });

    it('subtracting weakens the original coverage', () => {
        expect(Array.from(combineMasks(filled(255), filled(255), 'subtract').data)).toEqual([0, 0]);
        expect(Array.from(combineMasks(filled(255), filled(128), 'subtract').data)).toEqual([
            127, 127
        ]);
    });

    it('intersecting multiplies the coverages', () => {
        expect(Array.from(combineMasks(filled(255), filled(128), 'intersect').data)).toEqual([
            128, 128
        ]);
        expect(Array.from(combineMasks(filled(0), filled(255), 'intersect').data)).toEqual([0, 0]);
    });
});

describe('mask bounds and area', () => {
    it('an empty mask gives no bounds and does not become a selection', () => {
        const mask = createMask(8, 8);
        expect(maskBounds(mask)).toBeNull();
        expect(selectionFromMask(mask, true)).toBeNull();
    });

    it('bounds cover the occupied pixels inclusively', () => {
        const mask = createMask(8, 8);
        mask.data[2 * 8 + 3] = 255;
        mask.data[5 * 8 + 6] = 255;

        expect(maskBounds(mask)).toEqual({ x: 3, y: 2, width: 4, height: 4 });
    });
});

describe('selection combination', () => {
    it('subtracting leaves a hole inside the original shape', () => {
        const outer = rect(0, 0, 10, 10);
        const inner = rect(3, 3, 4, 4);
        const result = combineSelection(outer, inner, 'subtract', 10, 10);

        expect(result).not.toBeNull();
        const mask = rasterizeSelection(result!, 10, 10);
        expect(at(mask, 1, 1)).toBe(255);
        expect(at(mask, 4, 4)).toBe(0);
    });

    it('intersecting disjoint areas clears the selection', () => {
        const left = rect(0, 0, 4, 4);
        const right = rect(6, 0, 4, 4);

        expect(combineSelection(left, right, 'intersect', 10, 10)).toBeNull();
    });

    it('the "new" mode replaces the previous selection entirely', () => {
        const first = rect(0, 0, 4, 4);
        const second = rect(6, 0, 4, 4);

        expect(combineSelection(first, second, 'new', 10, 10)).toBe(second);
    });
});

describe('moving a selection', () => {
    it('a rectangle is moved by its bounds', () => {
        const moved = translateSelection(rect(2, 3, 4, 5), 10, -1);
        expect(moved.bounds).toEqual({ x: 12, y: 2, width: 4, height: 5 });
    });

    it('a lasso path is moved together with its points', () => {
        const sel: SelectionData = {
            type: 'lasso',
            bounds: { x: 0, y: 0, width: 4, height: 4 },
            path: {
                points: [
                    { x: 0, y: 0 },
                    { x: 4, y: 0 },
                    { x: 0, y: 4 }
                ],
                closed: true
            },
            feather: 0,
            antiAlias: true
        };

        expect(translateSelection(sel, 3, 2).path?.points).toEqual([
            { x: 3, y: 2 },
            { x: 7, y: 2 },
            { x: 3, y: 6 }
        ]);
    });

    it('a raster mask is moved by copying, leaving the original untouched', () => {
        const mask = createMask(4, 4);
        mask.data[0] = 255;
        const sel = selectionFromMask(mask, true);
        expect(sel).not.toBeNull();

        const moved = translateSelection(sel!, 1, 1);
        expect(moved.mask?.data[4 + 1]).toBe(255);
        expect(moved.mask?.data[0]).toBe(0);
        expect(mask.data[0]).toBe(255);
    });
});

describe('selection within the canvas', () => {
    it('a shape fully on the canvas stays the same object', () => {
        const sel: SelectionData = { ...rect(1, 1, 6, 6), type: 'ellipse' };
        expect(fitSelection(sel, 10, 10)).toBe(sel);
    });

    it('a rectangle is clipped by the canvas and stays a rectangle with the same mask', () => {
        const sel = { ...rect(-4, 6, 8, 8), feather: 2 };
        const fitted = fitSelection(sel, 10, 10);

        expect(fitted?.type).toBe('rectangle');
        expect(fitted?.bounds).toEqual({ x: 0, y: 6, width: 4, height: 4 });
        expect(Array.from(rasterizeSelection(fitted!, 10, 10).data)).toEqual(
            Array.from(rasterizeSelection(sel, 10, 10).data)
        );
    });

    it('an oval past the edge is baked into a mask clipped by the canvas', () => {
        const sel: SelectionData = { ...rect(-5, -5, 10, 10), type: 'ellipse' };
        const fitted = fitSelection(sel, 10, 10);

        expect(fitted?.type).toBe('mask');
        expect(fitted?.bounds).toEqual({ x: 0, y: 0, width: 5, height: 5 });
        expect(Array.from(rasterizeSelection(fitted!, 10, 10).data)).toEqual(
            Array.from(rasterizeSelection(sel, 10, 10).data)
        );
    });

    it('a feathered lasso past the edge is baked together with the feather spill', () => {
        const sel: SelectionData = {
            type: 'lasso',
            bounds: { x: -6, y: 4, width: 14, height: 10 },
            path: {
                points: [
                    { x: -6, y: 4 },
                    { x: 8, y: 6 },
                    { x: 2, y: 14 }
                ],
                closed: true
            },
            feather: 2,
            antiAlias: true
        };
        const full = rasterizeSelection(sel, 24, 24);
        const fitted = fitSelection(sel, 24, 24);

        expect(fitted?.bounds).toEqual(maskBounds(full));
        expect(Array.from(rasterizeSelection(fitted!, 24, 24).data)).toEqual(Array.from(full.data));
    });

    it('a moved mask gets bounds from what is left on the canvas', () => {
        const sel = selectionFromMask(createMask(4, 4, 255), true)!;
        const fitted = fitSelection(translateSelection(sel, 2, -3), 4, 4);

        expect(fitted?.bounds).toEqual({ x: 2, y: 0, width: 2, height: 1 });
    });

    it('a selection entirely outside the canvas is cleared', () => {
        expect(fitSelection(rect(12, 0, 4, 4), 10, 10)).toBeNull();
        expect(fitSelection({ ...rect(-8, 0, 4, 4), type: 'ellipse' }, 10, 10)).toBeNull();
    });

    it('inverting a rectangle outside the canvas selects the whole canvas', () => {
        const fitted = fitSelection({ ...rect(12, 0, 4, 4), inverted: true }, 10, 10);

        expect(fitted?.bounds).toEqual({ x: 0, y: 0, width: 10, height: 10 });
        expect(maskArea(rasterizeSelection(fitted!, 10, 10))).toBe(100);
    });
});

describe('selection equality', () => {
    it('selections equal in content match, different ones do not', () => {
        expect(sameSelection(rect(1, 1, 4, 4), rect(1, 1, 4, 4))).toBe(true);
        expect(sameSelection(rect(1, 1, 4, 4), rect(1, 1, 4, 5))).toBe(false);
        expect(sameSelection(rect(1, 1, 4, 4), { ...rect(1, 1, 4, 4), inverted: true })).toBe(
            false
        );
        expect(sameSelection(rect(1, 1, 4, 4), null)).toBe(false);
        expect(sameSelection(null, null)).toBe(true);
    });

    it('masks are compared by pixels', () => {
        const first = createMask(4, 4);
        first.data[5] = 255;
        const second = createMask(4, 4);
        second.data[5] = 255;
        const other = createMask(4, 4);
        other.data[5] = 254;

        expect(sameSelection(selectionFromMask(first, true), selectionFromMask(second, true))).toBe(
            true
        );
        expect(sameSelection(selectionFromMask(first, true), selectionFromMask(other, true))).toBe(
            false
        );
    });
});

describe('selection extent', () => {
    it('without a selection the whole canvas is occupied', () => {
        expect(selectionBounds(null, 12, 8)).toEqual({ x: 0, y: 0, width: 12, height: 8 });
    });

    it('bounds are clipped to the canvas', () => {
        expect(selectionBounds(rect(-4, -4, 8, 8), 10, 10)).toEqual({
            x: 0,
            y: 0,
            width: 4,
            height: 4
        });
    });

    it('a feathered shape also occupies the blurred edge beyond its bounds', () => {
        const sel = { ...rect(20, 20, 10, 10), feather: 4 };
        const covered = maskBounds(rasterizeSelection(sel, 60, 60));
        const bounds = selectionBounds(sel, 60, 60);

        expect(covered).not.toBeNull();
        expect(bounds.x).toBeLessThanOrEqual(covered!.x);
        expect(bounds.y).toBeLessThanOrEqual(covered!.y);
        expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(covered!.x + covered!.width);
        expect(bounds.y + bounds.height).toBeGreaterThanOrEqual(covered!.y + covered!.height);
    });

    it('an inverted selection occupies the whole canvas', () => {
        const sel = { ...rect(2, 2, 3, 3), inverted: true };
        expect(selectionBounds(sel, 10, 10)).toEqual({ x: 0, y: 0, width: 10, height: 10 });
    });
});

describe('mask outline', () => {
    it('a solid square is outlined by one closed polyline of four corners', () => {
        const mask = createMask(6, 6);
        for (let y = 1; y <= 3; y++) {
            for (let x = 1; x <= 3; x++) mask.data[y * 6 + x] = 255;
        }

        const loops = traceMaskOutline(mask);
        expect(loops).toHaveLength(1);
        expect(loops[0]).toHaveLength(4);
        expect(loops[0]).toEqual(
            expect.arrayContaining([
                { x: 1, y: 1 },
                { x: 4, y: 1 },
                { x: 4, y: 4 },
                { x: 1, y: 4 }
            ])
        );
    });

    it('a hole inside an area gives a second outline', () => {
        const mask = createMask(7, 7);
        for (let y = 1; y <= 5; y++) {
            for (let x = 1; x <= 5; x++) mask.data[y * 7 + x] = 255;
        }
        mask.data[3 * 7 + 3] = 0;

        expect(traceMaskOutline(mask)).toHaveLength(2);
    });

    it('two disconnected areas give one outline each', () => {
        const mask = createMask(8, 3);
        mask.data[1 * 8 + 1] = 255;
        mask.data[1 * 8 + 6] = 255;

        expect(traceMaskOutline(mask)).toHaveLength(2);
    });

    it('tracing within the coverage extent gives the same outline as tracing the whole frame', () => {
        const sel = selectionFromMask(rasterizeSelection(rect(3, 2, 5, 4), 12, 12), true)!;
        const mask = rasterizeSelection(sel, 12, 12);

        expect(traceMaskOutline(mask, 128, sel.bounds)).toEqual(traceMaskOutline(mask));
    });
});
