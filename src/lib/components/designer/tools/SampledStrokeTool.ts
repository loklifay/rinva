import type { BrushPoint } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { LazyPixels } from './lazyPixels';
import type { StrokePixels } from './patchTransfer';
import { healStroke } from './strokeHeal';

/**
 * Samples come from a snapshot taken at stroke start, so a dab never reads what the previous one
 * copied. On release [`healStroke`] matches the whole stroke, not each dab, to its surroundings.
 */
export abstract class SampledStrokeTool extends BaseTool {
    protected pixels: StrokePixels | null = null;

    protected abstract readonly historyAction: string;

    protected abstract stampAt(dab: Dab, pixels: StrokePixels, ctx: ToolContext): void;

    protected startSampledStroke(point: BrushPoint, ctx: ToolContext): boolean {
        if (!this.beginStroke(point, ctx)) return false;
        const layer = this.sourceContext(ctx);
        this.pixels = {
            layer: new LazyPixels(layer, ctx.canvasWidth, ctx.canvasHeight),
            source: LazyPixels.blank(layer, ctx.canvasWidth, ctx.canvasHeight)
        };
        this.walker.begin(
            point,
            (dab) => this.dabSpacing(dab),
            (dab) => this.stamp(dab, ctx)
        );
        return true;
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.walker.walk(
            point,
            (dab) => this.dabSpacing(dab),
            (dab) => this.stamp(dab, ctx)
        );
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.finishStroke(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.finishStroke(ctx);
        this.resetStroke();
        super.onDeactivate(ctx);
    }

    private finishStroke(ctx: ToolContext): void {
        const area = this.strokeDamage();
        if (this.pixels && area) healStroke(ctx.overlayCtx, this.pixels, area);
        this.commitStroke(ctx, this.historyAction);
        this.resetStroke();
    }

    private resetStroke(): void {
        this.pixels = null;
        this.walker.reset();
    }

    private stamp(dab: Dab, ctx: ToolContext): void {
        if (this.pixels) this.stampAt(dab, this.pixels, ctx);
    }
}
