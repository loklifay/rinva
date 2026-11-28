import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import type { PixelImage } from '../filters';
import { applyDab, createField, renderField, type DisplacementField } from '../liquify';
import type { ToolContext } from './BaseTool';
import { PixelBrushTool } from './PixelBrushTool';

/**
 * The displacement field and source snapshot outlive a stroke so Reconstruct can return to the
 * original; the session holds while the document stays at the last stroke's step and layer.
 */
export class LiquifyTool extends PixelBrushTool {
    readonly type: ToolType = 'liquify';

    private session: {
        layerId: string;
        source: PixelImage;
        field: DisplacementField;
        entry: unknown;
    } | null = null;
    private lastPoint: Point | null = null;

    protected historyAction(): string {
        return 'liquify';
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (!this.beginPixelStroke(point, ctx)) return;
        this.ensureSession(ctx);
        this.lastPoint = { x: point.x, y: point.y };
        if (this.options.liquifyMode !== 'push') this.dab(point, point, ctx);
    }

    /** Liquify radius ignores pressure, so spacing does too. */
    protected dabSpacing(): number {
        return Math.max(1, this.options.size / 8);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing || !this.lastPoint) return;
        this.forEachBrushStep(point, (at) => {
            const previous = this.lastPoint ?? at;
            this.dab(previous, at, ctx);
            this.lastPoint = { x: at.x, y: at.y };
        });
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.finish(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.finish(ctx);
        this.session = null;
        this.lastPoint = null;
        super.onDeactivate(ctx);
    }

    private finish(ctx: ToolContext): void {
        this.commitWorkCopy(ctx, 'liquify');
        this.lastPoint = null;
        if (this.session) this.session.entry = this.currentEntry();
    }

    private currentEntry(): unknown {
        const state = this.store.state;
        return state.history[state.historyIndex];
    }

    private ensureSession(ctx: ToolContext): void {
        const layerId = this.store.state.activeLayerId ?? '';
        const session = this.session;
        if (
            session?.layerId === layerId &&
            session.entry === this.currentEntry() &&
            session.field.width === ctx.canvasWidth &&
            session.field.height === ctx.canvasHeight
        ) {
            return;
        }
        const source = this.sourceContext(ctx).getImageData(
            0,
            0,
            ctx.canvasWidth,
            ctx.canvasHeight
        );
        this.session = {
            layerId,
            source: { data: source.data, width: source.width, height: source.height },
            field: createField(ctx.canvasWidth, ctx.canvasHeight),
            entry: null
        };
    }

    private dab(from: Point, to: Point, ctx: ToolContext): void {
        const session = this.session;
        if (!session) return;
        const radius = Math.max(1, this.options.size / 2);
        const rect = applyDab(session.field, {
            x: to.x,
            y: to.y,
            radius,
            strength: Math.min(1, Math.max(0, this.options.liquifyStrength / 100)),
            mode: this.options.liquifyMode,
            dragX: to.x - from.x,
            dragY: to.y - from.y
        });
        if (!rect) return;
        this.paintRegion(ctx, to, radius, (region, originX, originY) =>
            renderField(
                session.source,
                session.field,
                { x: originX, y: originY, width: region.width, height: region.height },
                region.data
            )
        );
    }
}
