import type {
    BrushPoint,
    Point,
    SelectionBounds,
    SelectionData,
    SelectionMode,
    ToolMeasure,
    ToolType
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { arrowNudge } from './nudge';
import { clearScreenLayer } from '../screenLayers';
import { translateSelection } from '../selection';
import { HANDLE_CURSORS, hitTestHandle, resizeRectConstrained, type HandleId } from '../handles';

type DragState = 'idle' | 'drawing' | 'moving' | 'resizing';

/** The selection frame sits on whole pixels; a fractional edge would add a translucent border. */
function snapPoint(point: Point): Point {
    return { x: Math.round(point.x), y: Math.round(point.y) };
}

function snapRect(rect: SelectionBounds): SelectionBounds {
    const x = Math.round(rect.x);
    const y = Math.round(rect.y);
    return {
        x,
        y,
        width: Math.max(1, Math.round(rect.x + rect.width) - x),
        height: Math.max(1, Math.round(rect.y + rect.height) - y)
    };
}

function strokeDashed(target: ToolContext['selectionCtx'], path: Path2D, dash: number): void {
    target.lineDashOffset = 0;
    target.strokeStyle = '#ffffff';
    target.stroke(path);
    target.lineDashOffset = dash;
    target.strokeStyle = '#000000';
    target.stroke(path);
}

/** Handle hit radius in screen pixels; it must not grow with zoom. */
const HANDLE_RADIUS = 6;

export class SelectionTool extends BaseTool {
    readonly type: ToolType;

    private drag: DragState = 'idle';
    private selectionStart: Point | null = null;
    private selectionEnd: Point | null = null;
    private activeHandle: HandleId | null = null;
    private hoverHandle: HandleId | null = null;
    private isHoveringInside = false;
    private moveStart: Point | null = null;
    /** Edits are computed from this, since per-step rounding would swallow slow movement. */
    private selectionAtStart: SelectionData | null = null;
    /** Applied on release; `setSelection` bakes an off-canvas ellipse into a slow mask. */
    private editing: SelectionData | null = null;
    private mode: SelectionMode = 'new';
    /** Shift and Alt before the drag set the combine mode; during it, square and from-center. */
    private shiftAtStart = false;
    private altAtStart = false;
    private constrain = false;
    private fromCenter = false;

    constructor(toolType: 'select-rectangle' | 'select-ellipse' = 'select-rectangle') {
        super();
        this.type = toolType;
    }

    getCursor(): string {
        if (this.drag === 'moving') return 'move';
        if (this.drag === 'resizing' && this.activeHandle) {
            return HANDLE_CURSORS[this.activeHandle];
        }
        if (this.hoverHandle) return HANDLE_CURSORS[this.hoverHandle];
        if (this.isHoveringInside) return 'move';
        return 'crosshair';
    }

    measure(): ToolMeasure | null {
        const bounds =
            this.drag === 'drawing' ? this.getEffectiveBounds() : (this.editing?.bounds ?? null);
        return bounds ? { width: bounds.width, height: bounds.height, angle: null } : null;
    }

    private editable(): SelectionData | null {
        const sel = this.store.state.selection;
        if (!sel || sel.inverted) return null;
        const wanted = this.type === 'select-rectangle' ? 'rectangle' : 'ellipse';
        return sel.type === wanted ? sel : null;
    }

    private handleRadius(): number {
        return HANDLE_RADIUS / Math.max(0.01, this.store.state.zoom);
    }

    onHover(point: BrushPoint): void {
        const sel = this.editable();
        if (!sel) {
            this.hoverHandle = null;
            this.isHoveringInside = false;
            return;
        }
        this.hoverHandle = hitTestHandle(point, sel.bounds, this.handleRadius());
        this.isHoveringInside = !this.hoverHandle && this.isInsideBounds(point, sel.bounds);
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        const sel = this.editable();
        if (sel && !event.shiftKey && !event.altKey) {
            const handle = hitTestHandle(point, sel.bounds, this.handleRadius());
            if (handle) {
                this.activeHandle = handle;
                this.beginEdit('resizing', point, sel, ctx);
                return;
            }
            if (this.isInsideBounds(point, sel.bounds)) {
                this.beginEdit('moving', point, sel, ctx);
                return;
            }
        }

        this.mode = this.resolveSelectionMode(event);
        this.shiftAtStart = event.shiftKey;
        this.altAtStart = event.altKey;
        this.constrain = false;
        this.fromCenter = false;
        this.selectionStart = snapPoint(point);
        this.selectionEnd = snapPoint(point);
        this.drag = 'drawing';
        this.store.setSelecting(true);
        clearScreenLayer(ctx.selectionCtx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.drag === 'drawing') {
            this.selectionEnd = snapPoint(point);
            this.constrain = event.shiftKey && !this.shiftAtStart;
            this.fromCenter = event.altKey && !this.altAtStart;
            const bounds = this.getEffectiveBounds();
            if (bounds) this.drawPreview(ctx, bounds);
            return;
        }

        const sel = this.selectionAtStart;
        if (!sel || !this.moveStart) return;
        const start = sel.bounds;

        if (this.drag === 'moving') {
            this.replaceBounds(sel, ctx, {
                x: start.x + Math.round(point.x - this.moveStart.x),
                y: start.y + Math.round(point.y - this.moveStart.y),
                width: start.width,
                height: start.height
            });
        } else if (this.drag === 'resizing' && this.activeHandle) {
            const resized = resizeRectConstrained(
                start,
                this.activeHandle,
                Math.round(point.x),
                Math.round(point.y),
                { keepRatio: event.shiftKey, fromCenter: event.altKey }
            );
            this.replaceBounds(sel, ctx, snapRect(resized));
        }
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.drag === 'drawing') {
            this.constrain = event.shiftKey && !this.shiftAtStart;
            this.fromCenter = event.altKey && !this.altAtStart;
            this.finalize(ctx);
        }
        this.endEdit(ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        const step = arrowNudge(event);
        const sel = this.store.state.selection;
        if (!step || !sel || this.drag !== 'idle') return false;
        event.preventDefault();
        this.commitSelection(
            translateSelection(sel, step.x, step.y),
            'selectionMove',
            ctx,
            'selectionNudge'
        );
        return true;
    }

    onDeactivate(ctx: ToolContext): void {
        this.selectionStart = null;
        this.selectionEnd = null;
        this.endEdit(ctx);
        this.hoverHandle = null;
        this.isHoveringInside = false;
        this.store.setSelecting(false);
        super.onDeactivate(ctx);
    }

    private beginEdit(
        drag: 'moving' | 'resizing',
        point: Point,
        sel: SelectionData,
        ctx: ToolContext
    ): void {
        this.drag = drag;
        this.moveStart = { x: point.x, y: point.y };
        this.selectionAtStart = sel;
        this.editing = sel;
        this.store.setSelecting(true);
        this.drawPreview(ctx, sel.bounds);
    }

    /** A press without movement yields the same object, so no history step is written. */
    private endEdit(ctx: ToolContext): void {
        const edited = this.drag === 'moving' || this.drag === 'resizing';
        const action = this.drag === 'moving' ? 'selectionMove' : 'selectionResize';
        const result = this.editing;
        this.drag = 'idle';
        this.activeHandle = null;
        this.moveStart = null;
        this.selectionAtStart = null;
        this.editing = null;
        if (!edited) return;
        clearScreenLayer(ctx.selectionCtx);
        this.commitSelection(result, action, ctx);
        this.store.setSelecting(false);
    }

    /** Selections are immutable: mask and path are cached per object. */
    private replaceBounds(sel: SelectionData, ctx: ToolContext, bounds: SelectionBounds): void {
        this.editing = { ...sel, bounds };
        this.drawPreview(ctx, bounds);
    }

    private getEffectiveBounds(): SelectionBounds | null {
        if (!this.selectionStart || !this.selectionEnd) return null;

        const startX = this.selectionStart.x;
        const startY = this.selectionStart.y;
        let endX = this.selectionEnd.x;
        let endY = this.selectionEnd.y;

        if (this.constrain) {
            const dx = endX - startX;
            const dy = endY - startY;
            const size = Math.max(Math.abs(dx), Math.abs(dy));
            endX = startX + size * Math.sign(dx || 1);
            endY = startY + size * Math.sign(dy || 1);
        }

        if (this.fromCenter) {
            const halfW = Math.abs(endX - startX);
            const halfH = Math.abs(endY - startY);
            return { x: startX - halfW, y: startY - halfH, width: halfW * 2, height: halfH * 2 };
        }

        return {
            x: Math.min(startX, endX),
            y: Math.min(startY, endY),
            width: Math.abs(endX - startX),
            height: Math.abs(endY - startY)
        };
    }

    private isInsideBounds(point: Point, bounds: SelectionBounds): boolean {
        return (
            point.x >= bounds.x &&
            point.x <= bounds.x + bounds.width &&
            point.y >= bounds.y &&
            point.y <= bounds.y + bounds.height
        );
    }

    /** Outlines the shape's intersection with the canvas, the part that remains selected. */
    private drawPreview(ctx: ToolContext, b: SelectionBounds): void {
        const zoom = Math.max(0.01, this.store.state.zoom);
        const dash = 4 / zoom;
        const sCtx = ctx.selectionCtx;
        clearScreenLayer(sCtx);
        sCtx.save();
        sCtx.setLineDash([dash, dash]);
        sCtx.lineWidth = 1 / zoom;

        const canvasEdge = new Path2D();
        canvasEdge.rect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        const outline = new Path2D();
        if (this.type === 'select-ellipse') {
            outline.ellipse(
                b.x + b.width / 2,
                b.y + b.height / 2,
                b.width / 2,
                b.height / 2,
                0,
                0,
                Math.PI * 2
            );
        } else {
            outline.rect(b.x, b.y, b.width, b.height);
        }

        sCtx.clip(canvasEdge);
        strokeDashed(sCtx, outline, dash);
        sCtx.clip(outline);
        strokeDashed(sCtx, canvasEdge, dash);
        sCtx.restore();
    }

    private finalize(ctx: ToolContext): void {
        const b = this.getEffectiveBounds();
        this.selectionStart = null;
        this.selectionEnd = null;
        clearScreenLayer(ctx.selectionCtx);

        // A click without a drag clears the selection, except when combining.
        if (!b || b.width < 1 || b.height < 1) {
            if (this.mode === 'new') this.commitSelection(null, 'deselect', ctx);
            this.store.setSelecting(false);
            return;
        }

        const rectangle = this.type === 'select-rectangle';
        const selection: SelectionData = {
            type: rectangle ? 'rectangle' : 'ellipse',
            bounds: b,
            feather: this.options.feather,
            antiAlias: this.options.antiAlias
        };

        this.applySelection(
            selection,
            this.mode,
            ctx,
            rectangle ? 'selectRectangle' : 'selectEllipse'
        );
    }
}
