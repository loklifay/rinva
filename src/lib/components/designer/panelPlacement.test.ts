import { describe, it, expect } from 'vitest';
import { clampToViewport, readPanelPoint, toFraction, toPixels } from './panelPlacement';

const PANEL = { width: 200, height: 40 };

describe('floating panel placement', () => {
    it('a panel at the right and bottom edge stays at the edge in a window of another size', () => {
        const fraction = toFraction({ x: 1720, y: 1040 }, PANEL, { width: 1920, height: 1080 });

        expect(fraction).toEqual({ x: 1, y: 1 });
        expect(toPixels(fraction, PANEL, { width: 1280, height: 720 })).toEqual({
            x: 1080,
            y: 680
        });
    });

    it('a panel in the middle stays in the middle of the path', () => {
        const fraction = toFraction({ x: 860, y: 520 }, PANEL, { width: 1920, height: 1080 });

        expect(toPixels(fraction, PANEL, { width: 1000, height: 600 })).toEqual({ x: 400, y: 280 });
    });

    it('a panel beyond the window edge is brought back fully inside the window', () => {
        expect(clampToViewport({ x: -50, y: 900 }, PANEL, { width: 800, height: 600 })).toEqual({
            x: 0,
            y: 560
        });
    });

    it('a pixel placement from an older version is treated as missing', () => {
        expect(readPanelPoint({ x: 0.25, y: 1 })).toEqual({ x: 0.25, y: 1 });
        expect(readPanelPoint({ x: 340, y: 12 })).toBeNull();
        expect(readPanelPoint({ x: Number.NaN, y: 0 })).toBeNull();
        expect(readPanelPoint(null)).toBeNull();
    });
});
