import type { BrushPoint, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';

/**
 * Color replace: paints with the foreground color, keeping source luminosity. The stroke
 * accumulates on the overlay and composites in `color` mode so repeated passes do not darken.
 */
export class ColorReplaceTool extends BaseTool {
    readonly type: ToolType = 'color-replace';

    getCursor(): string {
        return 'none';
    }

    protected strokeComposite(): GlobalCompositeOperation {
        return 'color';
    }

    protected get keepsAlpha(): boolean {
        return true;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        if (!this.beginStroke(point, ctx)) return;
        this.paintRoundStroke(ctx, point, this.store.state.foregroundColor, true);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.paintRoundStroke(ctx, point, this.store.state.foregroundColor, false);
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        if (!this.store.state.isDrawing) return;
        this.commitStroke(ctx, 'colorReplace');
        this.walker.reset();
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) this.commitStroke(ctx, 'colorReplace');
        super.onDeactivate(ctx);
    }
}
