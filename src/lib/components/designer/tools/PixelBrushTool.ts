import type { BrushPoint, Point, SelectionMask } from '#lib/types/designer.js';
import { blendByCoverage } from '../corrections';
import { rasterizeSelection } from '../selection';
import { BaseTool, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { LazyPixels } from './lazyPixels';

/** Transparency lock: smudge and liquify must not drag paint into transparent areas. */
export function keepAlphaOf(result: ImageData, original: ImageData): void {
    const out = result.data;
    const before = original.data;
    for (let i = 0; i < out.length; i += 4) {
        const alpha = before[i + 3];
        if (alpha === 0 || out[i + 3] === 0) {
            out[i] = before[i];
            out[i + 1] = before[i + 1];
            out[i + 2] = before[i + 2];
        }
        out[i + 3] = alpha;
    }
}

function coverageIn(
    mask: SelectionMask,
    x: number,
    y: number,
    width: number,
    height: number
): Uint8Array {
    const out = new Uint8Array(width * height);
    for (let row = 0; row < height; row++) {
        const start = (y + row) * mask.width + x;
        out.set(mask.data.subarray(start, start + width), row * width);
    }
    return out;
}

/** Base for tools that recompute existing pixels on a copy of the layer, shown on the overlay. */
export abstract class PixelBrushTool extends BaseTool {
    /** The next dab is computed on top of the results so far. */
    private work: LazyPixels | null = null;

    /** Dabs blend with the original by coverage, so outside changes do not leak inside. */
    private clip: { coverage: SelectionMask; original: LazyPixels } | null = null;

    getCursor(): string {
        return 'none';
    }

    protected get livePreview(): boolean {
        return false;
    }

    /** The tool places the first dab itself (smudge and liquify treat it specially). */
    protected beginPixelStroke(point: BrushPoint, ctx: ToolContext): boolean {
        if (!this.beginStroke(point, ctx)) return false;
        const source = this.sourceContext(ctx);
        const { canvasWidth: width, canvasHeight: height } = ctx;
        this.work = new LazyPixels(source, width, height);
        const selection = this.store.state.selection;
        this.clip = selection
            ? {
                  coverage: rasterizeSelection(selection, width, height),
                  original: new LazyPixels(source, width, height)
              }
            : null;
        this.walker.begin(
            point,
            (dab) => this.dabSpacing(dab),
            () => {}
        );
        return true;
    }

    protected commitPixelStroke(ctx: ToolContext, action: string): void {
        this.commitWorkCopy(ctx, action);
    }

    /** The work copy replaces the layer; compositing cannot make pixels more transparent. */
    protected commitWorkCopy(ctx: ToolContext, action: string): void {
        const work = this.work;
        const target = ctx.activeLayerCtx;
        this.store.endDrawing();
        this.releaseWork();
        this.walker.reset();
        const rect = this.strokeRect(ctx);
        if (!work || !target || rect.width <= 0 || rect.height <= 0) {
            this.clearOverlay(ctx);
            return;
        }
        ctx.markDirty(rect, 'image');
        const result = work.read(rect.x, rect.y, rect.width, rect.height);
        if (this.store.getActiveLayer()?.lockTransparency) {
            keepAlphaOf(result, target.getImageData(rect.x, rect.y, rect.width, rect.height));
        }
        target.putImageData(result, rect.x, rect.y);
        this.clearOverlay(ctx);
        ctx.compositeToMain?.();
        ctx.canvasApi?.saveHistoryState(action);
    }

    protected releaseWork(): void {
        this.work = null;
        this.clip = null;
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.commitPixelStroke(ctx, this.historyAction());
        this.releaseWork();
        super.onDeactivate(ctx);
    }

    protected abstract historyAction(): string;

    /**
     * Seamless tiling shifts the square origin back, so `process` must compute from `center`.
     * `pad` is margin for window filters.
     */
    protected paintRegion(
        ctx: ToolContext,
        center: Point,
        radius: number,
        process: (region: ImageData, originX: number, originY: number) => void,
        pad = 0
    ): void {
        if (!this.work || radius < 0.5) return;
        const reach = radius + pad;
        const box = {
            x: center.x - reach,
            y: center.y - reach,
            width: reach * 2 + 1,
            height: reach * 2 + 1
        };
        for (const shift of this.wrapShifts(box, ctx)) {
            this.paintRegionCopy(
                ctx,
                { x: center.x + shift.x, y: center.y + shift.y },
                reach,
                (region, originX, originY) => process(region, originX - shift.x, originY - shift.y)
            );
        }
    }

    /** [`paintRegion`] for color-only dabs; skips transparent and zero-[`falloff`] pixels. */
    protected paintDabPixels(
        ctx: ToolContext,
        center: Point,
        radius: number,
        prepare: (region: ImageData) => (index: number, falloff: number) => void,
        pad = 0
    ): void {
        this.paintRegion(
            ctx,
            center,
            radius,
            (region, originX, originY) => {
                const visit = prepare(region);
                const data = region.data;
                const cx = center.x - originX;
                const cy = center.y - originY;
                for (let y = 0; y < region.height; y++) {
                    for (let x = 0; x < region.width; x++) {
                        const falloff = this.falloff(x - cx, y - cy, radius);
                        if (falloff <= 0) continue;
                        const index = (y * region.width + x) * 4;
                        if (data[index + 3] === 0) continue;
                        visit(index, falloff);
                    }
                }
            },
            pad
        );
    }

    private paintRegionCopy(
        ctx: ToolContext,
        center: Point,
        reach: number,
        process: (region: ImageData, originX: number, originY: number) => void
    ): void {
        const work = this.work;
        if (!work) return;
        const x0 = Math.max(0, Math.floor(center.x - reach));
        const y0 = Math.max(0, Math.floor(center.y - reach));
        const x1 = Math.min(ctx.canvasWidth, Math.ceil(center.x + reach) + 1);
        const y1 = Math.min(ctx.canvasHeight, Math.ceil(center.y + reach) + 1);
        const width = x1 - x0;
        const height = y1 - y0;
        if (width <= 0 || height <= 0) return;

        this.damage(x0, y0, width, height);
        const region = work.read(x0, y0, width, height);
        process(region, x0, y0);
        const clip = this.clip;
        if (clip) {
            blendByCoverage(
                clip.original.read(x0, y0, width, height).data,
                region.data,
                coverageIn(clip.coverage, x0, y0, width, height)
            );
        }
        work.write(region, x0, y0);
        ctx.overlayCtx.putImageData(region, x0, y0);
    }

    /** The spacing remainder carries across events, so strength does not depend on event rate. */
    protected forEachBrushStep(to: BrushPoint, step: (at: Dab) => void): void {
        this.walker.walk(to, (dab) => this.dabSpacing(dab), step);
    }

    protected falloff(dx: number, dy: number, radius: number, hardness = this.options.hardness) {
        const distance = Math.hypot(dx, dy);
        if (distance > radius) return 0;
        const solid = radius * Math.min(1, Math.max(0, hardness / 100));
        if (distance <= solid || radius === solid) return 1;
        return 1 - (distance - solid) / (radius - solid);
    }
}

export abstract class DabStrokeTool extends PixelBrushTool {
    protected abstract applyDab(point: BrushPoint, ctx: ToolContext): void;

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (!this.beginPixelStroke(point, ctx)) return;
        this.applyDab(point, ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.forEachBrushStep(point, (at) => this.applyDab(at, ctx));
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.commitPixelStroke(ctx, this.historyAction());
    }
}
