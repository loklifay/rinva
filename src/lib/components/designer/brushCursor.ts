import type { Point } from '#lib/types/designer.js';
import { docMatrix, type ViewState } from './viewTransform';

/** Pixels the stamp will take from under the source crosshair. */
export interface CursorSample {
    image: CanvasImageSource;
    /** Source point in document pixels. */
    x: number;
    y: number;
    /** View used to rotate, mirror and scale the imprint like the document beneath it. */
    view: ViewState;
}

/** Brush ring in canvas CSS pixels. */
export interface BrushCursor {
    x: number;
    y: number;
    radius: number;
    /** Major axis rotation in degrees. */
    angle: number;
    /** Roundness in percent; 100 is a circle. */
    roundness: number;
    /** Edge hardness in percent; 100 is a brush with no soft edge. */
    hardness: number;
    /** Point the stamp samples pixels from. */
    source: Point | null;
    sample: CursorSample | null;
    /** Caption under the ring showing the values during a quick brush adjustment. */
    label: string | null;
}

/** A ring smaller than this is lost under the cursor, so a crosshair is drawn instead. */
const MIN_RING_RADIUS = 3;
const CROSS_ARM = 5;

/**
 * The inner hardness dash is drawn only with room between it, the outer ring and the centre.
 */
const MIN_HARDNESS_RING_RADIUS = 12;
const MIN_HARDNESS_GAP = 3;

/** The source imprint is translucent so the document under the brush shows through. */
const SAMPLE_ALPHA = 0.5;

/**
 * Dark underlay beneath the light line so the ring reads on white and black.
 */
function strokeTwoTone(ctx: CanvasRenderingContext2D, trace: () => void): void {
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.beginPath();
    trace();
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.beginPath();
    trace();
    ctx.stroke();
}

function cross(ctx: CanvasRenderingContext2D, x: number, y: number, arm: number): void {
    ctx.moveTo(x - arm, y);
    ctx.lineTo(x + arm, y);
    ctx.moveTo(x, y - arm);
    ctx.lineTo(x, y + arm);
}

/** Same limits as the size and hardness fields in the options bar. */
const MAX_BRUSH_SIZE = 500;
/** Hardness percent per screen pixel of vertical drag. */
const HARDNESS_PER_PIXEL = 0.5;

/**
 * Size and hardness after an Alt+right-button drag of `dx`, `dy` screen pixels. The ring edge
 * follows the cursor horizontally; dragging up hardens the brush.
 */
export function adjustBrush(
    start: { size: number; hardness: number },
    dx: number,
    dy: number,
    zoom: number
): { size: number; hardness: number } {
    const size = Math.round(start.size + (dx * 2) / Math.max(0.01, zoom));
    const hardness = Math.round(start.hardness - dy * HARDNESS_PER_PIXEL);
    return {
        size: Math.max(1, Math.min(MAX_BRUSH_SIZE, size)),
        hardness: Math.max(0, Math.min(100, hardness))
    };
}

/** Radius of the hardness dash; `null` when it is not drawn. */
export function hardnessRingRadius(radius: number, hardness: number): number | null {
    if (hardness >= 100 || radius < MIN_HARDNESS_RING_RADIUS) return null;
    const inner = radius * (Math.max(0, hardness) / 100);
    if (inner < MIN_HARDNESS_GAP || radius - inner < MIN_HARDNESS_GAP) return null;
    return inner;
}

/**
 * Source imprint under the ring. Only the square around the source is copied, to keep each
 * mouse move cheap.
 */
function drawSample(
    ctx: CanvasRenderingContext2D,
    cursor: BrushCursor,
    sample: CursorSample,
    trace: () => void
): void {
    const reach = cursor.radius / Math.max(0.01, sample.view.zoom);
    const [a, b, c, d] = docMatrix({ ...sample.view, centerX: 0, centerY: 0 });
    ctx.save();
    ctx.beginPath();
    trace();
    ctx.clip();
    ctx.globalAlpha = SAMPLE_ALPHA;
    ctx.imageSmoothingEnabled = sample.view.zoom < 1;
    ctx.translate(cursor.x, cursor.y);
    ctx.transform(a, b, c, d, 0, 0);
    ctx.drawImage(
        sample.image,
        sample.x - reach,
        sample.y - reach,
        reach * 2,
        reach * 2,
        -reach,
        -reach,
        reach * 2,
        reach * 2
    );
    ctx.restore();
}

function drawLabel(ctx: CanvasRenderingContext2D, cursor: BrushCursor, text: string): void {
    const top = cursor.y + Math.max(cursor.radius, MIN_RING_RADIUS) + 8;
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const width = ctx.measureText(text).width + 12;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
    ctx.fillRect(cursor.x - width / 2, top, width, 18);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fillText(text, cursor.x, top + 3);
}

export function drawBrushCursor(
    ctx: CanvasRenderingContext2D,
    cursor: BrushCursor,
    dpr: number
): void {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';

    if (cursor.radius < MIN_RING_RADIUS) {
        strokeTwoTone(ctx, () => cross(ctx, cursor.x, cursor.y, CROSS_ARM));
    } else {
        const squeeze = Math.max(0.01, Math.min(1, cursor.roundness / 100));
        const rotation = (cursor.angle * Math.PI) / 180;
        const ring = (radius: number) => () =>
            ctx.ellipse(cursor.x, cursor.y, radius, radius * squeeze, rotation, 0, Math.PI * 2);

        if (cursor.sample) drawSample(ctx, cursor, cursor.sample, ring(cursor.radius));
        strokeTwoTone(ctx, ring(cursor.radius));

        const inner = hardnessRingRadius(cursor.radius, cursor.hardness);
        if (inner !== null) {
            ctx.setLineDash([3, 3]);
            strokeTwoTone(ctx, ring(inner));
            ctx.setLineDash([]);
        }
    }

    if (cursor.source) {
        const { x, y } = cursor.source;
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
        ctx.beginPath();
        cross(ctx, x, y, CROSS_ARM + 2);
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255, 110, 110, 0.95)';
        ctx.beginPath();
        cross(ctx, x, y, CROSS_ARM + 2);
        ctx.stroke();
    }

    if (cursor.label) drawLabel(ctx, cursor, cursor.label);
    ctx.restore();
}
