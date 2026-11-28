import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import { panByScreen } from '../viewTransform';
import { BaseTool, type ToolContext } from './BaseTool';

/**
 * Hand tool. Panning uses screen coordinates because document coordinates shift with the pan
 * itself.
 */
export class HandTool extends BaseTool {
    readonly type: ToolType = 'hand';

    private lastScreen: Point | null = null;

    getCursor(): string {
        return this.lastScreen ? 'grabbing' : 'grab';
    }

    onMouseDown(_point: BrushPoint, _ctx: ToolContext, event: MouseEvent): void {
        this.lastScreen = { x: event.clientX, y: event.clientY };
    }

    onMouseMove(_point: BrushPoint, _ctx: ToolContext, event: MouseEvent): void {
        if (!this.lastScreen) return;
        const pan = panByScreen(
            this.store.view(),
            event.clientX - this.lastScreen.x,
            event.clientY - this.lastScreen.y
        );
        this.store.setPan(pan.panX, pan.panY);
        this.lastScreen = { x: event.clientX, y: event.clientY };
    }

    onMouseUp(): void {
        this.lastScreen = null;
    }

    onDeactivate(): void {
        this.lastScreen = null;
    }
}
