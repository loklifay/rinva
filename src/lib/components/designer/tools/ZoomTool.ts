import type { BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import type { ViewState } from '../viewTransform';
import { BaseTool, type ToolContext } from './BaseTool';

/** Zoom factor per click. */
const STEP = 1.25;

/** Movement in screen pixels after which a press is a drag, not a click. */
const SCRUB_THRESHOLD = 3;

/** Screen pixels of dragging that double the zoom. */
const SCRUB_DOUBLING = 100;

interface Scrub {
    anchor: Point;
    startX: number;
    from: ViewState;
    zoomOut: boolean;
    moved: boolean;
}

/**
 * Zoom tool. Zooms around the press point, not the canvas center; a click fires on release, when
 * it is clear it was not a drag.
 */
export class ZoomTool extends BaseTool {
    readonly type: ToolType = 'zoom';

    private altHeld = false;
    private scrub: Scrub | null = null;

    getCursor(): string {
        return this.altHeld ? 'zoom-out' : 'zoom-in';
    }

    onHover(_point: BrushPoint, _ctx: ToolContext, event: MouseEvent): void {
        this.altHeld = event.altKey;
    }

    onMouseDown(point: BrushPoint, _ctx: ToolContext, event: MouseEvent): void {
        this.altHeld = event.altKey;
        this.scrub = {
            anchor: { x: point.x, y: point.y },
            startX: event.clientX,
            from: this.store.view(),
            zoomOut: event.altKey,
            moved: false
        };
    }

    onMouseMove(_point: BrushPoint, _ctx: ToolContext, event: MouseEvent): void {
        const scrub = this.scrub;
        if (!scrub) return;
        const dx = event.clientX - scrub.startX;
        if (!scrub.moved && Math.abs(dx) < SCRUB_THRESHOLD) return;
        scrub.moved = true;
        this.store.zoomAt(
            scrub.anchor,
            scrub.from.zoom * Math.pow(2, dx / SCRUB_DOUBLING),
            scrub.from
        );
    }

    onMouseUp(): void {
        const scrub = this.scrub;
        this.scrub = null;
        if (!scrub || scrub.moved) return;
        this.store.zoomAt(scrub.anchor, scrub.from.zoom * (scrub.zoomOut ? 1 / STEP : STEP));
    }

    onWheel(event: WheelEvent, ctx: ToolContext): boolean {
        if (event.ctrlKey || event.altKey || event.shiftKey) return false;
        const factor = event.deltaY < 0 ? STEP : 1 / STEP;
        this.store.zoomAt(
            ctx.screenToDoc(event.clientX, event.clientY),
            this.store.state.zoom * factor
        );
        return true;
    }

    onDeactivate(ctx: ToolContext): void {
        this.scrub = null;
        super.onDeactivate(ctx);
    }
}
