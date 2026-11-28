import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import type { SensorSample } from '../brushDynamics';
import type { ToolContext } from './BaseTool';
import type { Dab } from './dabWalker';
import { colorShift, drawPatch, type ColorShift, type StrokePixels } from './patchTransfer';
import { SampledStrokeTool } from './SampledStrokeTool';

/**
 * Patch: moves the Alt-clicked area under the brush and color-matches it to the surroundings. It
 * is feathered to avoid hard seams.
 */
export class PatchTool extends SampledStrokeTool {
    readonly type: ToolType = 'patch';
    protected readonly historyAction = 'patch';

    /** Sample offset from the brush; persists past the stroke in aligned mode. */
    private offset: Point | null = null;

    /** Color shift for the whole stroke, since every dab shares one source. */
    private shift: ColorShift | null = null;

    getCursor(): string {
        return 'none';
    }

    cursorSource(point: Point): Point | null {
        if (this.offset) {
            return { x: point.x + this.offset.x, y: point.y + this.offset.y };
        }
        return this.options.stampSource;
    }

    cursorSample(ctx: ToolContext): CanvasImageSource | null {
        return this.sourceContext(ctx).canvas;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (event.altKey) {
            this.store.setStampSource(point);
            this.offset = null;
            return;
        }

        const source = this.options.stampSource;
        if (!source) return;
        if (!this.offset) this.offset = { x: source.x - point.x, y: source.y - point.y };
        this.shift = null;
        this.startSampledStroke(point, ctx);
    }

    protected dabSpacing(sample: SensorSample): number {
        return Math.max(1, this.brushRadius(sample) * 0.4);
    }

    onMouseUp(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        super.onMouseUp(point, ctx);
        if (!this.options.stampAligned) this.offset = null;
    }

    onDeactivate(ctx: ToolContext): void {
        super.onDeactivate(ctx);
        this.offset = null;
    }

    protected stampAt(point: Dab, pixels: StrokePixels, ctx: ToolContext): void {
        const offset = this.offset;
        if (!offset) return;

        const radius = Math.floor(this.brushRadius(point));
        if (radius < 1) return;

        const target = { x: Math.round(point.x), y: Math.round(point.y) };
        const source = { x: Math.round(point.x + offset.x), y: Math.round(point.y + offset.y) };
        this.shift ??= colorShift(pixels.layer, source, target, radius);
        if (!this.shift) return;

        this.damage(target.x - radius, target.y - radius, radius * 2 + 1, radius * 2 + 1);
        drawPatch(ctx.overlayCtx, {
            pixels,
            source,
            target,
            radius,
            hardness: this.options.hardness / 100,
            opacity: this.dabAlpha(point),
            shift: this.shift
        });
    }
}
