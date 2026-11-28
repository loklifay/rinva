import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, stampDab, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { LazyPixels } from './lazyPixels';

/** Width of the soft tolerance edge in channel levels; a hard threshold leaves a ragged fringe. */
const TOLERANCE_SOFTNESS = 8;

/**
 * Background eraser: erases only pixels similar to the one under the brush center at press time.
 * Similarity is the largest per-channel difference.
 */
export class BgEraserTool extends BaseTool {
    readonly type: ToolType = 'bg-eraser';

    private sampleColor: [number, number, number] | null = null;
    private sample: LazyPixels | null = null;
    private patch: OffscreenCanvasRenderingContext2D | null = null;

    getCursor(): string {
        return 'none';
    }

    protected strokeComposite(): GlobalCompositeOperation {
        return 'destination-out';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const px = Math.floor(point.x);
        const py = Math.floor(point.y);
        if (px < 0 || px >= ctx.canvasWidth || py < 0 || py >= ctx.canvasHeight) return;
        if (!this.beginStroke(point, ctx)) return;

        this.sample = new LazyPixels(this.sourceContext(ctx), ctx.canvasWidth, ctx.canvasHeight);
        const seed = this.sample.read(px, py, 1, 1).data;
        this.sampleColor = [seed[0], seed[1], seed[2]];
        this.walker.begin(
            point,
            (dab) => this.dabSpacing(dab),
            (dab) => this.eraseAt(dab, ctx)
        );
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.sampleColor) return;
        this.walker.walk(
            point,
            (dab) => this.dabSpacing(dab),
            (dab) => this.eraseAt(dab, ctx)
        );
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.commitStroke(ctx, 'backgroundEraser');
        this.reset();
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.commitStroke(ctx, 'backgroundEraser');
        this.reset();
        super.onDeactivate(ctx);
    }

    private reset(): void {
        this.sampleColor = null;
        this.sample = null;
        this.patch = null;
        this.walker.reset();
    }

    /** Dab canvas shared across the stroke; grows with the dab. */
    private patchSurface(width: number, height: number): OffscreenCanvasRenderingContext2D | null {
        let patch = this.patch;
        if (!patch || patch.canvas.width < width || patch.canvas.height < height) {
            patch = new OffscreenCanvas(width, height).getContext('2d');
            this.patch = patch;
        }
        patch?.clearRect(0, 0, width, height);
        return patch;
    }

    private eraseAt(dab: Dab, ctx: ToolContext): void {
        const sample = this.sample;
        const target = this.sampleColor;
        if (!sample || !target) return;

        const { tolerance } = this.options;
        const radius = Math.max(0.5, this.brushRadius(dab));
        const x0 = Math.max(0, Math.floor(dab.x - radius));
        const y0 = Math.max(0, Math.floor(dab.y - radius));
        const x1 = Math.min(ctx.canvasWidth, Math.ceil(dab.x + radius));
        const y1 = Math.min(ctx.canvasHeight, Math.ceil(dab.y + radius));
        const w = x1 - x0;
        const h = y1 - y0;
        if (w <= 0 || h <= 0) return;

        const patchCtx = this.patchSurface(w, h);
        if (!patchCtx) return;

        const pixels = sample.read(x0, y0, w, h);
        const src = pixels.data;
        const mask = patchCtx.createImageData(w, h);
        const md = mask.data;

        for (let row = 0; row < h; row++) {
            for (let column = 0; column < w; column++) {
                const distance = Math.hypot(x0 + column + 0.5 - dab.x, y0 + row + 0.5 - dab.y);
                const edge = Math.min(1, Math.max(0, radius - distance + 0.5));
                if (edge <= 0) continue;

                const i = (row * w + column) * 4;
                const difference = Math.max(
                    Math.abs(src[i] - target[0]),
                    Math.abs(src[i + 1] - target[1]),
                    Math.abs(src[i + 2] - target[2])
                );
                const match = Math.min(
                    1,
                    Math.max(0, 1 - (difference - tolerance) / TOLERANCE_SOFTNESS)
                );
                md[i + 3] = Math.round(255 * edge * match);
            }
        }

        patchCtx.putImageData(mask, 0, 0);
        this.damage(x0, y0, w, h);
        const overlay = ctx.overlayCtx;
        overlay.save();
        overlay.globalAlpha = this.dabAlpha(dab);
        overlay.drawImage(patchCtx.canvas, 0, 0, w, h, x0, y0, w, h);
        overlay.restore();
        this.stampCeiling(ctx, dab, (map, tint) =>
            stampDab(map, dab.x, dab.y, { radius, roundness: 100, angle: 0, hardness: 100 }, tint)
        );
    }
}
