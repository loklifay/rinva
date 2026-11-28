import { describe, it, expect } from 'vitest';
import {
    FIT_VIEW,
    MAX_ZOOM,
    actualZoom,
    clampView,
    compareWithBest,
    cycleIndex,
    panBy,
    stageFit,
    stepIndex,
    zoomAt
} from './duplicatesViewer';

const STAGE = { width: 1000, height: 800 };

describe('duplicates viewer navigation', () => {
    it('copies within a group cycle around', () => {
        expect(cycleIndex(1, 1, 2)).toBe(0);
        expect(cycleIndex(0, -1, 3)).toBe(2);
        expect(cycleIndex(2, 1, 4)).toBe(3);
    });

    it('groups do not cycle: past the last one stays on it', () => {
        expect(stepIndex(4, 1, 5)).toBe(4);
        expect(stepIndex(0, -1, 5)).toBe(0);
        expect(stepIndex(2, 1, 5)).toBe(3);
    });

    it('an empty group yields neither a negative nor a non-numeric index', () => {
        expect(cycleIndex(0, 1, 0)).toBe(0);
        expect(stepIndex(0, 1, 0)).toBe(0);
    });
});

describe('fitting a frame into the stage', () => {
    it('a small frame is stretched to the stage size', () => {
        expect(stageFit({ width: 500, height: 400 }, STAGE)).toEqual(STAGE);
    });

    it('the frame fits entirely along whichever side hits the limit first', () => {
        expect(stageFit({ width: 4000, height: 1000 }, STAGE)).toEqual({
            width: 1000,
            height: 250
        });
        expect(stageFit({ width: 1000, height: 4000 }, STAGE)).toEqual({
            width: 200,
            height: 800
        });
    });

    it('copies with the same proportions get the same box', () => {
        expect(stageFit({ width: 6000, height: 4000 }, STAGE)).toEqual(
            stageFit({ width: 1500, height: 1000 }, STAGE)
        );
    });
});

describe('viewer zoom and pan', () => {
    const fitted = { width: 1000, height: 500 };

    it('a fitted frame does not pan at all', () => {
        expect(panBy(FIT_VIEW, 300, -200, fitted, STAGE)).toEqual(FIT_VIEW);
    });

    it('panning stops at the frame edge', () => {
        const zoomed = { zoom: 2, panX: 0, panY: 0 };
        const moved = panBy(zoomed, 10_000, 10_000, fitted, STAGE);

        expect(moved.panX * fitted.width).toBeCloseTo((2000 - 1000) / 2);
        expect(moved.panY * fitted.height).toBeCloseTo((1000 - 800) / 2);
    });

    it('zoom stays between the fitted and the maximum scale', () => {
        expect(clampView({ zoom: 0.2, panX: 0, panY: 0 }, fitted, STAGE).zoom).toBe(1);
        expect(clampView({ zoom: 500, panX: 0, panY: 0 }, fitted, STAGE).zoom).toBe(MAX_ZOOM);
    });

    it('the point under the cursor stays in place when zooming in', () => {
        const point = { x: 200, y: 100 };
        const before = { zoom: 2, panX: 0.05, panY: 0.02 };
        const after = zoomAt(before, 4, point, fitted, STAGE);

        const imageX = (point.x - before.panX * fitted.width) / before.zoom;
        const imageY = (point.y - before.panY * fitted.height) / before.zoom;
        expect(after.panX * fitted.width + imageX * after.zoom).toBeCloseTo(point.x);
        expect(after.panY * fitted.height + imageY * after.zoom).toBeCloseTo(point.y);
    });

    it('pixel for pixel is the ratio of the image width to the fitted width', () => {
        expect(actualZoom({ width: 4000, height: 2000 }, fitted)).toBe(4);
        expect(actualZoom({ width: 0, height: 0 }, fitted)).toBe(1);
    });
});

describe('comparing a copy with the best one', () => {
    it('computes the pixel share and the file size difference', () => {
        expect(
            compareWithBest(
                { width: 1000, height: 500, size: 300 },
                { width: 2000, height: 1000, size: 1000 }
            )
        ).toEqual({ pixelRatio: 0.25, sizeDelta: -700 });
    });

    it('the pixel share is not invented without dimensions', () => {
        expect(
            compareWithBest(
                { width: 0, height: 0, size: 10 },
                { width: 100, height: 100, size: 10 }
            ).pixelRatio
        ).toBeNull();
    });
});
