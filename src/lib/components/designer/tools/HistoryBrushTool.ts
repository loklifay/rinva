import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, stampDab, type ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';

/** The overlay holds coverage only; `paintStroke` restores. No fallback to the flattened image. */
export class HistoryBrushTool extends BaseTool {
    readonly type: ToolType = 'history-brush';
    private source: OffscreenCanvas | null = null;

    getCursor(): string {
        return 'none';
    }

    protected strokeRestore(): CanvasImageSource | null {
        return this.source;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const layer = this.store.getActiveLayer();
        if (!layer || this.isLayerLocked) return;
        const found = ctx.canvasApi?.historySourcePixels(layer.id);
        if (!found || found.kind !== 'ready') {
            toast.info(
                get(t)(
                    found?.kind === 'size'
                        ? 'designer.historyBrush.otherSize'
                        : 'designer.historyBrush.noLayer'
                )
            );
            return;
        }
        this.source = found.image;
        if (!this.beginStroke(point, ctx)) {
            this.source = null;
            return;
        }
        this.paintTo(point, ctx, true);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.source) return;
        this.paintTo(point, ctx, false);
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.source) return;
        this.finish(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing && this.source) this.finish(ctx);
        super.onDeactivate(ctx);
    }

    private finish(ctx: ToolContext): void {
        this.commitStroke(ctx, 'historyBrush');
        this.walker.reset();
        this.source = null;
    }

    private paintTo(point: BrushPoint, ctx: ToolContext, start: boolean): void {
        const overlay = ctx.overlayCtx;
        const emit = (dab: Dab) => {
            const shape = this.brushShape(dab);
            const radius = shape.radius;
            this.damage(dab.x - radius, dab.y - radius, radius * 2, radius * 2);
            overlay.save();
            overlay.globalCompositeOperation = 'source-over';
            overlay.globalAlpha = this.dabAlpha(dab);
            stampDab(overlay, dab.x, dab.y, shape, '#000000');
            overlay.restore();
            this.stampCeiling(ctx, dab, (map, tint) => stampDab(map, dab.x, dab.y, shape, tint));
        };
        const spacing = (dab: Dab) => this.dabSpacing(dab);
        if (start) this.walker.begin(point, spacing, emit);
        else this.walker.walk(point, spacing, emit);
    }
}
