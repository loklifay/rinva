import { describe, it, expect } from 'vitest';
import { fitReference, referencePixelAt, zoomReference } from './referenceView';

describe('reference window view', () => {
    it('a large image is fitted at the center and a small one is not stretched', () => {
        expect(fitReference({ width: 800, height: 400 }, { width: 200, height: 200 })).toEqual({
            zoom: 0.25,
            x: 0,
            y: 50
        });
        expect(fitReference({ width: 50, height: 50 }, { width: 200, height: 100 })).toEqual({
            zoom: 1,
            x: 75,
            y: 25
        });
    });

    it('zooming with the wheel keeps the same image point under the cursor', () => {
        const view = { zoom: 0.5, x: 10, y: 20 };
        const cursor = { x: 110, y: 70 };
        const before = referencePixelAt(view, cursor, { width: 1000, height: 1000 });
        const zoomed = zoomReference(view, cursor, 4);

        expect(zoomed.zoom).toBe(2);
        expect(referencePixelAt(zoomed, cursor, { width: 1000, height: 1000 })).toEqual(before);
    });

    // Same limits as the original comparison: it never shrinks below the fitted size.
    it('the zoom stops at its limits and does not shift the view at the limit', () => {
        const fit = { zoom: 1, x: 0, y: 0 };
        const limits = { min: 1, max: 4 };

        expect(zoomReference(fit, { x: 50, y: 50 }, 0.5, limits)).toEqual(fit);
        expect(zoomReference(fit, { x: 0, y: 0 }, 10, limits).zoom).toBe(4);
    });

    it('a point outside the image yields no pixel', () => {
        const view = { zoom: 2, x: 10, y: 10 };

        expect(referencePixelAt(view, { x: 15, y: 15 }, { width: 4, height: 4 })).toEqual({
            x: 2,
            y: 2
        });
        expect(referencePixelAt(view, { x: 5, y: 15 }, { width: 4, height: 4 })).toBeNull();
        expect(referencePixelAt(view, { x: 18, y: 15 }, { width: 4, height: 4 })).toBeNull();
    });
});
