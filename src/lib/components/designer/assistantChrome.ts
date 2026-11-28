import type { Assistant, PixelRect, Point } from '#lib/types/designer.js';
import { ellipseOf } from './assistants';

/**
 * Draws assistants and their guides on on-screen layers. The context carries a
 * document-to-device matrix (`applyDocTransform`), so a `1 / zoom` width is one screen pixel.
 */

/**
 * Orange, because cyan is used by guides and magenta by smart guides; assistants must be
 * distinguishable from both.
 */
export const ASSISTANT_COLOR = 'rgba(255, 160, 0, 0.9)';

/** Half the handle side, in screen pixels. */
const HANDLE_SIZE = 4;

/** Length of the focal-point ray and the vanishing-point cross, in screen pixels. */
const MARK_SIZE = 10;

/** Perspective grid rays per vanishing point, one every 5°. */
const PERSPECTIVE_RAYS = 72;

/** Strokes the current path with a width in screen pixels. */
interface Pen {
    ctx: CanvasRenderingContext2D;
    zoom: number;
}

function segment(pen: Pen, from: Point, to: Point): void {
    pen.ctx.moveTo(from.x, from.y);
    pen.ctx.lineTo(to.x, to.y);
}

/** Distance a line from `origin` must be extended to cross the whole visible area. */
function reachOf(view: PixelRect, origin: Point): number {
    const centerX = view.x + view.width / 2;
    const centerY = view.y + view.height / 2;
    return Math.hypot(view.width, view.height) + Math.hypot(origin.x - centerX, origin.y - centerY);
}

/** Line through `a` and `b`, extended past the visible area. */
function infiniteLine(pen: Pen, a: Point, b: Point, view: PixelRect): void {
    const size = Math.hypot(b.x - a.x, b.y - a.y);
    if (size === 0) return;
    const reach = reachOf(view, a);
    const dx = ((b.x - a.x) / size) * reach;
    const dy = ((b.y - a.y) / size) * reach;
    segment(pen, { x: a.x - dx, y: a.y - dy }, { x: a.x + dx, y: a.y + dy });
}

function cross(pen: Pen, at: Point): void {
    const size = MARK_SIZE / pen.zoom;
    segment(pen, { x: at.x - size, y: at.y }, { x: at.x + size, y: at.y });
    segment(pen, { x: at.x, y: at.y - size }, { x: at.x, y: at.y + size });
}

function ellipsePath(pen: Pen, points: readonly Point[], scale: number): void {
    const ellipse = ellipseOf(points);
    if (!ellipse) return;
    const { center, radiusX, radiusY, angle } = ellipse;
    pen.ctx.moveTo(
        center.x + Math.cos(angle) * radiusX * scale,
        center.y + Math.sin(angle) * radiusX * scale
    );
    pen.ctx.ellipse(center.x, center.y, radiusX * scale, radiusY * scale, angle, 0, Math.PI * 2);
}

/** Perspective horizon: through the first two vanishing points, horizontal for a single one. */
function horizon(pen: Pen, points: readonly Point[], view: PixelRect): void {
    const [first, second] = points;
    infiniteLine(pen, first, second ?? { x: first.x + 1, y: first.y }, view);
}

/** Solid part of an assistant: what the stroke snaps to or radiates from. */
function outline(pen: Pen, assistant: Assistant, view: PixelRect): void {
    const [a, b] = assistant.points;
    switch (assistant.kind) {
        case 'ruler':
            segment(pen, a, b);
            break;
        case 'infinite':
        case 'parallel':
            infiniteLine(pen, a, b, view);
            break;
        case 'perspective':
            for (const point of assistant.points) cross(pen, point);
            break;
        case 'focal': {
            const inner = MARK_SIZE / 2 / pen.zoom;
            const outer = (MARK_SIZE * 2) / pen.zoom;
            for (let ray = 0; ray < 8; ray++) {
                const angle = (ray * Math.PI) / 4;
                const cos = Math.cos(angle);
                const sin = Math.sin(angle);
                segment(
                    pen,
                    { x: a.x + cos * inner, y: a.y + sin * inner },
                    { x: a.x + cos * outer, y: a.y + sin * outer }
                );
            }
            break;
        }
        case 'ellipse':
        case 'concentric':
            ellipsePath(pen, assistant.points, 1);
            break;
    }
}

/**
 * Dashed part: hints that are not snap targets: the perspective horizon, the inner ellipse
 * of concentric rulers and the ellipse axis up to the handles.
 */
function hints(pen: Pen, assistant: Assistant, view: PixelRect): void {
    const [center, axis, side] = assistant.points;
    switch (assistant.kind) {
        case 'perspective':
            horizon(pen, assistant.points, view);
            break;
        case 'concentric':
            ellipsePath(pen, assistant.points, 0.5);
            segment(pen, center, axis);
            segment(pen, center, side);
            break;
        case 'ellipse':
            segment(pen, center, axis);
            segment(pen, center, side);
            break;
        default:
            break;
    }
}

/** Whole assistants: the solid part and the dashed hints. */
export function drawAssistants(
    ctx: CanvasRenderingContext2D,
    assistants: readonly Assistant[],
    zoom: number,
    view: PixelRect
): void {
    if (assistants.length === 0) return;
    const pen: Pen = { ctx, zoom: Math.max(zoom, 0.01) };
    ctx.save();
    ctx.strokeStyle = ASSISTANT_COLOR;
    ctx.lineWidth = 1 / pen.zoom;
    ctx.beginPath();
    for (const assistant of assistants) outline(pen, assistant, view);
    ctx.stroke();
    ctx.setLineDash([4 / pen.zoom, 4 / pen.zoom]);
    ctx.beginPath();
    for (const assistant of assistants) hints(pen, assistant, view);
    ctx.stroke();
    ctx.restore();
}

/** Assistant handles; the selected assistant's handles are filled. */
export function drawAssistantHandles(
    ctx: CanvasRenderingContext2D,
    assistant: Assistant,
    zoom: number,
    selected: boolean
): void {
    const size = HANDLE_SIZE / Math.max(zoom, 0.01);
    ctx.save();
    ctx.lineWidth = 1 / Math.max(zoom, 0.01);
    ctx.strokeStyle = ASSISTANT_COLOR;
    ctx.fillStyle = selected ? ASSISTANT_COLOR : 'rgba(0, 0, 0, 0.6)';
    for (const point of assistant.points) {
        ctx.fillRect(point.x - size, point.y - size, size * 2, size * 2);
        ctx.strokeRect(point.x - size, point.y - size, size * 2, size * 2);
    }
    ctx.restore();
}

/** Rays from every vanishing point: the displayed perspective grid. */
export function drawPerspectiveGrid(
    ctx: CanvasRenderingContext2D,
    assistants: readonly Assistant[],
    zoom: number,
    view: PixelRect,
    color: string
): void {
    const points = assistants.flatMap((item) => (item.kind === 'perspective' ? item.points : []));
    if (points.length === 0) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1 / Math.max(zoom, 0.01);
    ctx.beginPath();
    for (const point of points) {
        const reach = reachOf(view, point);
        for (let ray = 0; ray < PERSPECTIVE_RAYS; ray++) {
            const angle = (ray * Math.PI * 2) / PERSPECTIVE_RAYS;
            ctx.moveTo(point.x, point.y);
            ctx.lineTo(point.x + Math.cos(angle) * reach, point.y + Math.sin(angle) * reach);
        }
    }
    ctx.stroke();
    ctx.restore();
}

/**
 * Isometric grid: verticals and lines at ±30° form equilateral triangles of side `step`, as on
 * isometric paper. Clipped to the document bounds like the regular grid.
 */
export function drawIsometricGrid(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    step: number,
    zoom: number,
    color: string
): void {
    const spacing = (step * Math.sqrt(3)) / 2;
    const corners: Point[] = [
        { x: 0, y: 0 },
        { x: width, y: 0 },
        { x: 0, y: height },
        { x: width, y: height }
    ];
    const reach = Math.hypot(width, height);
    const families: { normal: Point; direction: Point }[] = [
        { normal: { x: 1, y: 0 }, direction: { x: 0, y: 1 } },
        { normal: { x: -0.5, y: Math.sqrt(3) / 2 }, direction: { x: Math.sqrt(3) / 2, y: 0.5 } },
        { normal: { x: 0.5, y: Math.sqrt(3) / 2 }, direction: { x: -Math.sqrt(3) / 2, y: 0.5 } }
    ];

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1 / Math.max(zoom, 0.01);
    ctx.beginPath();
    for (const { normal, direction } of families) {
        const offsets = corners.map((corner) => corner.x * normal.x + corner.y * normal.y);
        const first = Math.ceil(Math.min(...offsets) / spacing);
        const last = Math.floor(Math.max(...offsets) / spacing);
        for (let index = first; index <= last; index++) {
            const offset = index * spacing;
            const base = { x: normal.x * offset, y: normal.y * offset };
            ctx.moveTo(base.x - direction.x * reach, base.y - direction.y * reach);
            ctx.lineTo(base.x + direction.x * reach, base.y + direction.y * reach);
        }
    }
    ctx.stroke();
    ctx.restore();
}
