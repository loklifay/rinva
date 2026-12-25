import type {
    Affine,
    PixelRect,
    Point,
    SelectionData,
    ToolMeasure,
    TransformMode
} from '#lib/types/designer.js';
import { context2d } from '../canvas2d';
import { fillChromeText } from '../screenLayers';
import { transformSelectionRaster } from '../selection';
import { applyAffine, invertAffine, multiplyAffine } from '../vectorLayers';
import { drawQuad } from '../quadWarp';
import { HANDLE_CURSORS as RESIZE_CURSORS, type HandleId } from '../handles';

// The frame rotates and takes perspective distortion, so it has its own hit test and resize;
// only the handle cursor map is shared with crop and selection.
export type FrameHandle = HandleId | 'rotate';
type Mode = 'none' | 'scale' | 'rotate' | 'move' | 'warp';

/** Frame corners clockwise from top-left, the order `drawQuad` expects. */
const CORNER_SIGNS: [number, number][] = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1]
];

/** Corners held by an edge-midpoint handle; skew moves them together. */
const EDGE_CORNERS: Partial<Record<FrameHandle, [number, number]>> = {
    tc: [0, 1],
    bc: [3, 2],
    ml: [0, 3],
    mr: [1, 2]
};

const CORNER_INDEX: Partial<Record<FrameHandle, number>> = { tl: 0, tr: 1, br: 2, bl: 3 };

/** Corner that perspective moves in mirror: its neighbor along the top or bottom side. */
const PERSPECTIVE_PARTNER_HORIZONTAL = [1, 0, 3, 2];
/** The same for a vertical drag: the neighbor along the left or right side. */
const PERSPECTIVE_PARTNER_VERTICAL = [3, 2, 1, 0];

/** Corner offset in fractions of the frame sides; zero means an undistorted frame. */
export interface CornerOffset {
    x: number;
    y: number;
}

/** Handle size in screen pixels; it must not grow with zoom. */
const HANDLE_SIZE = 8;
const HANDLE_HIT = 10;
const ROTATE_DISTANCE = 24;
const ANGLE_SNAP = Math.PI / 12;

const HANDLE_CURSORS: Record<FrameHandle, string> = { ...RESIZE_CURSORS, rotate: 'crosshair' };

/** Modes in which handles move quadrilateral corners instead of scaling the frame. */
export const CORNER_MODES: ReadonlySet<TransformMode> = new Set(['skew', 'distort', 'perspective']);

export function flatOffsets(): CornerOffset[] {
    return CORNER_SIGNS.map(() => ({ x: 0, y: 0 }));
}

function midpoint(a: Point, b: Point): Point {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** A frame side is at least one pixel; the sign encodes flipping and is preserved. */
function clampSide(side: number): number {
    return Math.abs(side) < 1 ? (side < 0 ? -1 : 1) : side;
}

function rotate(point: Point, angle: number): Point {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
}

/** Width and height are signed; a negative side is a flip from dragging past the opposite edge. */
export interface Frame {
    cx: number;
    cy: number;
    width: number;
    height: number;
    rotation: number;
}

export function frameAround(box: { x: number; y: number; width: number; height: number }): Frame {
    return {
        cx: box.x + box.width / 2,
        cy: box.y + box.height / 2,
        width: box.width,
        height: box.height,
        rotation: 0
    };
}

/** Matrix that maps the unit square centered at zero onto the frame. */
export function placement(frame: Frame): Affine {
    const cos = Math.cos(frame.rotation);
    const sin = Math.sin(frame.rotation);
    return [
        cos * frame.width,
        sin * frame.width,
        -sin * frame.height,
        cos * frame.height,
        frame.cx,
        frame.cy
    ];
}

/** Corners of the undistorted frame in the document, in `drawQuad` order. */
export function frameCorners(frame: Frame): Point[] {
    const place = placement(frame);
    return CORNER_SIGNS.map(([sx, sy]) => applyAffine(place, { x: sx / 2, y: sy / 2 }));
}

/** A frame cannot express skew, so it is lost; only a differently rotated vector layer has it. */
export function frameFromPlacement([a, b, c, d, e, f]: Affine): Frame {
    const rotation = Math.atan2(b, a);
    return {
        cx: e,
        cy: f,
        width: Math.hypot(a, b),
        height: -Math.sin(rotation) * c + Math.cos(rotation) * d,
        rotation
    };
}

/** Cuts the lifted `bounds` from the mask and places it with the same `paint` as the content. */
export function carrySelection(
    selection: SelectionData,
    bounds: PixelRect,
    width: number,
    height: number,
    paint: (target: OffscreenCanvasRenderingContext2D, piece: OffscreenCanvas) => void
): SelectionData | null {
    return transformSelectionRaster(selection, width, height, width, height, (target, source) => {
        const piece = new OffscreenCanvas(bounds.width, bounds.height);
        context2d(piece).drawImage(source, -bounds.x, -bounds.y);
        paint(target, piece);
    });
}

/** What the frame may do: vector and seams cannot flip, and seams cannot rotate. */
export interface FrameRules {
    flips: boolean;
    rotates: boolean;
}

/** Smart guide snapping, called by the frame on moves and handle drags. */
export interface FrameSnapping {
    move(frame: Frame): void;
    handle(point: Point, handle: HandleId): Point;
}

type Surface = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Yields the transform from the initial position; the owner decides what fits in the frame. */
export class TransformFrame {
    frame: Frame;
    /** Frame at creation; "nothing was done" is checked against it. */
    readonly initial: Frame;
    /** Corner distortion in side fractions, so it follows the frame under scale and rotation. */
    offsets: CornerOffset[] = flatOffsets();

    private start: Frame | null = null;
    private startOffsets: CornerOffset[] | null = null;
    private mode: Mode = 'none';
    private activeHandle: FrameHandle | null = null;
    private hoverHandle: FrameHandle | null = null;
    private dragStart: Point | null = null;
    private startAngle = 0;
    private warpMode: TransformMode = 'free';
    private readonly rules: FrameRules;

    constructor(initial: Frame, rules: FrameRules) {
        this.initial = { ...initial };
        this.frame = { ...initial };
        this.rules = rules;
    }

    /** Whether the frame is warped; a non-affine one cannot use `drawImage`. */
    get warped(): boolean {
        return this.offsets.some((offset) => offset.x !== 0 || offset.y !== 0);
    }

    get dragging(): boolean {
        return this.mode !== 'none';
    }

    get scaling(): boolean {
        return this.mode === 'scale';
    }

    get cursor(): string {
        if (this.mode === 'move') return 'move';
        if (this.mode === 'rotate') return 'crosshair';
        if (this.activeHandle) return HANDLE_CURSORS[this.activeHandle];
        if (this.hoverHandle) return HANDLE_CURSORS[this.hoverHandle];
        return 'move';
    }

    measure(): ToolMeasure {
        return {
            width: Math.abs(this.frame.width),
            height: Math.abs(this.frame.height),
            angle: (this.frame.rotation * 180) / Math.PI
        };
    }

    delta(): Affine | null {
        const inverse = invertAffine(placement(this.initial));
        return inverse ? multiplyAffine(placement(this.frame), inverse) : null;
    }

    untouched(): boolean {
        const initial = this.initial;
        const frame = this.frame;
        return (
            Math.abs(initial.cx - frame.cx) < 0.5 &&
            Math.abs(initial.cy - frame.cy) < 0.5 &&
            Math.abs(initial.width - frame.width) < 0.5 &&
            Math.abs(initial.height - frame.height) < 0.5 &&
            Math.abs(initial.rotation - frame.rotation) < 0.001 &&
            !this.warped
        );
    }

    /** Frame corners in its own coordinates: centered at zero, unrotated, distortion applied. */
    private localCorners(frame: Frame): Point[] {
        return CORNER_SIGNS.map(([sx, sy], index) => ({
            x: (sx * frame.width) / 2 + this.offsets[index].x * frame.width,
            y: (sy * frame.height) / 2 + this.offsets[index].y * frame.height
        }));
    }

    quad(): Point[] {
        return this.localCorners(this.frame).map((corner) => this.toWorld(corner, this.frame));
    }

    hover(point: Point, zoom: number): void {
        if (this.mode !== 'none') return;
        this.hoverHandle = this.hitTest(point, zoom);
    }

    /** Only [`CORNER_MODES`] drag corners individually. */
    press(point: Point, zoom: number, warpMode: TransformMode): void {
        this.dragStart = { x: point.x, y: point.y };
        this.start = { ...this.frame };
        this.warpMode = warpMode;

        const handle = this.hitTest(point, zoom);
        if (handle && handle !== 'rotate' && CORNER_MODES.has(warpMode)) {
            this.mode = 'warp';
            this.activeHandle = handle;
            this.startOffsets = this.offsets.map((offset) => ({ ...offset }));
            return;
        }
        if (handle === 'rotate') {
            this.mode = 'rotate';
            this.activeHandle = handle;
            this.startAngle = Math.atan2(point.y - this.frame.cy, point.x - this.frame.cx);
            return;
        }
        if (handle) {
            this.mode = 'scale';
            this.activeHandle = handle;
            return;
        }
        if (this.isInside(point)) this.mode = 'move';
    }

    drag(point: Point, event: MouseEvent, snapping: FrameSnapping | null): boolean {
        const start = this.start;
        const dragStart = this.dragStart;
        if (this.mode === 'none' || !start || !dragStart) return false;

        if (this.mode === 'move') {
            this.frame.cx = start.cx + (point.x - dragStart.x);
            this.frame.cy = start.cy + (point.y - dragStart.y);
            snapping?.move(this.frame);
        } else if (this.mode === 'rotate') {
            const angle = Math.atan2(point.y - this.frame.cy, point.x - this.frame.cx);
            let rotation = start.rotation + (angle - this.startAngle);
            if (event.shiftKey) rotation = Math.round(rotation / ANGLE_SNAP) * ANGLE_SNAP;
            this.frame.rotation = rotation;
        } else if (this.mode === 'warp' && this.activeHandle) {
            this.warpTo(point);
        } else if (this.activeHandle && this.activeHandle !== 'rotate') {
            const handle = this.activeHandle;
            this.scaleTo(
                snapping ? snapping.handle(point, handle) : point,
                event.shiftKey,
                event.altKey
            );
        }
        return true;
    }

    release(): void {
        this.mode = 'none';
        this.activeHandle = null;
        this.dragStart = null;
        this.start = null;
        this.startOffsets = null;
    }

    nudge(step: Point): boolean {
        if (this.mode !== 'none') return false;
        this.frame.cx += step.x;
        this.frame.cy += step.y;
        return true;
    }

    private toLocal(point: Point, frame: Frame): Point {
        return rotate({ x: point.x - frame.cx, y: point.y - frame.cy }, -frame.rotation);
    }

    private toWorld(local: Point, frame: Frame): Point {
        const turned = rotate(local, frame.rotation);
        return { x: frame.cx + turned.x, y: frame.cy + turned.y };
    }

    private handleOffsets(frame: Frame): [HandleId, Point][] {
        const [tl, tr, br, bl] = this.localCorners(frame);
        return [
            ['tl', tl],
            ['tc', midpoint(tl, tr)],
            ['tr', tr],
            ['ml', midpoint(tl, bl)],
            ['mr', midpoint(tr, br)],
            ['bl', bl],
            ['bc', midpoint(bl, br)],
            ['br', br]
        ];
    }

    /** Rotate handle above the midpoint of the top side, outside the frame even when flipped. */
    private rotateHandle(frame: Frame, zoom: number): { from: Point; at: Point } {
        const [tl, tr] = this.localCorners(frame);
        const from = midpoint(tl, tr);
        const outward = from.y <= 0 ? -1 : 1;
        return { from, at: { x: from.x, y: from.y + (outward * ROTATE_DISTANCE) / zoom } };
    }

    /** Inside the frame handles reach a quarter of a side, or a small frame could not be moved. */
    private hitTest(point: Point, zoom: number): FrameHandle | null {
        const frame = this.frame;
        const reach = HANDLE_HIT / zoom;
        const side = Math.min(Math.abs(frame.width), Math.abs(frame.height));
        const limit = this.isInside(point) ? Math.min(reach, side / 4) : reach;
        const local = this.toLocal(point, frame);

        for (const [id, handle] of this.handleOffsets(frame)) {
            if (Math.abs(local.x - handle.x) <= limit && Math.abs(local.y - handle.y) <= limit) {
                return id;
            }
        }

        if (!this.rules.rotates) return null;
        const { at } = this.rotateHandle(frame, zoom);
        if (Math.abs(local.x - at.x) <= reach && Math.abs(local.y - at.y) <= reach) return 'rotate';
        return null;
    }

    isInside(point: Point): boolean {
        const local = this.toLocal(point, this.frame);
        const corners = this.localCorners(this.frame);
        let inside = false;
        for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
            const a = corners[i];
            const b = corners[j];
            if (
                a.y > local.y !== b.y > local.y &&
                local.x < ((b.x - a.x) * (local.y - a.y)) / (b.y - a.y) + a.x
            ) {
                inside = !inside;
            }
        }
        return inside;
    }

    /** A handle dragged past the opposite edge flips the content if the frame rules allow it. */
    private scaleTo(point: Point, keepRatio: boolean, fromCenter: boolean): void {
        const frame = this.frame;
        const start = this.start;
        const handle = this.activeHandle;
        if (!start || !handle || handle === 'rotate') return;

        const signX = handle.includes('l') ? -1 : handle.includes('r') ? 1 : 0;
        const signY = handle.startsWith('t') ? -1 : handle.startsWith('b') ? 1 : 0;
        const local = this.toLocal(point, start);
        const side = (value: number) => (this.rules.flips ? clampSide(value) : Math.max(1, value));

        const ratio = start.height === 0 ? 1 : Math.abs(start.width / start.height);
        let width = start.width;
        let height = start.height;

        if (signX !== 0) {
            width = side(fromCenter ? 2 * signX * local.x : signX * local.x + start.width / 2);
        }
        if (signY !== 0) {
            height = side(fromCenter ? 2 * signY * local.y : signY * local.y + start.height / 2);
        }

        const withSign = (magnitude: number, sign: number) => (sign < 0 ? -magnitude : magnitude);
        if (keepRatio && signX !== 0 && signY !== 0) {
            if (Math.abs(width / height) > ratio) {
                height = withSign(Math.abs(width) / ratio, height);
            } else {
                width = withSign(Math.abs(height) * ratio, width);
            }
        } else if (keepRatio && signX !== 0) {
            height = withSign(Math.abs(width) / ratio, start.height);
        } else if (keepRatio && signY !== 0) {
            width = withSign(Math.abs(height) * ratio, start.width);
        }

        frame.width = width;
        frame.height = height;

        if (fromCenter) {
            frame.cx = start.cx;
            frame.cy = start.cy;
            return;
        }

        const anchor = this.toWorld(
            { x: (-signX * start.width) / 2, y: (-signY * start.height) / 2 },
            start
        );
        const back = rotate({ x: (signX * width) / 2, y: (signY * height) / 2 }, start.rotation);
        frame.cx = anchor.x + back.x;
        frame.cy = anchor.y + back.y;
    }

    /** What follows the corner: skew its side partner, perspective the opposite, distort none. */
    private warpTo(point: Point): void {
        const start = this.start;
        const base = this.startOffsets;
        const handle = this.activeHandle;
        const dragStart = this.dragStart;
        if (!start || !base || !handle || !dragStart || handle === 'rotate') return;
        if (start.width === 0 || start.height === 0) return;

        // Measured from the press point; a handle is rarely grabbed dead center and would jump.
        const local = this.toLocal(point, start);
        const pressed = this.toLocal(dragStart, start);
        const shiftX = (local.x - pressed.x) / start.width;
        const shiftY = (local.y - pressed.y) / start.height;
        const next = base.map((offset) => ({ ...offset }));

        const edge = EDGE_CORNERS[handle];
        if (edge) {
            const horizontal = handle === 'tc' || handle === 'bc';
            for (const index of edge) {
                next[index] = {
                    x: base[index].x + (horizontal ? shiftX : 0),
                    y: base[index].y + (horizontal ? 0 : shiftY)
                };
            }
            this.offsets = next;
            return;
        }

        const corner = CORNER_INDEX[handle];
        if (corner === undefined) return;

        if (this.warpMode !== 'perspective') {
            next[corner] = { x: base[corner].x + shiftX, y: base[corner].y + shiftY };
            this.offsets = next;
            return;
        }

        // Perspective moves the corner along the axis it is dragged further on.
        const horizontal = Math.abs(local.x - pressed.x) >= Math.abs(local.y - pressed.y);
        if (horizontal) {
            const partner = PERSPECTIVE_PARTNER_HORIZONTAL[corner];
            next[corner] = { x: base[corner].x + shiftX, y: base[corner].y };
            next[partner] = { x: base[partner].x - shiftX, y: base[partner].y };
        } else {
            const partner = PERSPECTIVE_PARTNER_VERTICAL[corner];
            next[corner] = { x: base[corner].x, y: base[corner].y + shiftY };
            next[partner] = { x: base[partner].x, y: base[partner].y - shiftY };
        }
        this.offsets = next;
    }

    /** Dashed frame, handles and a label with size and angle. */
    draw(overlay: CanvasRenderingContext2D, zoom: number): void {
        const frame = this.frame;
        overlay.save();
        overlay.translate(frame.cx, frame.cy);
        overlay.rotate(frame.rotation);

        overlay.strokeStyle = 'rgba(0, 150, 255, 0.9)';
        overlay.lineWidth = 1 / zoom;
        overlay.setLineDash([4 / zoom, 3 / zoom]);
        const corners = this.localCorners(frame);
        overlay.beginPath();
        overlay.moveTo(corners[0].x, corners[0].y);
        for (const corner of corners.slice(1)) overlay.lineTo(corner.x, corner.y);
        overlay.closePath();
        overlay.stroke();
        overlay.setLineDash([]);

        const size = HANDLE_SIZE / zoom;
        overlay.fillStyle = '#ffffff';
        for (const [, handle] of this.handleOffsets(frame)) {
            overlay.fillRect(handle.x - size / 2, handle.y - size / 2, size, size);
            overlay.strokeRect(handle.x - size / 2, handle.y - size / 2, size, size);
        }

        if (this.rules.rotates) {
            const turn = this.rotateHandle(frame, zoom);
            overlay.beginPath();
            overlay.moveTo(turn.from.x, turn.from.y);
            overlay.lineTo(turn.at.x, turn.at.y);
            overlay.stroke();
            overlay.beginPath();
            overlay.arc(turn.at.x, turn.at.y, size / 2, 0, Math.PI * 2);
            overlay.fill();
            overlay.stroke();
        }
        overlay.restore();

        overlay.save();
        overlay.fillStyle = 'rgba(255, 255, 255, 0.85)';
        overlay.font = `${12 / zoom}px sans-serif`;
        const degrees = (frame.rotation * 180) / Math.PI;
        const width = Math.abs(frame.width);
        const height = Math.abs(frame.height);
        const info =
            `${Math.round(width)} × ${Math.round(height)}` +
            (Math.abs(degrees) > 0.05 ? ` ${degrees.toFixed(1)}°` : '');
        fillChromeText(overlay, info, frame.cx - width / 2, frame.cy + height / 2 + 16 / zoom);
        overlay.restore();
    }

    /** A warped frame is non-affine and is assembled from triangles (`quadWarp`). */
    paint(target: Surface, source: OffscreenCanvas): void {
        const frame = this.frame;
        target.save();
        target.imageSmoothingEnabled = true;
        target.imageSmoothingQuality = 'high';
        const shift = this.wholePixelShift(source);
        if (this.warped) {
            drawQuad(target, source, source.width, source.height, this.quad());
        } else if (shift) {
            target.drawImage(source, shift.x, shift.y);
        } else {
            // `drawImage` with a negative side does not flip the image.
            const width = Math.abs(frame.width);
            const height = Math.abs(frame.height);
            target.translate(frame.cx, frame.cy);
            target.rotate(frame.rotation);
            target.scale(Math.sign(frame.width) || 1, Math.sign(frame.height) || 1);
            target.drawImage(source, -width / 2, -height / 2, width, height);
        }
        target.restore();
    }

    /** Non-null only for a pure translation, which lands on whole pixels; resampling would blur. */
    wholePixelShift(source: OffscreenCanvas): Point | null {
        const frame = this.frame;
        if (this.warped || Math.abs(frame.rotation) > 1e-9) return null;
        if (Math.abs(frame.width - source.width) > 1e-6) return null;
        if (Math.abs(frame.height - source.height) > 1e-6) return null;
        return {
            x: Math.round(frame.cx - frame.width / 2),
            y: Math.round(frame.cy - frame.height / 2)
        };
    }
}
