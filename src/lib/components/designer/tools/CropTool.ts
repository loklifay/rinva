import type { BrushPoint, Point, ToolMeasure, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { fillChromeText } from '../screenLayers';
import {
    HANDLE_CURSORS,
    handlePositions,
    hitTestHandle,
    resizeRectByHandle,
    type HandleId
} from '../handles';
import {
    clampFrameOffset,
    constrainDrag,
    fitRotatedFrame,
    frameInsideDocument,
    rotateAround,
    straightenAngle
} from '../cropGeometry';

interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

function spanRect(from: Point, to: Point): CropRect {
    const x = Math.min(from.x, to.x);
    const y = Math.min(from.y, to.y);
    return { x, y, width: Math.max(from.x, to.x) - x, height: Math.max(from.y, to.y) - y };
}

type DragMode = 'none' | 'create' | 'move' | 'resize' | 'straighten';

/** Handle hit radius in screen pixels; it must not grow with zoom. */
const HANDLE_RADIUS = 8;

/**
 * The frame lives in a system rotated around the document center and the pointer is converted
 * into it. Until Enter only the view rotates, and the frame never leaves the document.
 */
export class CropTool extends BaseTool {
    readonly type: ToolType = 'crop';
    private startPoint: Point | null = null;
    private cropRect: CropRect | null = null;
    private dragMode: DragMode = 'none';
    private activeHandle: HandleId | null = null;
    /** The shift is counted from the press: rounding each event would lose slow moves. */
    private moveStart: { point: Point; rect: CropRect } | null = null;
    private hoverHandle: HandleId | null = null;
    private horizon: { from: Point; to: Point } | null = null;
    /** Angle the frame is already fitted for; option changes are compared against it. */
    private fittedAngle = 0;

    private get angle(): number {
        return this.options.cropAngle;
    }

    measure(): ToolMeasure | null {
        const rect = this.cropRect;
        return rect ? { width: rect.width, height: rect.height, angle: this.angle } : null;
    }

    getCursor(): string {
        if (this.options.cropStraighten) return 'crosshair';
        if (this.dragMode === 'resize' && this.activeHandle) {
            return HANDLE_CURSORS[this.activeHandle];
        }
        if (this.dragMode === 'move') return 'move';
        if (this.hoverHandle) return HANDLE_CURSORS[this.hoverHandle];
        if (this.cropRect) return 'move';
        return 'crosshair';
    }

    onHover(point: BrushPoint, ctx: ToolContext): void {
        if (this.cropRect && this.dragMode === 'none' && !this.options.cropStraighten) {
            this.hoverHandle = hitTestHandle(
                this.toFrame(point, ctx),
                this.cropRect,
                HANDLE_RADIUS / this.zoom()
            );
        } else {
            this.hoverHandle = null;
        }
    }

    onActivate(ctx: ToolContext): void {
        this.reset();
        this.resetAngle(ctx);
        ctx.repaintChrome();
    }

    onDeactivate(ctx: ToolContext): void {
        this.reset();
        this.turnView(0, this.pivot(ctx));
        ctx.repaintChrome();
    }

    /** A new angle, from the options bar field or from straightening, refits the frame. */
    onOptionsChange(ctx: ToolContext): void {
        if (this.angle === this.fittedAngle) {
            ctx.repaintChrome();
            return;
        }
        this.fittedAngle = this.angle;
        this.fitFrame(ctx);
        this.turnView(this.angle, this.pivot(ctx));
        ctx.repaintChrome();
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (event.button !== 0) return;

        if (this.options.cropStraighten) {
            this.dragMode = 'straighten';
            this.horizon = { from: { x: point.x, y: point.y }, to: { x: point.x, y: point.y } };
            ctx.repaintChrome();
            return;
        }

        const local = this.toFrame(point, ctx);
        if (this.cropRect) {
            const handle = hitTestHandle(local, this.cropRect, HANDLE_RADIUS / this.zoom());
            if (handle) {
                this.dragMode = 'resize';
                this.activeHandle = handle;
                return;
            }

            if (this.isInsideRect(local, this.cropRect)) {
                this.dragMode = 'move';
                this.moveStart = { point: local, rect: this.cropRect };
                return;
            }
        }

        this.startPoint = local;
        this.dragMode = 'create';
        this.cropRect = null;
        ctx.repaintChrome();
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (this.dragMode === 'straighten' && this.horizon) {
            this.horizon = { ...this.horizon, to: { x: point.x, y: point.y } };
            ctx.repaintChrome();
            return;
        }

        const local = this.toFrame(point, ctx);
        if (this.dragMode === 'create' && this.startPoint) {
            const start = this.bound(this.startPoint, ctx);
            if (this.angle === 0) {
                const span = spanRect(start, this.bound(local, ctx));
                this.cropRect = {
                    x: Math.round(span.x),
                    y: Math.round(span.y),
                    width: Math.max(0, Math.round(span.width)),
                    height: Math.max(0, Math.round(span.height))
                };
            } else {
                const end = constrainDrag(start, local, (candidate) =>
                    this.fits(spanRect(start, candidate), ctx)
                );
                this.cropRect = spanRect(start, end);
            }
            ctx.repaintChrome();
        } else if (this.dragMode === 'move' && this.moveStart) {
            const { point: from, rect } = this.moveStart;
            const shift = { x: local.x - from.x, y: local.y - from.y };
            const offset = clampFrameOffset(
                rect,
                this.angle === 0 ? { x: Math.round(shift.x), y: Math.round(shift.y) } : shift,
                ctx.canvasWidth,
                ctx.canvasHeight,
                this.angle
            );

            this.cropRect = { ...rect, x: rect.x + offset.x, y: rect.y + offset.y };
            ctx.repaintChrome();
        } else if (this.dragMode === 'resize' && this.cropRect && this.activeHandle) {
            const rect = this.cropRect;
            const handle = this.activeHandle;
            if (this.angle === 0) {
                const bounded = this.bound(local, ctx);
                this.cropRect = resizeRectByHandle(
                    rect,
                    handle,
                    Math.round(bounded.x),
                    Math.round(bounded.y)
                );
            } else {
                const grip = handlePositions(rect).find(([id]) => id === handle);
                const from = grip ? { x: grip[1], y: grip[2] } : local;
                const end = constrainDrag(from, local, (candidate) =>
                    this.fits(resizeRectByHandle(rect, handle, candidate.x, candidate.y), ctx)
                );
                this.cropRect = resizeRectByHandle(rect, handle, end.x, end.y);
            }
            ctx.repaintChrome();
        }
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (this.dragMode === 'straighten') {
            const line = this.horizon;
            this.horizon = null;
            this.dragMode = 'none';
            const angle = line ? straightenAngle(line.from, line.to) : null;
            if (angle !== null) {
                this.store.setToolOptions({
                    cropAngle: Math.round(angle * 10) / 10,
                    cropStraighten: false
                });
            }
            ctx.repaintChrome();
            return;
        }

        if (this.dragMode === 'create') {
            this.startPoint = null;
            if (!this.cropRect || this.cropRect.width <= 1 || this.cropRect.height <= 1) {
                this.cropRect = null;
            }
            ctx.repaintChrome();
        }
        this.dragMode = 'none';
        this.activeHandle = null;
        this.moveStart = null;
    }

    onDblClick(_point: BrushPoint, ctx: ToolContext): void {
        this.applyCrop(ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (event.key === 'Enter' && this.cropRect) {
            event.preventDefault();
            this.applyCrop(ctx);
            return true;
        }
        if (event.key === 'Escape' && (this.cropRect || this.options.cropStraighten)) {
            event.preventDefault();
            this.reset();
            this.resetAngle(ctx);
            ctx.repaintChrome();
            return true;
        }
        return false;
    }

    private reset(): void {
        this.cropRect = null;
        this.startPoint = null;
        this.dragMode = 'none';
        this.activeHandle = null;
        this.moveStart = null;
        this.hoverHandle = null;
        this.horizon = null;
    }

    /** Resets the angle before the option so the reset does not refit the frame. */
    private resetAngle(ctx: ToolContext): void {
        this.fittedAngle = 0;
        this.turnView(0, this.pivot(ctx));
        if (this.options.cropAngle !== 0 || this.options.cropStraighten) {
            this.store.setToolOptions({ cropAngle: 0, cropStraighten: false });
        }
    }

    /**
     * Rotates the on-screen document opposite to the frame angle so the frame stays upright. In a
     * mirrored view the frame angle runs the other way on screen.
     */
    private turnView(angle: number, anchor: Point): void {
        const upright = this.store.state.viewMirrored ? angle : -angle;
        const rotation = angle === 0 ? 0 : upright;
        if (this.store.state.toolRotation === rotation) return;
        this.store.setToolRotation(rotation, anchor);
    }

    private zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    private pivot(ctx: ToolContext): Point {
        return { x: ctx.canvasWidth / 2, y: ctx.canvasHeight / 2 };
    }

    /** Document point in the frame system. */
    private toFrame(point: Point, ctx: ToolContext): Point {
        if (this.angle === 0) return { x: point.x, y: point.y };
        return rotateAround(point, this.pivot(ctx), -this.angle);
    }

    /** Clamps a frame-system point into the document. */
    private bound(point: Point, ctx: ToolContext): Point {
        const inDocument = this.toDocument(point, ctx);
        return this.toFrame(
            {
                x: Math.max(0, Math.min(inDocument.x, ctx.canvasWidth)),
                y: Math.max(0, Math.min(inDocument.y, ctx.canvasHeight))
            },
            ctx
        );
    }

    private toDocument(point: Point, ctx: ToolContext): Point {
        if (this.angle === 0) return { x: point.x, y: point.y };
        return rotateAround(point, this.pivot(ctx), this.angle);
    }

    private fits(rect: CropRect, ctx: ToolContext): boolean {
        return frameInsideDocument(rect, ctx.canvasWidth, ctx.canvasHeight, this.angle);
    }

    /** Largest centered frame without empty corners, in the current or document proportions. */
    private fitFrame(ctx: ToolContext): void {
        if (!this.cropRect && this.angle === 0) return;
        const aspect = this.cropRect
            ? this.cropRect.width / this.cropRect.height
            : ctx.canvasWidth / ctx.canvasHeight;
        const size = fitRotatedFrame(ctx.canvasWidth, ctx.canvasHeight, this.angle, aspect);
        this.cropRect = {
            x: (ctx.canvasWidth - size.width) / 2,
            y: (ctx.canvasHeight - size.height) / 2,
            width: size.width,
            height: size.height
        };
    }

    private isInsideRect(point: Point, r: CropRect): boolean {
        return (
            point.x >= r.x &&
            point.x <= r.x + r.width &&
            point.y >= r.y &&
            point.y <= r.y + r.height
        );
    }

    drawChrome(ctx: ToolContext): void {
        const ov = ctx.chromeCtx;
        const zoom = this.zoom();
        this.drawHorizon(ov, zoom);

        const r = this.cropRect;
        if (!r) return;

        ov.fillStyle = 'rgba(0, 0, 0, 0.5)';
        ov.fillRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);

        ov.save();
        if (this.angle !== 0) {
            const pivot = this.pivot(ctx);
            ov.translate(pivot.x, pivot.y);
            ov.rotate((this.angle * Math.PI) / 180);
            ov.translate(-pivot.x, -pivot.y);
        }

        ov.clearRect(r.x, r.y, r.width, r.height);

        ov.strokeStyle = '#ffffff';
        ov.lineWidth = 1 / zoom;
        ov.setLineDash([]);
        ov.strokeRect(r.x, r.y, r.width, r.height);

        this.drawGrid(ov, r);
        this.drawHandles(ov, r);

        const angle = this.angle === 0 ? '' : ` · ${this.angle}°`;
        ov.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ov.font = `${11 / zoom}px sans-serif`;
        fillChromeText(
            ov,
            `${Math.round(r.width)} × ${Math.round(r.height)}${angle}`,
            r.x + 4 / zoom,
            r.y + r.height + 14 / zoom
        );
        ov.restore();
    }

    /** Horizon line, light over dark so it reads on any photo. */
    private drawHorizon(ov: CanvasRenderingContext2D, zoom: number): void {
        const line = this.horizon;
        if (!line) return;
        ov.save();
        ov.lineCap = 'round';
        for (const [color, width] of [
            ['rgba(0, 0, 0, 0.6)', 3],
            ['#ffffff', 1]
        ] as const) {
            ov.strokeStyle = color;
            ov.lineWidth = width / zoom;
            ov.beginPath();
            ov.moveTo(line.from.x, line.from.y);
            ov.lineTo(line.to.x, line.to.y);
            ov.stroke();
        }
        ov.restore();
    }

    private drawGrid(ov: CanvasRenderingContext2D, r: CropRect): void {
        ov.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ov.lineWidth = 0.5 / this.zoom();
        ov.setLineDash([]);

        for (let i = 1; i < 3; i++) {
            const x = r.x + (r.width * i) / 3;
            ov.beginPath();
            ov.moveTo(x, r.y);
            ov.lineTo(x, r.y + r.height);
            ov.stroke();
        }
        for (let i = 1; i < 3; i++) {
            const y = r.y + (r.height * i) / 3;
            ov.beginPath();
            ov.moveTo(r.x, y);
            ov.lineTo(r.x + r.width, y);
            ov.stroke();
        }
    }

    private drawHandles(ov: CanvasRenderingContext2D, r: CropRect): void {
        const s = 6 / this.zoom();
        ov.fillStyle = '#ffffff';
        ov.strokeStyle = '#000000';
        ov.lineWidth = 1 / this.zoom();
        ov.setLineDash([]);

        for (const [, hx, hy] of handlePositions(r)) {
            ov.fillRect(hx - s / 2, hy - s / 2, s, s);
            ov.strokeRect(hx - s / 2, hy - s / 2, s, s);
        }
    }

    /** A tilted frame rounds its sides down, since rounding up could push a corner outside. */
    private applyCrop(ctx: ToolContext): void {
        const drawn = this.cropRect;
        if (!drawn) return;
        const angle = this.angle;
        const width = angle === 0 ? drawn.width : Math.floor(drawn.width);
        const height = angle === 0 ? drawn.height : Math.floor(drawn.height);
        if (width < 1 || height < 1) return;
        const rect = {
            x: drawn.x + (drawn.width - width) / 2,
            y: drawn.y + (drawn.height - height) / 2,
            width,
            height
        };
        const center = this.toDocument({ x: rect.x + width / 2, y: rect.y + height / 2 }, ctx);

        this.turnView(0, center);
        this.reset();
        this.resetAngle(ctx);
        ctx.repaintChrome();
        const api = ctx.canvasApi;
        if (!api) return;
        api.cropDocument(rect, angle);
        const { panX, panY, canvasWidth, canvasHeight } = this.store.state;
        this.store.setPan(panX + center.x - canvasWidth / 2, panY + center.y - canvasHeight / 2);
    }
}
