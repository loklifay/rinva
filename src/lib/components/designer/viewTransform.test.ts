import { describe, it, expect } from 'vitest';
import {
    MAX_ZOOM,
    MIN_ZOOM,
    docMatrix,
    docToScreen,
    dragRotation,
    normalizeRotation,
    panByScreen,
    panForRotationAt,
    panForZoomAt,
    rotatedExtent,
    screenAngle,
    screenToDoc,
    sliderToZoom,
    viewCss,
    visibleDocRect,
    zoomToSlider,
    type ViewFrame
} from './viewTransform';
import type { Point } from '#lib/types/designer.js';

// The canvas maps the cursor to document pixels with this transform and the overlay maps back.
// A mismatch between the two directions shows only at an angle or far from the window center.

const FRAME: ViewFrame = {
    zoom: 2.5,
    panX: -150,
    panY: -100,
    rotation: 0,
    mirrored: false,
    centerX: 400,
    centerY: 300
};

function close(actual: Point, expected: Point): void {
    expect(actual.x).toBeCloseTo(expected.x, 9);
    expect(actual.y).toBeCloseTo(expected.y, 9);
}

describe('view coordinate conversion', () => {
    it('a document point reaches the screen and returns back at any angle', () => {
        const point = { x: 37.25, y: 181.5 };
        for (const rotation of [0, 15, 90, -45, 180, 133.7]) {
            const frame = { ...FRAME, rotation };
            close(screenToDoc(frame, docToScreen(frame, point)), point);
        }
    });

    it('the document point `-pan` lies under the window center and rotation does not move it', () => {
        for (const rotation of [0, 30, -120]) {
            close(docToScreen({ ...FRAME, rotation }, { x: 150, y: 100 }), { x: 400, y: 300 });
        }
    });

    it('rotation is clockwise, like CSS `rotate`: a point right of the center moves down', () => {
        const frame = { ...FRAME, rotation: 90 };
        expect(docToScreen(frame, { x: 160, y: 100 })).toEqual({ x: 400, y: 325 });
    });

    it('the rig matrix places a point where the coordinate conversion does', () => {
        const frame = { ...FRAME, rotation: 33 };
        const [a, b, c, d, e, f] = docMatrix(frame, 2);
        const point = { x: 12, y: -40 };
        const screen = docToScreen(frame, point);
        close(
            { x: a * point.x + c * point.y + e, y: b * point.x + d * point.y + f },
            { x: screen.x * 2, y: screen.y * 2 }
        );
    });

    it('at a quarter turn the matrix has no sine residue', () => {
        const [a, b, c, d] = docMatrix({ ...FRAME, rotation: 90 });
        expect([a, b, c, d]).toEqual([0, 2.5, -2.5, 0]);
    });

    it('a pan shift follows the screen, not the axes of the rotated document', () => {
        const frame = { ...FRAME, rotation: 60 };
        const before = docToScreen(frame, { x: 10, y: 20 });
        const after = docToScreen({ ...frame, ...panByScreen(frame, 30, -12) }, { x: 10, y: 20 });
        close(after, { x: before.x + 30, y: before.y - 12 });
    });

    it('the bounding rectangle of the window covers all its corners when rotated', () => {
        const frame = { ...FRAME, rotation: 45 };
        const rect = visibleDocRect(frame, 0, 0, 800, 600);
        for (const corner of [
            { x: 0, y: 0 },
            { x: 800, y: 0 },
            { x: 0, y: 600 },
            { x: 800, y: 600 }
        ]) {
            const point = screenToDoc(frame, corner);
            expect(point.x).toBeGreaterThanOrEqual(rect.x - 1e-9);
            expect(point.y).toBeGreaterThanOrEqual(rect.y - 1e-9);
            expect(point.x).toBeLessThanOrEqual(rect.x + rect.width + 1e-9);
            expect(point.y).toBeLessThanOrEqual(rect.y + rect.height + 1e-9);
        }
    });

    it('without rotation the visible part is exactly the window in document pixels', () => {
        expect(visibleDocRect(FRAME, 0, 0, 800, 600)).toEqual({
            x: -10,
            y: -20,
            width: 320,
            height: 240
        });
    });
});

// A mirrored view is part of the same transform: cursor, overlay, pan and the zoom and rotation
// anchors must agree with it without special cases.
describe('mirrored view', () => {
    const MIRRORED = { ...FRAME, mirrored: true };

    it('a document point reaches the screen and returns back at any angle', () => {
        const point = { x: 37.25, y: 181.5 };
        for (const rotation of [0, 15, 90, -45, 180, 133.7]) {
            const frame = { ...MIRRORED, rotation };
            close(screenToDoc(frame, docToScreen(frame, point)), point);
        }
    });

    it('mirrors horizontally on the screen around the window center', () => {
        expect(docToScreen(MIRRORED, { x: 160, y: 104 })).toEqual({ x: 375, y: 310 });
        close(docToScreen(MIRRORED, { x: 150, y: 100 }), { x: 400, y: 300 });
    });

    it('the mirroring is applied inside the rotation: at 90° the mirrored x axis points up', () => {
        const frame = { ...MIRRORED, rotation: 90 };
        close(docToScreen(frame, { x: 160, y: 100 }), { x: 400, y: 275 });
    });

    it('the rig matrix places a point where the coordinate conversion does', () => {
        const frame = { ...MIRRORED, rotation: 33 };
        const [a, b, c, d, e, f] = docMatrix(frame, 2);
        const point = { x: 12, y: -40 };
        const screen = docToScreen(frame, point);
        close(
            { x: a * point.x + c * point.y + e, y: b * point.x + d * point.y + f },
            { x: screen.x * 2, y: screen.y * 2 }
        );
    });

    it('a pan shift follows the screen', () => {
        const frame = { ...MIRRORED, rotation: 60 };
        const before = docToScreen(frame, { x: 10, y: 20 });
        const after = docToScreen({ ...frame, ...panByScreen(frame, 30, -12) }, { x: 10, y: 20 });
        close(after, { x: before.x + 30, y: before.y - 12 });
    });

    it('the point under the zoom anchor stays in place on the screen', () => {
        const anchor = { x: 210.5, y: 33 };
        const frame = { ...MIRRORED, rotation: 25 };
        const before = docToScreen(frame, anchor);
        const zoomed = { ...frame, zoom: 7, ...panForZoomAt(frame, anchor, 7) };
        close(docToScreen(zoomed, anchor), before);
    });

    it('the point under the rotation anchor stays in place on the screen', () => {
        const anchor = { x: 210.5, y: 33 };
        for (const [from, to] of [
            [0, -5.7],
            [30, 24.3],
            [-90, 12]
        ]) {
            const frame = { ...MIRRORED, rotation: from };
            const before = docToScreen(frame, anchor);
            const turned = { ...frame, rotation: to, ...panForRotationAt(frame, anchor, to) };
            close(docToScreen(turned, anchor), before);
        }
    });

    it('the stamp angle on the screen changes sign before the view rotation', () => {
        expect(screenAngle({ ...MIRRORED, rotation: 30 }, 20)).toBe(10);
        expect(screenAngle({ ...FRAME, rotation: 30 }, 20)).toBe(50);
    });

    it('the wrapper CSS without mirroring is unchanged', () => {
        expect(viewCss(FRAME)).toBe('rotate(0deg) scale(2.5) translate(-150px, -100px)');
        expect(viewCss(MIRRORED)).toBe(
            'rotate(0deg) scaleX(-1) scale(2.5) translate(-150px, -100px)'
        );
    });
});

describe('zoom anchor', () => {
    it('the document point under the anchor stays in place on the screen', () => {
        const anchor = { x: 210.5, y: 33 };
        for (const rotation of [0, 25, -90]) {
            const frame = { ...FRAME, rotation };
            const before = docToScreen(frame, anchor);
            const zoomed = { ...frame, zoom: 7, ...panForZoomAt(frame, anchor, 7) };
            close(docToScreen(zoomed, anchor), before);
        }
    });

    it('an anchor at the window center does not change the pan', () => {
        expect(panForZoomAt(FRAME, { x: 150, y: 100 }, 0.5)).toEqual({ panX: -150, panY: -100 });
    });
});

describe('rotation anchor', () => {
    it('the document point under the anchor stays in place on the screen', () => {
        const anchor = { x: 210.5, y: 33 };
        for (const [from, to] of [
            [0, -5.7],
            [30, 24.3],
            [-90, 12]
        ]) {
            const frame = { ...FRAME, rotation: from };
            const before = docToScreen(frame, anchor);
            const turned = { ...frame, rotation: to, ...panForRotationAt(frame, anchor, to) };
            close(docToScreen(turned, anchor), before);
        }
    });
});

describe('view angle', () => {
    it('is written in a single canonical form in (-180, 180]', () => {
        expect(normalizeRotation(190)).toBe(-170);
        expect(normalizeRotation(-180)).toBe(180);
        expect(normalizeRotation(540)).toBe(180);
        expect(normalizeRotation(-360)).toBe(0);
        expect(Object.is(normalizeRotation(-0), 0)).toBe(true);
    });

    it('dragging rotates by the angle the cursor swept around the center', () => {
        const center = { x: 0, y: 0 };
        expect(dragRotation(10, center, { x: 100, y: 0 }, { x: 0, y: 100 }, null)).toBeCloseTo(
            100,
            9
        );
    });

    it('with a step the resulting angle is rounded, not the increment', () => {
        const center = { x: 0, y: 0 };
        const to = { x: Math.cos(Math.PI / 9), y: Math.sin(Math.PI / 9) };
        expect(dragRotation(7, center, { x: 1, y: 0 }, to, 15)).toBe(30);
    });

    it('the bounds of the rotated document are fitted', () => {
        const extent = rotatedExtent(300, 100, 90);
        expect(extent).toEqual({ width: 100, height: 300 });
    });
});

// A scale that stops short of the zoom limit would reset a strong zoom on the first slider touch.
describe('zoom slider scale', () => {
    it('reaches both zoom limits', () => {
        expect(zoomToSlider(MIN_ZOOM)).toBeCloseTo(0, 9);
        expect(zoomToSlider(MAX_ZOOM)).toBeCloseTo(100, 9);
        expect(sliderToZoom(100)).toBeCloseTo(MAX_ZOOM, 9);
    });

    it('position and zoom convert into each other without loss', () => {
        for (const zoom of [0.25, 1, 3.5, 16]) {
            expect(sliderToZoom(zoomToSlider(zoom))).toBeCloseTo(zoom, 9);
        }
    });
});
