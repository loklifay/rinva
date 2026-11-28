import { describe, it, expect } from 'vitest';
import type { Assistant, AssistantKind, BrushPoint, Point } from '#lib/types/designer.js';
import {
    AssistantStroke,
    constraintsAt,
    ellipseOf,
    normalizeAssistants,
    pickConstraint,
    projectOnto
} from './assistants';

function assistant(kind: AssistantKind, ...points: Point[]): Assistant {
    return { id: kind, kind, points };
}

function point(x: number, y: number, pressure = 1): BrushPoint {
    return { x, y, pressure };
}

/** Projects a point onto the assistant's single constraint for a stroke from `start`. */
function snapped(item: Assistant, start: Point, at: Point): Point {
    const [constraint] = constraintsAt(item, start);
    return projectOnto(constraint, at);
}

function expectPoint(actual: Point, expected: Point): void {
    expect(actual.x).toBeCloseTo(expected.x, 6);
    expect(actual.y).toBeCloseTo(expected.y, 6);
}

describe('projection onto an assistant', () => {
    it('a ruler guides along its segment and does not let the stroke past the ends', () => {
        const ruler = assistant('ruler', { x: 0, y: 0 }, { x: 100, y: 0 });

        expectPoint(snapped(ruler, { x: 10, y: 30 }, { x: 40, y: 12 }), { x: 40, y: 0 });
        expectPoint(snapped(ruler, { x: 10, y: 30 }, { x: 180, y: 5 }), { x: 100, y: 0 });
    });

    it('an infinite ruler continues past the handles', () => {
        const infinite = assistant('infinite', { x: 0, y: 0 }, { x: 10, y: 10 });

        expectPoint(snapped(infinite, { x: 0, y: 0 }, { x: 300, y: 200 }), { x: 250, y: 250 });
    });

    it('parallel rulers guide through the stroke start along the handles', () => {
        const parallel = assistant('parallel', { x: 0, y: 0 }, { x: 100, y: 0 });

        expectPoint(snapped(parallel, { x: 20, y: 70 }, { x: 90, y: 60 }), { x: 90, y: 70 });
    });

    it('a focal point guides along the ray through the stroke start', () => {
        const focal = assistant('focal', { x: 0, y: 0 });

        expectPoint(snapped(focal, { x: 10, y: 10 }, { x: 40, y: 20 }), { x: 30, y: 30 });
    });

    it('an ellipse guides along itself, a concentric one along a similar ellipse through the stroke start', () => {
        const ellipse = assistant('ellipse', { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 50 });
        const concentric = { ...ellipse, kind: 'concentric' as const };

        expectPoint(snapped(ellipse, { x: 0, y: 0 }, { x: 0, y: 10 }), { x: 0, y: 50 });
        expectPoint(snapped(ellipse, { x: 0, y: 0 }, { x: 300, y: 0 }), { x: 100, y: 0 });
        expectPoint(snapped(concentric, { x: 50, y: 0 }, { x: 0, y: 90 }), { x: 0, y: 25 });
    });

    it('a rotated ellipse keeps its axes under projection', () => {
        const turned = assistant('ellipse', { x: 0, y: 0 }, { x: 0, y: 100 }, { x: 40, y: 0 });

        expect(ellipseOf(turned.points)).toEqual({
            center: { x: 0, y: 0 },
            radiusX: 100,
            radiusY: 40,
            angle: Math.PI / 2
        });
        expectPoint(snapped(turned, { x: 0, y: 0 }, { x: 0, y: -7 }), { x: 0, y: -100 });
        expectPoint(snapped(turned, { x: 0, y: 0 }, { x: 3, y: 0 }), { x: 40, y: 0 });
    });

    it('one-point perspective offers a ray, a horizontal and a vertical', () => {
        const one = assistant('perspective', { x: 100, y: 0 });

        expect(
            constraintsAt(one, { x: 0, y: 0 }).map((c) => c.kind === 'line' && c.direction)
        ).toEqual([
            { x: 1, y: 0 },
            { x: 1, y: 0 },
            { x: 0, y: 1 }
        ]);
    });

    it('with two points the horizontal is replaced by a perpendicular to the horizon, with three only rays remain', () => {
        const two = assistant('perspective', { x: -100, y: 0 }, { x: 100, y: 0 });
        const three = assistant(
            'perspective',
            { x: -100, y: 0 },
            { x: 100, y: 0 },
            { x: 0, y: 500 }
        );

        const lines = constraintsAt(two, { x: 0, y: 50 });
        expect(lines).toHaveLength(3);
        expectPoint(projectOnto(lines[2], { x: 30, y: 90 }), { x: 0, y: 90 });
        expect(constraintsAt(three, { x: 0, y: 50 })).toHaveLength(3);
    });
});

describe('choosing an assistant by the stroke start', () => {
    const horizontal = assistant('parallel', { x: 0, y: 0 }, { x: 100, y: 0 });
    const vertical = assistant('parallel', { x: 0, y: 0 }, { x: 0, y: 100 });

    it('the assistant the stroke ran along is chosen', () => {
        const start = { x: 50, y: 50 };

        const across = pickConstraint([horizontal, vertical], start, { x: 52, y: 58 });
        const along = pickConstraint([horizontal, vertical], start, { x: 58, y: 51 });

        expectPoint(projectOnto(across!, { x: 70, y: 90 }), { x: 50, y: 90 });
        expectPoint(projectOnto(along!, { x: 70, y: 90 }), { x: 70, y: 50 });
    });

    it('for perspective the vanishing point the stroke is aimed at is chosen', () => {
        const two = assistant('perspective', { x: -1000, y: 0 }, { x: 1000, y: 0 });
        const start = { x: 0, y: 200 };

        const right = pickConstraint([two], start, { x: 8, y: 198 });

        expectPoint(projectOnto(right!, { x: 500, y: 100 }), { x: 500, y: 100 });
    });

    it('a distant ruler yields to the one under the stroke', () => {
        const near = assistant('ruler', { x: 0, y: 10 }, { x: 200, y: 10 });
        const far = assistant('ruler', { x: 0, y: 150 }, { x: 200, y: 150 });

        const chosen = pickConstraint([far, near], { x: 20, y: 12 }, { x: 30, y: 12 });

        expectPoint(projectOnto(chosen!, { x: 60, y: 40 }), { x: 60, y: 10 });
    });

    it('with no assistants there is nothing to choose from', () => {
        expect(pickConstraint([], { x: 0, y: 0 }, { x: 10, y: 0 })).toBeNull();
    });
});

describe('stroke under assistants', () => {
    const event = {} as PointerEvent;

    function record(assistants: Assistant[], zoom = 1) {
        const calls: string[] = [];
        const stroke = new AssistantStroke(assistants, zoom, {
            down: (at) => calls.push(`down ${at.x},${at.y}`),
            move: (at) => calls.push(`move ${at.x},${at.y}`)
        });
        return { calls, stroke };
    }

    it('with no assistants points pass through immediately and unchanged', () => {
        const { calls, stroke } = record([]);

        stroke.begin(point(10, 10), event);
        stroke.move(point(11, 13), event);
        const end = stroke.end(point(12, 15));

        expect(calls).toEqual(['down 10,10', 'move 11,13']);
        expect(end).toEqual(point(12, 15));
    });

    it('a press waits for a direction, then the whole stroke snaps to the assistant', () => {
        const { calls, stroke } = record([assistant('parallel', { x: 0, y: 0 }, { x: 1, y: 0 })]);

        stroke.begin(point(10, 10, 0.4), event);
        stroke.move(point(12, 11), event);
        stroke.move(point(20, 12), event);
        const end = stroke.end({ ...point(40, 3, 0.7), tilt: 0.5, time: 120 });

        expect(calls).toEqual(['down 10,10', 'move 20,10']);
        expect(end).toEqual({ ...point(40, 10, 0.7), tilt: 0.5, time: 120 });
    });

    it('the direction threshold is measured on screen: a smaller move is enough when zoomed in', () => {
        const { calls, stroke } = record([assistant('focal', { x: 0, y: 0 })], 4);

        stroke.begin(point(10, 0), event);
        stroke.move(point(12, 1), event);

        expect(calls).toEqual(['down 10,0', 'move 12,0']);
    });

    it('a click without a drag is passed through as is', () => {
        const { calls, stroke } = record([assistant('focal', { x: 0, y: 0 })]);

        stroke.begin(point(10, 5), event);
        const end = stroke.end(point(11, 5));

        expect(calls).toEqual(['down 10,5']);
        expect(end).toEqual(point(10, 5));
    });
});

describe('assistants from the project file', () => {
    it('a project without the field opens with no assistants', () => {
        expect(normalizeAssistants(undefined)).toEqual([]);
    });

    it('corrupted and duplicate assistants are dropped, valid ones stay', () => {
        const ruler = assistant('ruler', { x: 0, y: 0 }, { x: 10, y: 0 });

        expect(
            normalizeAssistants([
                ruler,
                ruler,
                { id: 'a', kind: 'spline', points: [] },
                { id: 'b', kind: 'focal', points: [{ x: 1, y: Number.NaN }] },
                { id: 'c', kind: 'perspective', points: [] },
                {
                    id: 'd',
                    kind: 'ruler',
                    points: [
                        { x: 5, y: 5 },
                        { x: 5, y: 5 }
                    ]
                },
                {
                    id: 'e',
                    kind: 'ellipse',
                    points: [
                        { x: 0, y: 0 },
                        { x: 9, y: 0 },
                        { x: 4, y: 0 }
                    ]
                },
                { id: 'f', kind: 'perspective', points: [{ x: 1, y: 2, extra: true }] }
            ])
        ).toEqual([ruler, { id: 'f', kind: 'perspective', points: [{ x: 1, y: 2 }] }]);
    });
});
