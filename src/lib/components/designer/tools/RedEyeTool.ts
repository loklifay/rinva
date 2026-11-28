import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import type { ToolContext } from './BaseTool';
import { PixelBrushTool } from './PixelBrushTool';
import { removeRedEye, type EyeArea } from '../redEye';

/** A drag shorter than this (document pixels) is a click, tolerating hand jitter. */
const CLICK_SLOP = 3;

/** A click corrects a brush-sized circle, a drag the ellipse inscribed in the dragged rectangle. */
export class RedEyeTool extends PixelBrushTool {
    readonly type: ToolType = 'red-eye';

    private start: Point | null = null;
    private end: Point | null = null;

    protected historyAction(): string {
        return 'redEye';
    }

    hidesBrushCursor(): boolean {
        return this.start !== null;
    }

    drawChrome(ctx: ToolContext): void {
        if (!this.start || !this.end) return;
        const area = this.areaTo(this.end);
        const chrome = ctx.chromeCtx;
        const zoom = Math.max(0.01, this.store.state.zoom);
        chrome.lineWidth = 1 / zoom;
        chrome.setLineDash([3 / zoom, 3 / zoom]);
        chrome.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        chrome.beginPath();
        chrome.ellipse(area.cx, area.cy, area.rx, area.ry, 0, 0, Math.PI * 2);
        chrome.stroke();
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (!this.beginPixelStroke(point, ctx)) return;
        this.start = { x: point.x, y: point.y };
        this.end = this.start;
        ctx.repaintChrome();
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.start) return;
        this.end = { x: point.x, y: point.y };
        ctx.repaintChrome();
    }

    onMouseUp(point: BrushPoint, ctx: ToolContext): void {
        if (!this.start) return;
        const area = this.areaTo(point);
        this.start = null;
        this.end = null;
        ctx.repaintChrome();

        let changed = 0;
        const { redEyeThreshold } = this.options;
        this.paintRegion(
            ctx,
            { x: area.cx, y: area.cy },
            Math.max(area.rx, area.ry),
            (region, originX, originY) => {
                changed = removeRedEye(
                    region.data,
                    region.width,
                    region.height,
                    { ...area, cx: area.cx - originX, cy: area.cy - originY },
                    redEyeThreshold
                );
            }
        );

        if (changed > 0) {
            this.commitPixelStroke(ctx, this.historyAction());
        } else {
            this.releaseWork();
            this.finishDirectStroke(ctx, this.historyAction(), false);
        }
    }

    /** An abandoned drag edited nothing, so there is no history step to write. */
    onDeactivate(ctx: ToolContext): void {
        if (this.start) {
            this.start = null;
            this.end = null;
            this.releaseWork();
            this.finishDirectStroke(ctx, this.historyAction(), false);
        }
        super.onDeactivate(ctx);
    }

    private areaTo(point: Point): EyeArea {
        const start = this.start ?? point;
        const width = Math.abs(point.x - start.x);
        const height = Math.abs(point.y - start.y);
        if (Math.max(width, height) < CLICK_SLOP) {
            const radius = Math.max(1, this.options.size / 2);
            return { cx: start.x, cy: start.y, rx: radius, ry: radius };
        }
        return {
            cx: (start.x + point.x) / 2,
            cy: (start.y + point.y) / 2,
            rx: width / 2,
            ry: height / 2
        };
    }
}
