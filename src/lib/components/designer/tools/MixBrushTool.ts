import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';
import type { SensorSample } from '../brushDynamics';
import { BaseTool, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { LazyPixels } from './lazyPixels';
import {
    cleanBrush,
    dabMask,
    depositPaint,
    loadedBrush,
    mixStep,
    paintUnder,
    type MixBrush
} from './mixPaint';

/**
 * Each dab recomputes layer pixels and the next reads them. The pixels accumulate in `result` and
 * the overlay holds coverage; `paintStroke` applies them via `StrokeSpec.restore`.
 */
export class MixBrushTool extends BaseTool {
    readonly type: ToolType = 'mix-brush';

    /** Survives a stroke unless the brush is reloaded or cleaned. */
    private brush: MixBrush | null = null;
    private loadedColor: string | null = null;
    private work: LazyPixels | null = null;
    private sample: LazyPixels | null = null;
    /** Valid only under the overlay coverage, so never cleared. */
    private result: OffscreenCanvasRenderingContext2D | null = null;

    getCursor(): string {
        return 'none';
    }

    protected strokeRestore(): CanvasImageSource | null {
        return this.result?.canvas ?? null;
    }

    protected dabSpacing(sample: SensorSample): number {
        return Math.max(1, this.brushRadius(sample) * 0.2);
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const result = this.resultSurface(ctx);
        if (!result || !ctx.activeLayerCtx) return;
        if (!this.beginStroke(point, ctx)) return;

        const source = this.sourceContext(ctx);
        this.work = new LazyPixels(source, ctx.canvasWidth, ctx.canvasHeight);
        this.sample = this.options.sampleAllLayers
            ? new LazyPixels(ctx.sampleCtx(), ctx.canvasWidth, ctx.canvasHeight)
            : null;
        this.prepareBrush();
        this.walker.begin(
            point,
            (dab) => this.dabSpacing(dab),
            (dab) => this.mixAt(dab, ctx)
        );
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.work) return;
        this.walker.walk(
            point,
            (dab) => this.dabSpacing(dab),
            (dab) => this.mixAt(dab, ctx)
        );
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.finish(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.finish(ctx);
        this.result = null;
        super.onDeactivate(ctx);
    }

    private finish(ctx: ToolContext): void {
        this.commitStroke(ctx, 'mixBrush');
        this.work = null;
        this.sample = null;
        this.walker.reset();
        if (this.options.mixCleanAfter) this.brush = cleanBrush();
    }

    /** Also reloads on a foreground color change, so a new color applies before cleaning. */
    private prepareBrush(): void {
        const color = this.store.state.foregroundColor;
        if (this.brush && !this.options.mixLoadAfter && color === this.loadedColor) return;
        const { r, g, b } = hexToRgb(color);
        this.brush = loadedBrush(r, g, b);
        this.loadedColor = color;
    }

    private resultSurface(ctx: ToolContext): OffscreenCanvasRenderingContext2D | null {
        const current = this.result;
        if (
            current?.canvas.width === ctx.canvasWidth &&
            current.canvas.height === ctx.canvasHeight
        ) {
            return current;
        }
        this.result = new OffscreenCanvas(ctx.canvasWidth, ctx.canvasHeight).getContext('2d');
        return this.result;
    }

    private mixAt(dab: Dab, ctx: ToolContext): void {
        const work = this.work;
        const brush = this.brush;
        const result = this.result;
        if (!work || !brush || !result) return;

        const shape = this.brushShape(dab);
        const radius = shape.radius;
        if (radius < 0.5) return;
        const { x, y } = this.scatteredPoint(dab);

        const left = Math.max(0, Math.floor(x - radius));
        const top = Math.max(0, Math.floor(y - radius));
        const right = Math.min(ctx.canvasWidth, Math.ceil(x + radius) + 1);
        const bottom = Math.min(ctx.canvasHeight, Math.ceil(y + radius) + 1);
        const width = right - left;
        const height = bottom - top;
        if (width <= 0 || height <= 0) return;

        const mask = dabMask(
            width,
            height,
            x - left,
            y - top,
            radius,
            shape.roundness,
            shape.angle,
            shape.hardness
        );
        const pixels = work.read(left, top, width, height);
        const under = this.sample ? this.sample.read(left, top, width, height) : pixels;
        const paint = mixStep(brush, paintUnder(under.data, mask), {
            wetness: this.options.mixWetness / 100,
            load: this.options.mixLoad / 100,
            mix: this.options.mixBlend / 100
        });
        if (!paint) return;

        this.damage(left, top, width, height);
        depositPaint(pixels.data, mask, paint, this.dabAlpha(dab));
        work.write(pixels, left, top);
        result.putImageData(pixels, left, top);
        const overlay = ctx.overlayCtx;
        overlay.save();
        overlay.globalAlpha = 1;
        overlay.globalCompositeOperation = 'source-over';
        overlay.fillStyle = '#000000';
        overlay.fillRect(left, top, width, height);
        overlay.restore();
    }
}
