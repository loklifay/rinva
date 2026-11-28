import type { BrushPoint, Point, SelectionMode, ToolType } from '#lib/types/designer.js';
import { BaseTool, strokeSteps, type ToolContext } from './BaseTool';
import { clearScreenLayer } from '../screenLayers';
import { createMask, selectionFromMask } from '../selection';

/** The stroke is read as alpha, so brush softness becomes a soft selection edge. */
export class SelectionBrushTool extends BaseTool {
    readonly type: ToolType = 'selection-brush';

    private stroke: OffscreenCanvas | null = null;
    private strokeCtx: OffscreenCanvasRenderingContext2D | null = null;
    /** Union of dabs, padded one pixel for antialiasing; the only area read back. */
    private touched: { left: number; top: number; right: number; bottom: number } | null = null;
    private lastPoint: Point | null = null;
    private mode: SelectionMode = 'new';

    getCursor(): string {
        return 'none';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        this.mode = this.resolveSelectionMode(event);
        this.stroke = new OffscreenCanvas(ctx.canvasWidth, ctx.canvasHeight);
        this.strokeCtx = this.stroke.getContext('2d');
        this.lastPoint = point;
        this.store.startDrawing();
        this.store.setSelecting(true);
        this.stamp(point);
        this.drawPreview(ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.strokeCtx) return;

        const from = this.lastPoint ?? point;
        const dx = point.x - from.x;
        const dy = point.y - from.y;
        const distance = Math.hypot(dx, dy);
        const spacing = Math.max(1, this.options.size / 8);
        const steps = strokeSteps(distance, spacing);
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            this.stamp({ x: from.x + dx * t, y: from.y + dy * t });
        }

        this.lastPoint = point;
        this.drawPreview(ctx);
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.store.endDrawing();

        const selection = this.strokeToSelection(ctx);
        this.reset(ctx);
        this.applySelection(selection, this.mode, ctx, 'selectBrush');
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.store.endDrawing();
        this.reset(ctx);
        this.store.setSelecting(false);
        super.onDeactivate(ctx);
    }

    private reset(ctx: ToolContext): void {
        this.stroke = null;
        this.strokeCtx = null;
        this.touched = null;
        this.lastPoint = null;
        clearScreenLayer(ctx.selectionCtx);
        ctx.overlayCtx.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
    }

    private stamp(point: Point): void {
        const target = this.strokeCtx;
        if (!target) return;

        const radius = Math.max(0.5, this.options.size / 2);
        const hardness = this.options.hardness / 100;
        target.save();
        target.globalCompositeOperation = 'source-over';
        if (hardness >= 1) {
            target.fillStyle = '#ffffff';
        } else {
            const gradient = target.createRadialGradient(
                point.x,
                point.y,
                radius * hardness,
                point.x,
                point.y,
                radius
            );
            gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
            gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
            target.fillStyle = gradient;
        }
        target.beginPath();
        target.arc(point.x, point.y, radius, 0, Math.PI * 2);
        target.fill();
        target.restore();

        const left = Math.floor(point.x - radius) - 1;
        const top = Math.floor(point.y - radius) - 1;
        const right = Math.ceil(point.x + radius) + 1;
        const bottom = Math.ceil(point.y + radius) + 1;
        const touched = this.touched;
        this.touched = touched
            ? {
                  left: Math.min(touched.left, left),
                  top: Math.min(touched.top, top),
                  right: Math.max(touched.right, right),
                  bottom: Math.max(touched.bottom, bottom)
              }
            : { left, top, right, bottom };
    }

    private strokeToSelection(ctx: ToolContext) {
        const strokeCtx = this.strokeCtx;
        const touched = this.touched;
        if (!strokeCtx || !touched) return null;

        const w = ctx.canvasWidth;
        const h = ctx.canvasHeight;
        const left = Math.max(0, touched.left);
        const top = Math.max(0, touched.top);
        const width = Math.min(w, touched.right) - left;
        const height = Math.min(h, touched.bottom) - top;
        if (width <= 0 || height <= 0) return null;

        const image = strokeCtx.getImageData(left, top, width, height).data;
        const mask = createMask(w, h);
        for (let y = 0; y < height; y++) {
            const row = (top + y) * w + left;
            const source = y * width * 4 + 3;
            for (let x = 0; x < width; x++) mask.data[row + x] = image[source + x * 4];
        }
        return selectionFromMask(mask, this.options.antiAlias, { x: left, y: top, width, height });
    }

    private drawPreview(ctx: ToolContext): void {
        if (!this.stroke) return;
        const sCtx = ctx.selectionCtx;
        clearScreenLayer(sCtx);
        sCtx.save();
        sCtx.globalAlpha = 0.35;
        sCtx.drawImage(this.stroke, 0, 0);
        sCtx.restore();
    }
}
