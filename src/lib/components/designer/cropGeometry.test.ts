import { describe, it, expect } from 'vitest';
import {
    clampFrameOffset,
    constrainDrag,
    fitRotatedFrame,
    frameInsideDocument,
    rotateAround,
    straightenAngle
} from './cropGeometry';
import type { Point } from '#lib/types/designer.js';

const WIDTH = 400;
const HEIGHT = 300;

function frameCorners(width: number, height: number, degrees: number): Point[] {
    const pivot = { x: WIDTH / 2, y: HEIGHT / 2 };
    return [
        { x: pivot.x - width / 2, y: pivot.y - height / 2 },
        { x: pivot.x + width / 2, y: pivot.y - height / 2 },
        { x: pivot.x + width / 2, y: pivot.y + height / 2 },
        { x: pivot.x - width / 2, y: pivot.y + height / 2 }
    ].map((corner) => rotateAround(corner, pivot, degrees));
}

function inside(point: Point): boolean {
    const slack = 1e-9;
    return (
        point.x >= -slack &&
        point.y >= -slack &&
        point.x <= WIDTH + slack &&
        point.y <= HEIGHT + slack
    );
}

describe('fitting a tilted frame', () => {
    it.each([0.5, 3, -7.2, 15, -30, 45])(
        'at %s° all frame corners lie inside the document',
        (degrees) => {
            const frame = fitRotatedFrame(WIDTH, HEIGHT, degrees, WIDTH / HEIGHT);
            expect(frameCorners(frame.width, frame.height, degrees).every(inside)).toBe(true);
        }
    );

    it.each([3, -12, 30])('at %s° a frame one pixel larger already sticks out', (degrees) => {
        const frame = fitRotatedFrame(WIDTH, HEIGHT, degrees, WIDTH / HEIGHT);
        const grown = frameCorners(frame.width + 2, frame.height + 2, degrees);
        expect(grown.every(inside)).toBe(false);
    });

    it('keeps the aspect ratio it was given', () => {
        const frame = fitRotatedFrame(WIDTH, HEIGHT, 10, 1);
        expect(Math.abs(frame.width - frame.height)).toBeLessThanOrEqual(1);
    });

    it('without tilt covers the whole document', () => {
        expect(fitRotatedFrame(WIDTH, HEIGHT, 0, WIDTH / HEIGHT)).toEqual({
            width: WIDTH,
            height: HEIGHT
        });
    });
});

describe('moving the frame in a rotated document', () => {
    const RECT = { x: 150, y: 110, width: 100, height: 80 };

    it.each([5, -12, 30])('at %s° a move past the edge stops the frame at the edge', (degrees) => {
        const offset = clampFrameOffset(RECT, { x: 900, y: -700 }, WIDTH, HEIGHT, degrees);
        const moved = { ...RECT, x: RECT.x + offset.x, y: RECT.y + offset.y };
        const further = { ...moved, x: moved.x + 1, y: moved.y - 1 };

        expect(frameInsideDocument(moved, WIDTH, HEIGHT, degrees)).toBe(true);
        expect(frameInsideDocument(further, WIDTH, HEIGHT, degrees)).toBe(false);
    });

    it('a move that leaves the frame inside the document is unchanged', () => {
        const offset = clampFrameOffset(RECT, { x: 7, y: -4 }, WIDTH, HEIGHT, 10);
        expect(offset.x).toBeCloseTo(7, 9);
        expect(offset.y).toBeCloseTo(-4, 9);
    });

    it('without tilt clamps the frame to the canvas edge', () => {
        expect(clampFrameOffset(RECT, { x: 900, y: -700 }, WIDTH, HEIGHT, 0)).toEqual({
            x: WIDTH - RECT.x - RECT.width,
            y: -RECT.y
        });
    });
});

describe('dragging within the document', () => {
    const inBox = (point: Point) => point.x <= 100 && point.y <= 100;

    it('reaches the edge and slides along it', () => {
        const end = constrainDrag({ x: 10, y: 10 }, { x: 500, y: 50 }, inBox);
        expect(end.x).toBeCloseTo(100, 6);
        expect(end.y).toBeCloseTo(50, 6);
        expect(inBox(end)).toBe(true);
    });

    it('an allowed point stays as it is', () => {
        expect(constrainDrag({ x: 10, y: 10 }, { x: 60, y: 70 }, inBox)).toEqual({ x: 60, y: 70 });
    });
});

describe('horizon line tilt', () => {
    it('a line going down and to the right is tilted positively', () => {
        expect(straightenAngle({ x: 0, y: 0 }, { x: 100, y: 10 })).toBeCloseTo(5.71, 2);
    });

    it('the drawing direction does not matter', () => {
        expect(straightenAngle({ x: 100, y: 10 }, { x: 0, y: 0 })).toBeCloseTo(5.71, 2);
    });

    it('a nearly vertical line is straightened to vertical', () => {
        expect(straightenAngle({ x: 0, y: 0 }, { x: 5, y: 100 })).toBeCloseTo(-2.86, 2);
    });

    it('a single point has no tilt', () => {
        expect(straightenAngle({ x: 3, y: 3 }, { x: 3.2, y: 3.1 })).toBeNull();
    });
});
