import { describe, it, expect } from 'vitest';
import type { Point } from '#lib/types/designer.js';
import {
    adjustShape,
    constrainShape,
    recognizeShape,
    shapeOutline,
    type QuickShape
} from './quickShape';

/** Deterministic hand jitter so the test does not flake. */
function wobble(points: Point[], amount: number): Point[] {
    return points.map((point, index) => ({
        x: point.x + Math.sin(index * 1.7) * amount,
        y: point.y + Math.cos(index * 2.3) * amount
    }));
}

function polyline(corners: Point[], perSide: number): Point[] {
    const points: Point[] = [];
    for (let i = 0; i < corners.length - 1; i++) {
        for (let step = 0; step < perSide; step++) {
            const t = step / perSide;
            points.push({
                x: corners[i].x + (corners[i + 1].x - corners[i].x) * t,
                y: corners[i].y + (corners[i + 1].y - corners[i].y) * t
            });
        }
    }
    points.push(corners[corners.length - 1]);
    return points;
}

function ellipse(cx: number, cy: number, rx: number, ry: number, angle: number, count = 80) {
    const points: Point[] = [];
    for (let i = 0; i <= count; i++) {
        const t = (i / count) * Math.PI * 2;
        const x = Math.cos(t) * rx;
        const y = Math.sin(t) * ry;
        points.push({
            x: cx + x * Math.cos(angle) - y * Math.sin(angle),
            y: cy + x * Math.sin(angle) + y * Math.cos(angle)
        });
    }
    return points;
}

function kind(shape: QuickShape | null): string | null {
    return shape?.kind ?? null;
}

describe('QuickShape shape recognition', () => {
    it('a nearly straight stroke becomes a line between its ends', () => {
        const shape = recognizeShape(
            wobble(
                polyline(
                    [
                        { x: 10, y: 10 },
                        { x: 210, y: 60 }
                    ],
                    50
                ),
                2
            )
        );

        expect(shape?.kind).toBe('line');
        if (shape?.kind !== 'line') return;
        expect(shape.from.x).toBeCloseTo(10, -1);
        expect(shape.to.x).toBeCloseTo(210, -1);
    });

    it('a hand-drawn circle and a rotated ellipse become an ellipse with the same axes', () => {
        const circle = recognizeShape(wobble(ellipse(100, 100, 60, 60, 0), 2));
        const oval = recognizeShape(wobble(ellipse(200, 150, 120, 50, Math.PI / 6), 2));

        expect(kind(circle)).toBe('ellipse');
        expect(oval?.kind).toBe('ellipse');
        if (oval?.kind !== 'ellipse') return;
        expect(oval.radiusX).toBeCloseTo(120, -1);
        expect(oval.radiusY).toBeCloseTo(50, -1);
        expect(oval.center.x).toBeCloseTo(200, -1);
        expect(Math.abs(Math.sin(oval.angle - Math.PI / 6))).toBeLessThan(0.1);
    });

    it('a closed quadrilateral becomes a rotated rectangle', () => {
        const turn = Math.PI / 8;
        const corner = (x: number, y: number) => ({
            x: 150 + x * Math.cos(turn) - y * Math.sin(turn),
            y: 150 + x * Math.sin(turn) + y * Math.cos(turn)
        });
        const square = [corner(-80, -50), corner(80, -50), corner(80, 50), corner(-80, 50)];
        const shape = recognizeShape(wobble(polyline([...square, square[0]], 30), 1.5));

        expect(shape?.kind).toBe('rectangle');
        if (shape?.kind !== 'rectangle') return;
        expect(shape.width).toBeCloseTo(160, -1);
        expect(shape.height).toBeCloseTo(100, -1);
        expect(Math.abs(Math.sin(2 * (shape.angle - turn)))).toBeLessThan(0.1);
    });

    it('a closed stroke with three corners becomes a triangle', () => {
        const corners = [
            { x: 100, y: 20 },
            { x: 190, y: 180 },
            { x: 10, y: 180 }
        ];
        const shape = recognizeShape(wobble(polyline([...corners, corners[0]], 30), 1.5));

        expect(shape?.kind).toBe('triangle');
        if (shape?.kind !== 'triangle') return;
        expect(shape.points).toHaveLength(3);
    });

    it('an open polyline stays a polyline with its own vertices', () => {
        const corners = [
            { x: 0, y: 0 },
            { x: 100, y: 80 },
            { x: 200, y: 0 },
            { x: 300, y: 80 }
        ];
        const shape = recognizeShape(wobble(polyline(corners, 30), 1));

        expect(shape?.kind).toBe('polyline');
        if (shape?.kind !== 'polyline') return;
        expect(shape.closed).toBe(false);
        expect(shape.points).toHaveLength(4);
    });

    it('a scribble and a dot are not recognized as shapes', () => {
        const scribble: Point[] = [];
        for (let i = 0; i < 200; i++) {
            scribble.push({ x: 100 + Math.sin(i * 0.9) * 60 + i, y: 100 + Math.cos(i * 1.3) * 60 });
        }

        expect(recognizeShape(scribble)).toBeNull();
        expect(
            recognizeShape([
                { x: 5, y: 5 },
                { x: 6, y: 6 }
            ])
        ).toBeNull();
    });
});

describe('editing a recognized shape', () => {
    it('dragging from the center twice as far and a quarter turn rotates and enlarges the ellipse', () => {
        const shape: QuickShape = {
            kind: 'ellipse',
            center: { x: 0, y: 0 },
            radiusX: 40,
            radiusY: 20,
            angle: 0
        };
        const moved = adjustShape(shape, { x: 50, y: 0 }, { x: 0, y: 100 }, false);

        expect(moved.kind).toBe('ellipse');
        if (moved.kind !== 'ellipse') return;
        expect(moved.radiusX).toBeCloseTo(80);
        expect(moved.radiusY).toBeCloseTo(40);
        expect(moved.angle).toBeCloseTo(Math.PI / 2);
    });

    it('the line end follows the pointer, and with Shift snaps to a multiple of 15°', () => {
        const line: QuickShape = { kind: 'line', from: { x: 0, y: 0 }, to: { x: 100, y: 0 } };
        const free = adjustShape(line, { x: 100, y: 0 }, { x: 100, y: 12 }, false);
        const snapped = adjustShape(line, { x: 100, y: 0 }, { x: 100, y: 12 }, true);

        expect(free).toEqual({ kind: 'line', from: { x: 0, y: 0 }, to: { x: 100, y: 12 } });
        expect(snapped.kind).toBe('line');
        if (snapped.kind !== 'line') return;
        expect(snapped.to.y).toBeCloseTo(0);
        expect(snapped.to.x).toBeCloseTo(Math.hypot(100, 12));
    });

    it('Shift turns an ellipse into a circle and a rectangle into a square', () => {
        const circle = constrainShape({
            kind: 'ellipse',
            center: { x: 0, y: 0 },
            radiusX: 60,
            radiusY: 40,
            angle: 0.3
        });
        const square = constrainShape({
            kind: 'rectangle',
            center: { x: 0, y: 0 },
            width: 80,
            height: 50,
            angle: 0.1
        });

        expect(circle).toMatchObject({ radiusX: 50, radiusY: 50 });
        expect(square).toMatchObject({ width: 80, height: 80, angle: 0 });
    });

    it('the outline of a closed shape returns to the first point', () => {
        const outline = shapeOutline({
            kind: 'rectangle',
            center: { x: 50, y: 50 },
            width: 20,
            height: 10,
            angle: 0
        });

        expect(outline).toHaveLength(5);
        expect(outline[0]).toEqual({ x: 40, y: 45 });
        expect(outline[4]).toEqual(outline[0]);
    });
});
