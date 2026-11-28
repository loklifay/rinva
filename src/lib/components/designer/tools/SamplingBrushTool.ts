import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import { BaseTool, strokeSteps, type ToolContext } from './BaseTool';
import { paintSamplingTint } from '../samplingArea';

/**
 * Marks where content-aware fill samples from; Alt erases. No history step is written: the mask
 * lives outside the composite and its steps would push real edits out of history.
 */
export class SamplingBrushTool extends BaseTool {
    readonly type: ToolType = 'sampling-brush';

    private lastPoint: Point | null = null;
    private erasing = false;

    getCursor(): string {
        return 'none';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        this.erasing = event.altKey;
        this.lastPoint = point;
        this.store.startDrawing();
        this.stamp(point, ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;

        const from = this.lastPoint ?? point;
        const dx = point.x - from.x;
        const dy = point.y - from.y;
        const spacing = Math.max(1, this.options.size / 8);
        const steps = strokeSteps(Math.hypot(dx, dy), spacing);
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            this.stamp({ x: from.x + dx * t, y: from.y + dy * t }, ctx);
        }

        this.lastPoint = point;
    }

    onMouseUp(_point: BrushPoint, _ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.store.endDrawing();
        this.store.markUnsaved();
        this.lastPoint = null;
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.store.endDrawing();
        this.lastPoint = null;
        super.onDeactivate(ctx);
    }

    private stamp(point: Point, ctx: ToolContext): void {
        const area = this.store.ensureSamplingArea();
        const target = area.getContext('2d');
        if (!target) return;

        const radius = Math.max(0.5, this.options.size / 2);
        target.save();
        target.globalCompositeOperation = this.erasing ? 'destination-out' : 'source-over';
        target.fillStyle = '#ffffff';
        target.beginPath();
        target.arc(point.x, point.y, radius, 0, Math.PI * 2);
        target.fill();
        target.restore();

        const pad = Math.ceil(radius) + 2;
        paintSamplingTint(
            ctx.samplingCtx,
            area,
            Math.floor(point.x) - pad,
            Math.floor(point.y) - pad,
            pad * 2,
            pad * 2
        );
    }
}
