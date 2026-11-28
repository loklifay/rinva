import type { Assistant, AssistantKind, BrushPoint, Point } from '#lib/types/designer.js';

/**
 * Drawing assistants: geometry, stroke projection and assistant choice at stroke start.
 * Pure functions of document coordinates; the canvas decides when they apply.
 */

export const ASSISTANT_KINDS: readonly AssistantKind[] = [
    'ruler',
    'parallel',
    'infinite',
    'perspective',
    'ellipse',
    'concentric',
    'focal'
];

/** Number of handles allowed for an assistant of `kind`. */
export function handleRange(kind: AssistantKind): { min: number; max: number } {
    switch (kind) {
        case 'ruler':
        case 'parallel':
        case 'infinite':
            return { min: 2, max: 2 };
        case 'perspective':
            return { min: 1, max: 3 };
        case 'ellipse':
        case 'concentric':
            return { min: 3, max: 3 };
        case 'focal':
            return { min: 1, max: 1 };
    }
}

/**
 * Upper bound on assistants so choosing one at stroke start stays fast; it guards against
 * oversized project files.
 */
const MAX_ASSISTANTS = 256;

/** A ruler or ellipse axis shorter than this (document pixels) has no direction. */
const MIN_LENGTH = 1e-3;

/**
 * Distance in screen pixels the cursor must move from the press before an assistant is chosen
 * by direction.
 */
export const DECIDE_SCREEN_PX = 6;

/** An assistant ellipse in explicit form. */
export interface EllipseGeometry {
    center: Point;
    radiusX: number;
    radiusY: number;
    /** Major axis angle in radians. */
    angle: number;
}

/**
 * Constraint a stroke snaps to: a line with an allowed parameter range, or an ellipse.
 */
export type Constraint =
    | { kind: 'line'; origin: Point; direction: Point; from: number; to: number }
    | ({ kind: 'ellipse' } & EllipseGeometry);

function sub(a: Point, b: Point): Point {
    return { x: a.x - b.x, y: a.y - b.y };
}

function length(v: Point): number {
    return Math.hypot(v.x, v.y);
}

function unit(v: Point): Point | null {
    const size = length(v);
    return size > MIN_LENGTH ? { x: v.x / size, y: v.y / size } : null;
}

function line(origin: Point, direction: Point | null): Constraint | null {
    const along = direction && unit(direction);
    return along ? { kind: 'line', origin, direction: along, from: -Infinity, to: Infinity } : null;
}

/**
 * Ellipse from three handles: the centre, the major axis end, and a point whose distance from
 * that axis is the semi-minor axis. The third handle may leave the perpendicular after a skew.
 */
export function ellipseOf(points: readonly Point[]): EllipseGeometry | null {
    const [center, axis, side] = points;
    if (!center || !axis || !side) return null;
    const major = sub(axis, center);
    const radiusX = length(major);
    if (radiusX <= MIN_LENGTH) return null;
    const angle = Math.atan2(major.y, major.x);
    const offset = sub(side, center);
    const radiusY = Math.abs(-Math.sin(angle) * offset.x + Math.cos(angle) * offset.y);
    if (radiusY <= MIN_LENGTH) return null;
    return { center, radiusX, radiusY, angle };
}

/** Minor-axis handle on the perpendicular to the major axis, where editing places it. */
export function minorHandle(center: Point, axis: Point, radiusY: number): Point {
    const angle = Math.atan2(axis.y - center.y, axis.x - center.x);
    return {
        x: center.x - Math.sin(angle) * radiusY,
        y: center.y + Math.cos(angle) * radiusY
    };
}

/** Ellipse point in its own coordinates: axes aligned, radii equal to one. */
function toUnitCircle(ellipse: EllipseGeometry, point: Point): Point {
    const offset = sub(point, ellipse.center);
    const cos = Math.cos(ellipse.angle);
    const sin = Math.sin(ellipse.angle);
    return {
        x: (cos * offset.x + sin * offset.y) / ellipse.radiusX,
        y: (-sin * offset.x + cos * offset.y) / ellipse.radiusY
    };
}

function fromUnitCircle(ellipse: EllipseGeometry, point: Point): Point {
    const x = point.x * ellipse.radiusX;
    const y = point.y * ellipse.radiusY;
    const cos = Math.cos(ellipse.angle);
    const sin = Math.sin(ellipse.angle);
    return { x: ellipse.center.x + cos * x - sin * y, y: ellipse.center.y + sin * x + cos * y };
}

/**
 * Lines a perspective stroke from `start` snaps to: rays to the vanishing points, plus
 * non-converging edges (horizontal and vertical for one point, horizon perpendicular for two).
 */
function perspectiveLines(points: readonly Point[], start: Point): Constraint[] {
    const lines = points.map((point) => line(start, sub(point, start)));
    if (points.length === 1) {
        lines.push(line(start, { x: 1, y: 0 }), line(start, { x: 0, y: 1 }));
    } else if (points.length === 2) {
        const horizon = sub(points[1], points[0]);
        lines.push(line(start, { x: -horizon.y, y: horizon.x }));
    }
    return lines.filter((item) => item !== null);
}

/** Constraints an assistant offers to a stroke started at `start`. */
export function constraintsAt(assistant: Assistant, start: Point): Constraint[] {
    const points = assistant.points;
    switch (assistant.kind) {
        case 'ruler': {
            const [a, b] = points;
            const along = unit(sub(b, a));
            return along
                ? [{ kind: 'line', origin: a, direction: along, from: 0, to: length(sub(b, a)) }]
                : [];
        }
        case 'infinite': {
            const constraint = line(points[0], sub(points[1], points[0]));
            return constraint ? [constraint] : [];
        }
        case 'parallel': {
            const constraint = line(start, sub(points[1], points[0]));
            return constraint ? [constraint] : [];
        }
        case 'perspective':
            return perspectiveLines(points, start);
        case 'focal': {
            const constraint = line(start, sub(start, points[0]));
            return constraint ? [constraint] : [];
        }
        case 'ellipse': {
            const ellipse = ellipseOf(points);
            return ellipse ? [{ kind: 'ellipse', ...ellipse }] : [];
        }
        case 'concentric': {
            const ellipse = ellipseOf(points);
            if (!ellipse) return [];
            const scale = length(toUnitCircle(ellipse, start));
            if (scale * Math.min(ellipse.radiusX, ellipse.radiusY) <= MIN_LENGTH) return [];
            return [
                {
                    kind: 'ellipse',
                    ...ellipse,
                    radiusX: ellipse.radiusX * scale,
                    radiusY: ellipse.radiusY * scale
                }
            ];
        }
    }
}

/**
 * Constraint point for a stroke point. An ellipse is projected along the ray from its centre;
 * the nearest point jumps between arcs near the centre of an elongated ellipse.
 */
export function projectOnto(constraint: Constraint, point: Point): Point {
    if (constraint.kind === 'line') {
        const { origin, direction } = constraint;
        const offset = sub(point, origin);
        const t = Math.min(
            constraint.to,
            Math.max(constraint.from, offset.x * direction.x + offset.y * direction.y)
        );
        return { x: origin.x + direction.x * t, y: origin.y + direction.y * t };
    }
    const local = toUnitCircle(constraint, point);
    const size = length(local);
    const onCircle = size > 0 ? { x: local.x / size, y: local.y / size } : { x: 1, y: 0 };
    return fromUnitCircle(constraint, onCircle);
}

/**
 * Distance from a point to the assistant's solid line. Vanishing and focal points have no
 * line, so their handles are used.
 */
export function distanceToAssistant(assistant: Assistant, point: Point): number {
    const kind =
        assistant.kind === 'parallel'
            ? 'infinite'
            : assistant.kind === 'concentric'
              ? 'ellipse'
              : assistant.kind;
    if (kind === 'perspective' || kind === 'focal') return Infinity;
    const [constraint] = constraintsAt({ ...assistant, kind }, point);
    if (!constraint) return Infinity;
    return length(sub(projectOnto(constraint, point), point));
}

/**
 * Constraint chosen by a stroke from `start` once it reaches `current`: the closest one, as in
 * Krita. The distance reflects both direction and how far the stroke must move.
 */
export function pickConstraint(
    assistants: readonly Assistant[],
    start: Point,
    current: Point
): Constraint | null {
    let best: Constraint | null = null;
    let bestDistance = Infinity;
    for (const assistant of assistants) {
        for (const constraint of constraintsAt(assistant, start)) {
            const distance = length(sub(projectOnto(constraint, current), current));
            if (distance < bestDistance) {
                best = constraint;
                bestDistance = distance;
            }
        }
    }
    return best;
}

/** Tool calls the canvas forwards stroke points to. */
export interface StrokeSink {
    down(point: BrushPoint, event: PointerEvent): void;
    move(point: BrushPoint, event: PointerEvent): void;
}

/**
 * A stroke under assistants.
 *
 * The assistant is chosen by direction, known once the cursor moves [`DECIDE_SCREEN_PX`] from
 * the press. Until then the press is held back and the tool sees nothing. A click without a
 * drag passes through unchanged, as do all points when `assistants` is empty.
 */
export class AssistantStroke {
    private held: { point: BrushPoint; event: PointerEvent } | null = null;
    private constraint: Constraint | null = null;
    private readonly assistants: readonly Assistant[];
    private readonly zoom: number;
    private readonly sink: StrokeSink;

    constructor(assistants: readonly Assistant[], zoom: number, sink: StrokeSink) {
        this.assistants = assistants;
        this.zoom = zoom;
        this.sink = sink;
    }

    begin(point: BrushPoint, event: PointerEvent): void {
        if (this.assistants.length === 0) {
            this.sink.down(point, event);
            return;
        }
        this.held = { point, event };
    }

    move(point: BrushPoint, event: PointerEvent): void {
        const held = this.held;
        if (held) {
            const travel = length(sub(point, held.point)) * Math.max(this.zoom, MIN_LENGTH);
            if (travel < DECIDE_SCREEN_PX) return;
            this.held = null;
            this.constraint = pickConstraint(this.assistants, held.point, point);
            this.sink.down(this.snap(held.point), held.event);
        }
        this.sink.move(this.snap(point), event);
    }

    /** Release point; a held-back press is emitted before it as a click. */
    end(point: BrushPoint): BrushPoint {
        const held = this.held;
        if (held) {
            this.held = null;
            this.sink.down(held.point, held.event);
            return held.point;
        }
        return this.snap(point);
    }

    private snap(point: BrushPoint): BrushPoint {
        return this.constraint ? { ...point, ...projectOnto(this.constraint, point) } : point;
    }
}

function isPoint(value: unknown): value is Point {
    if (typeof value !== 'object' || value === null) return false;
    const { x, y } = value as Record<string, unknown>;
    return (
        typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)
    );
}

function isKind(value: unknown): value is AssistantKind {
    return ASSISTANT_KINDS.includes(value as AssistantKind);
}

/** An assistant that has a direction; without one there is nothing to snap to. */
function isUsable(assistant: Assistant): boolean {
    const { kind, points } = assistant;
    if (kind === 'ellipse' || kind === 'concentric') return ellipseOf(points) !== null;
    if (kind === 'ruler' || kind === 'parallel' || kind === 'infinite') {
        return length(sub(points[1], points[0])) > MIN_LENGTH;
    }
    return true;
}

/**
 * Assistants from a project file, parsed leniently like global light: a corrupt assistant is
 * dropped and the project still opens. Projects without the field get an empty list.
 */
export function normalizeAssistants(value: unknown): Assistant[] {
    if (!Array.isArray(value)) return [];
    const ids = new Set<string>();
    const assistants: Assistant[] = [];
    for (const item of value) {
        if (assistants.length >= MAX_ASSISTANTS) break;
        if (typeof item !== 'object' || item === null) continue;
        const { id, kind, points } = item as Record<string, unknown>;
        if (typeof id !== 'string' || ids.has(id) || !isKind(kind)) continue;
        if (!Array.isArray(points) || !points.every(isPoint)) continue;
        const range = handleRange(kind);
        if (points.length < range.min || points.length > range.max) continue;
        const assistant: Assistant = {
            id,
            kind,
            points: points.map((point) => ({ x: point.x, y: point.y }))
        };
        if (!isUsable(assistant)) continue;
        ids.add(id);
        assistants.push(assistant);
    }
    return assistants;
}
