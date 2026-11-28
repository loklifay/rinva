import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { isConvexQuad, mapPoint, squareToQuad } from '../quadWarp';

type DragMode = 'none' | 'create' | 'corner' | 'move';

/** Corner hit radius in screen pixels; it must not grow with zoom. */
const HANDLE_RADIUS = 8;

/**
 * Perspective crop: four free corners; everything inside is stretched to a rectangle
 * (`DocumentOps.perspectiveCropDocument`).
 */
export class PerspectiveCropTool extends BaseTool {
    readonly type: ToolType = 'perspective-crop';
    /** Corners clockwise from top-left. */
    private corners: Point[] | null = null;
    private dragMode: DragMode = 'none';
    private activeCorner = -1;
    private hoverCorner = -1;
    private dragStart: Point | null = null;

    getCursor(): string {
        if (this.dragMode === 'move') return 'move';
        if (this.dragMode === 'corner' || this.hoverCorner >= 0) return 'pointer';
        return 'crosshair';
    }

    onActivate(ctx: ToolContext): void {
        this.reset();
        ctx.repaintChrome();
    }

    onDeactivate(ctx: ToolContext): void {
        this.reset();
        ctx.repaintChrome();
    }

    onHover(point: BrushPoint): void {
        this.hoverCorner = this.dragMode === 'none' ? this.cornerAt(point) : -1;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (event.button !== 0) return;

        const corner = this.cornerAt(point);
        if (corner >= 0) {
            this.dragMode = 'corner';
            this.activeCorner = corner;
            return;
        }
        if (this.corners && this.isInside(point, this.corners)) {
            this.dragMode = 'move';
            this.dragStart = { x: point.x, y: point.y };
            return;
        }

        this.dragMode = 'create';
        this.dragStart = { x: point.x, y: point.y };
        this.corners = null;
        ctx.repaintChrome();
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (this.dragMode === 'create' && this.dragStart) {
            const { x: x0, y: y0 } = this.dragStart;
            const left = Math.min(x0, point.x);
            const right = Math.max(x0, point.x);
            const top = Math.min(y0, point.y);
            const bottom = Math.max(y0, point.y);
            this.corners = [
                { x: left, y: top },
                { x: right, y: top },
                { x: right, y: bottom },
                { x: left, y: bottom }
            ];
        } else if (this.dragMode === 'corner' && this.corners) {
            this.corners = this.corners.map((corner, index) =>
                index === this.activeCorner ? { x: point.x, y: point.y } : corner
            );
        } else if (this.dragMode === 'move' && this.corners && this.dragStart) {
            const dx = point.x - this.dragStart.x;
            const dy = point.y - this.dragStart.y;
            this.corners = this.corners.map((corner) => ({ x: corner.x + dx, y: corner.y + dy }));
            this.dragStart = { x: point.x, y: point.y };
        } else {
            return;
        }
        ctx.repaintChrome();
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (this.dragMode === 'create') {
            const corners = this.corners;
            const tiny =
                !corners ||
                Math.abs(corners[2].x - corners[0].x) <= 1 ||
                Math.abs(corners[2].y - corners[0].y) <= 1;
            if (tiny) this.corners = null;
            ctx.repaintChrome();
        }
        this.dragMode = 'none';
        this.activeCorner = -1;
        this.dragStart = null;
    }

    onDblClick(_point: BrushPoint, ctx: ToolContext): void {
        this.apply(ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (!this.corners) return false;
        if (event.key === 'Enter') {
            event.preventDefault();
            this.apply(ctx);
            return true;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.reset();
            ctx.repaintChrome();
            return true;
        }
        return false;
    }

    drawChrome(ctx: ToolContext): void {
        const corners = this.corners;
        if (!corners) return;
        const ov = ctx.chromeCtx;
        const zoom = this.zoom();
        const valid = isConvexQuad(corners);

        ov.save();
        ov.fillStyle = 'rgba(0, 0, 0, 0.5)';
        ov.beginPath();
        ov.rect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        this.tracePath(ov, corners);
        ov.fill('evenodd');

        if (valid) this.drawGrid(ov, corners, zoom);

        ov.strokeStyle = valid ? '#ffffff' : 'rgba(255, 90, 90, 0.95)';
        ov.lineWidth = 1 / zoom;
        ov.setLineDash([]);
        ov.beginPath();
        this.tracePath(ov, corners);
        ov.stroke();

        const size = 7 / zoom;
        ov.fillStyle = '#ffffff';
        ov.strokeStyle = '#000000';
        for (const corner of corners) {
            ov.fillRect(corner.x - size / 2, corner.y - size / 2, size, size);
            ov.strokeRect(corner.x - size / 2, corner.y - size / 2, size, size);
        }
        ov.restore();
    }

    private tracePath(ov: CanvasRenderingContext2D, corners: Point[]): void {
        ov.moveTo(corners[0].x, corners[0].y);
        for (let i = 1; i < corners.length; i++) ov.lineTo(corners[i].x, corners[i].y);
        ov.closePath();
    }

    /** Frame thirds drawn with the same homography the crop will apply. */
    private drawGrid(ov: CanvasRenderingContext2D, corners: Point[], zoom: number): void {
        const matrix = squareToQuad(corners);
        if (!matrix) return;
        ov.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        ov.lineWidth = 0.5 / zoom;
        for (const t of [1 / 3, 2 / 3]) {
            for (const [from, to] of [
                [mapPoint(matrix, t, 0), mapPoint(matrix, t, 1)],
                [mapPoint(matrix, 0, t), mapPoint(matrix, 1, t)]
            ]) {
                ov.beginPath();
                ov.moveTo(from.x, from.y);
                ov.lineTo(to.x, to.y);
                ov.stroke();
            }
        }
    }

    private reset(): void {
        this.corners = null;
        this.dragMode = 'none';
        this.activeCorner = -1;
        this.hoverCorner = -1;
        this.dragStart = null;
    }

    private zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    private cornerAt(point: Point): number {
        if (!this.corners) return -1;
        const reach = HANDLE_RADIUS / this.zoom();
        return this.corners.findIndex(
            (corner) => Math.hypot(point.x - corner.x, point.y - corner.y) <= reach
        );
    }

    /** Ray-crossing parity test, valid for non-convex frames too. */
    private isInside(point: Point, corners: Point[]): boolean {
        let inside = false;
        for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
            const a = corners[i];
            const b = corners[j];
            if (
                a.y > point.y !== b.y > point.y &&
                point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
            ) {
                inside = !inside;
            }
        }
        return inside;
    }

    /** A twisted frame is not applied. */
    private apply(ctx: ToolContext): void {
        const corners = this.corners;
        if (!corners || !isConvexQuad(corners)) return;
        this.reset();
        ctx.repaintChrome();
        ctx.canvasApi?.perspectiveCropDocument(corners);
    }
}
