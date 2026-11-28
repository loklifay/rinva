import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';

/** Eyedropper: click sets the foreground color, Alt+click the background color. */
export class EyedropperTool extends BaseTool {
    readonly type: ToolType = 'eyedropper';
    private sampledColor: string | null = null;
    private isHolding = false;
    private toBackground = false;
    /** Screen layer position cached while held, to avoid reading layout on every move. */
    private screenRect: DOMRect | null = null;

    getCursor(): string {
        return 'crosshair';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        this.isHolding = true;
        this.toBackground = event.altKey;
        this.screenRect = ctx.screenCtx?.canvas.getBoundingClientRect() ?? null;
        this.sampledColor = this.sampleColor(point, ctx);
        this.drawPreviewCircle(ctx, point);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.isHolding) return;
        this.sampledColor = this.sampleColor(point, ctx);
        this.drawPreviewCircle(ctx, point);
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (this.isHolding && this.sampledColor) {
            if (this.toBackground) {
                this.store.setBackgroundColor(this.sampledColor);
            } else {
                this.store.setForegroundColor(this.sampledColor);
                this.store.addRecentColor(this.sampledColor);
            }
        }
        this.reset(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        this.reset(ctx);
        super.onDeactivate(ctx);
    }

    private reset(ctx: ToolContext): void {
        this.isHolding = false;
        this.sampledColor = null;
        this.screenRect = null;
        this.clearPreview(ctx);
    }

    /**
     * Color under the cursor averaged over a `sampleSize` square. Fully transparent pixels are
     * skipped because their color is arbitrary; `null` when no opaque pixel is under the cursor.
     */
    private sampleColor(point: BrushPoint, ctx: ToolContext): string | null {
        const side = Math.max(1, Math.round(this.options.sampleSize));
        const half = Math.floor(side / 2);
        const px = Math.max(0, Math.min(Math.floor(point.x), ctx.canvasWidth - 1));
        const py = Math.max(0, Math.min(Math.floor(point.y), ctx.canvasHeight - 1));
        const x0 = Math.max(0, px - half);
        const y0 = Math.max(0, py - half);
        const width = Math.min(side, ctx.canvasWidth - x0);
        const height = Math.min(side, ctx.canvasHeight - y0);
        if (width <= 0 || height <= 0) return null;

        const data = ctx.sampleCtx().getImageData(x0, y0, width, height).data;
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] === 0) continue;
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
            count++;
        }
        if (count === 0) return null;

        return (
            '#' +
            [r / count, g / count, b / count]
                .map((c) => Math.round(c).toString(16).padStart(2, '0'))
                .join('')
        );
    }

    private drawPreviewCircle(ctx: ToolContext, point: BrushPoint): void {
        if (!ctx.screenCtx || !this.sampledColor) return;
        const sc = ctx.screenCtx;
        sc.clearRect(0, 0, sc.canvas.width, sc.canvas.height);

        const { sx, sy } = ctx.docToScreen(point.x, point.y);
        const cRect = this.screenRect ?? sc.canvas.getBoundingClientRect();
        const x = sx - cRect.left + 20;
        const y = sy - cRect.top + 20;
        const r = 18;

        const current = this.toBackground
            ? this.store.state.backgroundColor
            : this.store.state.foregroundColor;

        sc.save();
        sc.beginPath();
        sc.arc(x, y, r, Math.PI, Math.PI * 2);
        sc.fillStyle = this.sampledColor;
        sc.fill();
        sc.beginPath();
        sc.arc(x, y, r, 0, Math.PI);
        sc.fillStyle = current;
        sc.fill();
        sc.beginPath();
        sc.arc(x, y, r, 0, Math.PI * 2);
        sc.lineWidth = 2;
        sc.strokeStyle = '#ffffff';
        sc.stroke();
        sc.lineWidth = 1;
        sc.strokeStyle = 'rgba(0,0,0,0.5)';
        sc.beginPath();
        sc.arc(x, y, r + 1, 0, Math.PI * 2);
        sc.stroke();

        sc.fillStyle = '#ffffff';
        sc.font = '9px monospace';
        sc.textAlign = 'center';
        sc.fillText(this.sampledColor.toUpperCase(), x, y + r + 13);
        sc.restore();
    }

    private clearPreview(ctx: ToolContext): void {
        if (ctx.screenCtx) {
            ctx.screenCtx.clearRect(0, 0, ctx.screenCtx.canvas.width, ctx.screenCtx.canvas.height);
        }
    }
}
