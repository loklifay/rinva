import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type {
    BrushPoint,
    Layer,
    Point,
    ShapeKind,
    ShapeLayerData,
    ToolMeasure,
    ToolType
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import {
    HANDLE_CURSORS,
    handlePositions,
    resizeRectConstrained,
    type HandleId,
    type ResizeModifiers
} from '../handles';
import { snapToAngle } from '../pointerInput';
import { TOOL_LABEL_KEYS } from '../toolDefs';
import {
    applyAffine,
    drawShape,
    hitsVector,
    invertAffine,
    multiplyAffine,
    translation,
    vectorLocalBox
} from '../vectorLayers';
import { newShape, SHAPE_TOOLS } from '../vectorOptions';

type ShapeType =
    | 'shape-rectangle'
    | 'shape-ellipse'
    | 'shape-triangle'
    | 'shape-polygon'
    | 'shape-star'
    | 'shape-line';

/** Handle size in screen pixels; it must not grow with zoom. */
const HANDLE_SIZE = 8;
const HANDLE_HIT = 8;

/** A line has its two endpoints as handles; other shapes have eight frame handles. */
type ShapeHandle = HandleId | 'start' | 'end';

interface Edit {
    handle: ShapeHandle | null;
    from: Point;
    start: ShapeLayerData;
}

/**
 * A drag creates a pixel-less shape layer drawn from parameters. On a selected shape a handle
 * resizes, a drag inside moves, and a drag outside the frame creates a new shape.
 */
export class ShapeTool extends BaseTool {
    readonly type: ToolType;

    private startPoint: Point | null = null;
    private endPoint: Point | null = null;
    private constrain = false;
    private fromCenter = false;
    private edit: Edit | null = null;
    private hoverHandle: ShapeHandle | null = null;

    constructor(shapeType: ShapeType = 'shape-rectangle') {
        super();
        this.type = shapeType;
    }

    private get shapeKind(): ShapeKind {
        return SHAPE_TOOLS[this.type] ?? 'rectangle';
    }

    measure(): ToolMeasure | null {
        const shape = this.edit ? this.target()?.shape : this.draft();
        return shape
            ? { width: Math.abs(shape.width), height: Math.abs(shape.height), angle: null }
            : null;
    }

    getCursor(): string {
        const handle = this.edit?.handle ?? this.hoverHandle;
        if (handle === 'start' || handle === 'end') return 'move';
        if (handle) return HANDLE_CURSORS[handle];
        return this.edit ? 'move' : 'crosshair';
    }

    onActivate(ctx: ToolContext): void {
        ctx.repaintChrome();
    }

    private target(): Layer | null {
        const layer = this.store.getActiveLayer();
        if (layer?.kind !== 'shape' || !layer.shape || layer.locked || !layer.visible) return null;
        return layer;
    }

    private reach(): number {
        return HANDLE_HIT / Math.max(0.01, this.store.state.zoom);
    }

    private handles(layer: Layer): [ShapeHandle, Point][] {
        const data = layer.shape;
        if (!data) return [];
        const matrix = data.transform;
        if (data.shape === 'line') {
            return [
                ['start', applyAffine(matrix, { x: data.x, y: data.y })],
                ['end', applyAffine(matrix, { x: data.x + data.width, y: data.y + data.height })]
            ];
        }
        const box = vectorLocalBox(layer);
        if (!box) return [];
        return handlePositions(box).map(([id, x, y]) => [id, applyAffine(matrix, { x, y })]);
    }

    private handleAt(layer: Layer, point: Point): ShapeHandle | null {
        const reach = this.reach();
        for (const [id, at] of this.handles(layer)) {
            if (Math.hypot(point.x - at.x, point.y - at.y) <= reach) return id;
        }
        return null;
    }

    onHover(point: BrushPoint, ctx: ToolContext): void {
        const layer = this.target();
        const handle = layer ? this.handleAt(layer, point) : null;
        if (handle !== this.hoverHandle) {
            this.hoverHandle = handle;
            ctx.repaintChrome();
        }
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const layer = this.target();
        if (layer?.shape) {
            const handle = this.handleAt(layer, point);
            if (handle || hitsVector(layer, point, this.reach())) {
                this.edit = { handle, from: { x: point.x, y: point.y }, start: layer.shape };
                return;
            }
        }

        this.clearOverlay(ctx);
        this.store.startDrawing();
        this.constrain = false;
        this.fromCenter = false;
        this.startPoint = { x: point.x, y: point.y };
        this.endPoint = { x: point.x, y: point.y };
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        const layer = this.target();
        if (this.edit && layer) {
            const next = this.edited(this.edit, point, {
                keepRatio: event.shiftKey,
                fromCenter: event.altKey
            });
            if (next) {
                this.store.setLayerShape(layer.id, next);
                ctx.compositeToMain?.();
                ctx.repaintChrome();
            }
            return;
        }

        if (!this.store.state.isDrawing || !this.startPoint) return;
        this.endPoint = { x: point.x, y: point.y };
        this.constrain = event.shiftKey;
        this.fromCenter = event.altKey;
        this.clearOverlay(ctx);
        const preview = this.draft();
        if (preview) drawShape(ctx.overlayCtx, preview);
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        const edit = this.edit;
        if (edit) {
            this.edit = null;
            const layer = this.target();
            if (layer?.shape && layer.shape !== edit.start) {
                ctx.canvasApi?.saveHistoryState('shapeEdit', { layerIds: [] });
            }
            ctx.repaintChrome();
            return;
        }

        if (!this.store.state.isDrawing) return;
        const shape = this.draft();
        this.startPoint = null;
        this.endPoint = null;
        this.store.endDrawing();
        this.clearOverlay(ctx);

        if (!shape || (Math.abs(shape.width) < 1 && Math.abs(shape.height) < 1)) return;

        this.store.addVectorLayer(get(t)(TOOL_LABEL_KEYS[this.type]), { kind: 'shape', shape });
        ctx.compositeToMain?.();
        ctx.repaintChrome();
        ctx.canvasApi?.saveHistoryState('shape', { layerIds: [] });
        this.store.addRecentColor(this.store.state.foregroundColor);
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.store.state.isDrawing) {
            this.store.endDrawing();
        }
        this.startPoint = null;
        this.endPoint = null;
        this.edit = null;
        this.hoverHandle = null;
        super.onDeactivate(ctx);
    }

    private draft(): ShapeLayerData | null {
        const center = this.startPoint;
        const end = this.corner();
        if (!center || !end) return null;
        const start = this.fromCenter
            ? { x: center.x * 2 - end.x, y: center.y * 2 - end.y }
            : center;
        const frame =
            this.shapeKind === 'line'
                ? { x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y }
                : {
                      x: Math.min(start.x, end.x),
                      y: Math.min(start.y, end.y),
                      width: Math.abs(end.x - start.x),
                      height: Math.abs(end.y - start.y)
                  };
        return newShape(this.shapeKind, this.options, this.store.state.foregroundColor, frame);
    }

    /** Handle edits happen in the shape's own coordinates. */
    private edited(edit: Edit, point: Point, modifiers: ResizeModifiers): ShapeLayerData | null {
        const data = edit.start;
        if (!edit.handle) {
            const shift = translation(point.x - edit.from.x, point.y - edit.from.y);
            return { ...data, transform: multiplyAffine(shift, data.transform) };
        }

        const inverse = invertAffine(data.transform);
        if (!inverse) return null;
        const local = applyAffine(inverse, point);
        if (edit.handle === 'start') {
            const endX = data.x + data.width;
            const endY = data.y + data.height;
            return {
                ...data,
                x: local.x,
                y: local.y,
                width: endX - local.x,
                height: endY - local.y
            };
        }
        if (edit.handle === 'end') {
            return { ...data, width: local.x - data.x, height: local.y - data.y };
        }
        const resized = resizeRectConstrained(
            { x: data.x, y: data.y, width: data.width, height: data.height },
            edit.handle,
            local.x,
            local.y,
            modifiers
        );
        return { ...data, ...resized };
    }

    private corner(): Point | null {
        const start = this.startPoint;
        const end = this.endPoint;
        if (!start || !end) return null;
        if (!this.constrain) return end;
        if (this.type === 'shape-line') return snapToAngle(start, end);

        const dx = end.x - start.x;
        const dy = end.y - start.y;

        const side = Math.max(Math.abs(dx), Math.abs(dy));
        return { x: start.x + side * Math.sign(dx || 1), y: start.y + side * Math.sign(dy || 1) };
    }

    drawChrome(ctx: ToolContext): void {
        const layer = this.target();
        if (!layer?.shape || this.store.state.isDrawing) return;
        const overlay = ctx.chromeCtx;
        const zoom = Math.max(0.01, this.store.state.zoom);
        const handles = this.handles(layer);

        overlay.strokeStyle = 'rgba(0, 150, 255, 0.9)';
        overlay.lineWidth = 1 / zoom;
        if (layer.shape.shape !== 'line') {
            const corners = ['tl', 'tr', 'br', 'bl']
                .map((id) => handles.find(([handle]) => handle === id)?.[1])
                .filter((corner): corner is Point => corner !== undefined);
            overlay.setLineDash([4 / zoom, 3 / zoom]);
            overlay.beginPath();
            corners.forEach((corner, index) =>
                index === 0
                    ? overlay.moveTo(corner.x, corner.y)
                    : overlay.lineTo(corner.x, corner.y)
            );
            overlay.closePath();
            overlay.stroke();
            overlay.setLineDash([]);
        }

        const size = HANDLE_SIZE / zoom;
        overlay.fillStyle = '#ffffff';
        for (const [id, at] of handles) {
            overlay.fillRect(at.x - size / 2, at.y - size / 2, size, size);
            overlay.strokeRect(at.x - size / 2, at.y - size / 2, size, size);
            if (id === this.hoverHandle) {
                overlay.fillStyle = 'rgba(0, 150, 255, 0.9)';
                overlay.fillRect(at.x - size / 4, at.y - size / 4, size / 2, size / 2);
                overlay.fillStyle = '#ffffff';
            }
        }
    }
}
