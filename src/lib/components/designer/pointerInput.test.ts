import { describe, it, expect } from 'vitest';
import { createPointerInput, snapToAngle, wheelGesture } from './pointerInput';
import { panForZoomAt, type ViewState } from './viewTransform';

// Offset from the origin so conversions must account for the window position.
const WINDOW_RECT = { left: 60, top: 40, width: 800, height: 600 } as DOMRect;

function input(view: ViewState) {
    const container = { getBoundingClientRect: () => WINDOW_RECT } as HTMLElement;
    return createPointerInput({
        container: () => container,
        view: () => view,
        snapToPixels: () => false,
        snapToGuides: () => false,
        gridStep: () => 0,
        guides: () => [],
        smoothing: () => 0
    });
}

function event(clientX: number, clientY: number): MouseEvent {
    return { clientX, clientY } as MouseEvent;
}

describe.each([
    ['rotated', false],
    ['rotated mirrored', true]
])('cursor on a %s view', (_name, mirrored) => {
    it('the point under the cursor maps to the screen and back to the same window pixel', () => {
        const pointer = input({ zoom: 3, panX: -120, panY: -80, rotation: 37, mirrored });
        const point = pointer.canvasPoint(event(311, 207));
        const back = pointer.docToScreen(point.x, point.y);
        expect(back.sx).toBeCloseTo(311, 9);
        expect(back.sy).toBeCloseTo(207, 9);
    });

    it('the wheel under the cursor zooms around the same document point', () => {
        const view = { zoom: 1.5, panX: -200, panY: -90, rotation: 25, mirrored };
        const pointer = input(view);
        const under = pointer.canvasPoint(event(700, 150));
        const anchor = { ...view, zoom: 6, ...panForZoomAt(view, under, 6) };
        const after = input(anchor).docToScreen(under.x, under.y);
        expect(after.sx).toBeCloseTo(700, 9);
        expect(after.sy).toBeCloseTo(150, 9);
    });

    it('the window center in the browser is the document point `-pan` at any angle', () => {
        const pointer = input({ zoom: 0.4, panX: -500, panY: -250, rotation: -110, mirrored });
        const point = pointer.canvasPoint(event(460, 340));
        expect(point.x).toBeCloseTo(500, 9);
        expect(point.y).toBeCloseTo(250, 9);
    });
});

describe('wheel with modifiers', () => {
    const keys = (altKey: boolean, ctrlKey: boolean, shiftKey: boolean) => ({
        altKey,
        ctrlKey,
        shiftKey
    });

    it('Ctrl zooms, Shift scrolls sideways, and without modifiers it is a plain scroll', () => {
        expect(wheelGesture(keys(false, true, false), true)).toBe('zoom');
        expect(wheelGesture(keys(false, false, true), true)).toBe('horizontal');
        expect(wheelGesture(keys(false, false, false), true)).toBe('scroll');
    });

    it('with the setting turned off Ctrl scrolls sideways and Alt still zooms', () => {
        expect(wheelGesture(keys(false, true, false), false)).toBe('horizontal');
        expect(wheelGesture(keys(true, false, false), false)).toBe('zoom');
    });
});

describe('pen sensors', () => {
    const view: ViewState = { zoom: 1, panX: 0, panY: 0, rotation: 0, mirrored: false };

    function pen(fields: Partial<PointerEvent>): PointerEvent {
        return { clientX: 460, clientY: 340, timeStamp: 1234, ...fields } as PointerEvent;
    }

    it('a mouse has full pressure and tilt, and the timestamp comes from the event', () => {
        const point = input(view).brushPoint(pen({ pointerType: 'mouse', pressure: 0.5 }), true);

        expect(point.pressure).toBe(1);
        expect(point.tilt).toBe(1);
        expect(point.time).toBe(1234);
    });

    it('the pen elevation is taken from `altitudeAngle`', () => {
        const point = input(view).brushPoint(
            pen({ pointerType: 'pen', pressure: 0.4, altitudeAngle: Math.PI / 4 }),
            true
        );

        expect(point.pressure).toBe(0.4);
        expect(point.tilt).toBe(0.5);
    });

    // A pen tilted 45° along one axis is raised by the same 45°.
    it('without `altitudeAngle` the elevation is derived from `tiltX/tiltY`', () => {
        const tilted = input(view).brushPoint(
            pen({ pointerType: 'pen', pressure: 1, tiltX: 45, tiltY: 0 }),
            true
        );
        const upright = input(view).brushPoint(
            pen({ pointerType: 'pen', pressure: 1, tiltX: 0, tiltY: 0 }),
            true
        );

        expect(tilted.tilt).toBeCloseTo(0.5, 9);
        expect(upright.tilt).toBe(1);
    });
});

describe('angle snapping with Shift', () => {
    it('snaps to the nearest multiple of 45° while keeping the length', () => {
        const origin = { x: 10, y: 10 };

        const level = snapToAngle(origin, { x: 50, y: 13 });
        expect(level.y).toBe(10);
        expect(level.x).toBeCloseTo(10 + Math.hypot(40, 3), 9);
        const diagonal = snapToAngle(origin, { x: 40, y: 44 });
        expect(diagonal.x - origin.x).toBeCloseTo(diagonal.y - origin.y, 9);
        expect(Math.hypot(diagonal.x - 10, diagonal.y - 10)).toBeCloseTo(Math.hypot(30, 34), 9);
    });
});
