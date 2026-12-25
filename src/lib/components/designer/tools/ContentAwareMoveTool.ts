import { get } from 'svelte/store';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { t } from '#lib/i18n/index.js';
import { errorText, isCancelled } from '#lib/errors.js';
import { ensureNotCancelled, nextBatchId } from '#lib/services/batch-cancel.js';
import { contentAwareMove, watchContentFillProgress } from '#lib/services/tauri/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import type {
    Affine,
    BrushPoint,
    Layer,
    PixelRect,
    Point,
    SelectionData,
    ToolMeasure,
    ToolType
} from '#lib/types/designer.js';
import { atOrigin } from '../placedPixels';
import { intersectRect, unionRect } from '../pixelRect';
import { encodePng, withPngBitmap } from '../png';
import { selectionFillMask } from '../fill';
import { translation } from '../vectorLayers';
import {
    INSIDE_THRESHOLD,
    extractSelection,
    rasterizeSelection,
    selectionBounds,
    selectionOutline,
    translateSelection
} from '../selection';
import { BaseTool, type ToolContext } from './BaseTool';
import { LassoTool } from './LassoTool';
import { arrowNudge } from './nudge';
import { TransformFrame, carrySelection, frameAround } from './transformFrame';

type Surface = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** The cutout, its selection and the layer they came from. */
interface Grab {
    selection: SelectionData;
    piece: { canvas: OffscreenCanvas; bounds: PixelRect };
    layer: Layer;
    target: Surface;
}

interface Drag extends Grab {
    origin: Point;
    offset: Point;
}

/** Content waiting in a frame until applied or canceled. */
interface Placing extends Grab {
    box: TransformFrame;
}

/** Backend request. */
interface Move extends Grab {
    matrix: Affine;
    moved: SelectionData | null;
    /** `null` when moved entirely off the canvas. */
    placed: PixelRect | null;
}

/** Dragging inside the selection moves it, outside lassos a new one; the backend blends on drop. */
export class ContentAwareMoveTool extends BaseTool {
    readonly type: ToolType = 'content-aware-move';

    private readonly lasso = new LassoTool('lasso');
    private outlining = false;
    private drag: Drag | null = null;
    private placing: Placing | null = null;

    private get zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    getCursor(): string {
        if (this.drag) return 'grabbing';
        if (this.placing) return this.placing.box.cursor;
        return this.lasso.getCursor();
    }

    measure(): ToolMeasure | null {
        return this.placing?.box.measure() ?? null;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.drag || this.store.state.isProcessing) return;
        if (this.placing) {
            this.placing.box.press(point, this.zoom, 'free');
            return;
        }
        const selection = this.store.state.selection;
        const lassoOpen = this.store.state.isSelecting;
        if (lassoOpen || !selection || !this.inside(selection, point, ctx)) {
            this.outlining = true;
            this.lasso.onMouseDown(point, ctx, event);
            return;
        }
        const layer = this.store.getActiveLayer();
        const target = ctx.activeLayerCtx;
        if (!layer?.canvas || !target || this.isLayerLocked) return;
        const piece = extractSelection(
            atOrigin(layer.canvas),
            selection,
            ctx.canvasWidth,
            ctx.canvasHeight
        );
        if (!piece) return;
        this.drag = {
            selection,
            piece,
            layer,
            target,
            origin: { x: point.x, y: point.y },
            offset: { x: 0, y: 0 }
        };
        this.store.startDrawing();
        this.drawPreview(ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.outlining) {
            this.lasso.onMouseMove(point, ctx, event);
            return;
        }
        if (this.placing) {
            if (this.placing.box.drag(point, event, null)) {
                this.drawPreview(ctx);
                ctx.repaintChrome();
            }
            return;
        }
        const drag = this.drag;
        if (!drag) return;
        drag.offset = { x: point.x - drag.origin.x, y: point.y - drag.origin.y };
        this.drawPreview(ctx);
        ctx.repaintChrome();
    }

    onMouseUp(point: BrushPoint, ctx: ToolContext): void {
        if (this.outlining) {
            this.outlining = false;
            this.lasso.onMouseUp(point, ctx);
            return;
        }
        if (this.placing) {
            this.placing.box.release();
            ctx.repaintChrome();
            return;
        }
        const drag = this.drag;
        if (!drag) return;
        this.endDrag(ctx);
        const dx = Math.round(drag.offset.x);
        const dy = Math.round(drag.offset.y);
        if (dx === 0 && dy === 0) return;
        if (this.options.contentMoveTransform) {
            this.place(drag, dx, dy, ctx);
            return;
        }
        const moved = translateSelection(drag.selection, dx, dy);
        void this.apply(
            {
                ...drag,
                matrix: translation(dx, dy),
                moved,
                placed: selectionBounds(moved, ctx.canvasWidth, ctx.canvasHeight)
            },
            ctx
        );
    }

    onHover(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.placing) {
            this.placing.box.hover(point, this.zoom);
            return;
        }
        this.lasso.onHover(point, ctx, event);
    }

    onDblClick(point: BrushPoint, ctx: ToolContext): void {
        if (this.placing) return;
        this.lasso.onDblClick(point, ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (this.drag && event.key === 'Escape') {
            this.endDrag(ctx);
            return true;
        }
        const placing = this.placing;
        if (placing) {
            const step = arrowNudge(event);
            if (event.key === 'Enter') {
                this.commitPlacing(ctx);
            } else if (event.key === 'Escape') {
                this.endPlacing(ctx);
            } else if (step && placing.box.nudge(step)) {
                this.drawPreview(ctx);
                ctx.repaintChrome();
            } else {
                return false;
            }
            event.preventDefault();
            return true;
        }
        return this.lasso.onKeyDown(event, ctx);
    }

    onKeyUp(event: KeyboardEvent, ctx: ToolContext): boolean {
        return this.lasso.onKeyUp(event, ctx);
    }

    onFocusLost(ctx: ToolContext): void {
        this.lasso.onFocusLost(ctx);
    }

    holdsAlt(): boolean {
        if (this.placing) return this.placing.box.dragging;
        return this.lasso.holdsAlt();
    }

    autoScrollsOnHover(): boolean {
        return this.lasso.autoScrollsOnHover();
    }

    /** The layer is untouched, so canceling is enough; the frame would go stale. */
    beforeHistoryTravel(ctx: ToolContext): void {
        if (this.drag) this.endDrag(ctx);
        if (this.placing) this.endPlacing(ctx);
    }

    /** Cancels rather than applies: the history step records the active layer, now another one. */
    onActiveLayerChange(ctx: ToolContext): void {
        if (this.placing && this.placing.layer.id !== this.store.state.activeLayerId) {
            this.endPlacing(ctx);
        }
    }

    onDeactivate(ctx: ToolContext): void {
        if (this.placing) this.commitPlacing(ctx);
        this.outlining = false;
        this.drag = null;
        this.store.endDrawing();
        this.lasso.onDeactivate(ctx);
        super.onDeactivate(ctx);
    }

    drawChrome(ctx: ToolContext): void {
        if (this.placing) {
            this.placing.box.draw(ctx.chromeCtx, this.zoom);
            return;
        }
        const drag = this.drag;
        if (!drag) {
            this.lasso.drawChrome(ctx);
            return;
        }
        const chrome = ctx.chromeCtx;
        const pixel = 1 / this.zoom;
        const outline = selectionOutline(drag.selection, ctx.canvasWidth, ctx.canvasHeight);
        chrome.save();
        chrome.translate(Math.round(drag.offset.x), Math.round(drag.offset.y));
        chrome.lineWidth = pixel;
        chrome.strokeStyle = '#ffffff';
        chrome.stroke(outline);
        chrome.setLineDash([4 * pixel, 3 * pixel]);
        chrome.strokeStyle = '#000000';
        chrome.stroke(outline);
        chrome.restore();
    }

    private inside(selection: SelectionData, point: Point, ctx: ToolContext): boolean {
        const x = Math.floor(point.x);
        const y = Math.floor(point.y);
        if (x < 0 || y < 0 || x >= ctx.canvasWidth || y >= ctx.canvasHeight) return false;
        const mask = rasterizeSelection(selection, ctx.canvasWidth, ctx.canvasHeight);
        return mask.data[y * mask.width + x] >= INSIDE_THRESHOLD;
    }

    private drawPreview(ctx: ToolContext): void {
        this.clearOverlay(ctx);
        if (this.placing) {
            this.placing.box.paint(ctx.overlayCtx, this.placing.piece.canvas);
            return;
        }
        const drag = this.drag;
        if (!drag) return;
        const { canvas, bounds } = drag.piece;
        ctx.overlayCtx.drawImage(
            canvas,
            bounds.x + Math.round(drag.offset.x),
            bounds.y + Math.round(drag.offset.y)
        );
    }

    private endDrag(ctx: ToolContext): void {
        this.drag = null;
        this.clearOverlay(ctx);
        this.store.endDrawing();
        ctx.repaintChrome();
    }

    /** The frame starts at the cutout's original position, so its transform includes the move. */
    private place(drag: Drag, dx: number, dy: number, ctx: ToolContext): void {
        const { selection, piece, layer, target } = drag;
        const box = new TransformFrame(frameAround(piece.bounds), { flips: true, rotates: true });
        box.nudge({ x: dx, y: dy });
        this.placing = { selection, piece, layer, target, box };
        this.drawPreview(ctx);
        ctx.repaintChrome();
    }

    private endPlacing(ctx: ToolContext): void {
        this.placing = null;
        this.clearOverlay(ctx);
        ctx.repaintChrome();
    }

    /** Whole-pixel translations go as an integer shift, which the backend copies bit for bit. */
    private commitPlacing(ctx: ToolContext): void {
        const placing = this.placing;
        if (!placing) return;
        this.endPlacing(ctx);
        const { box, piece, selection } = placing;
        if (box.untouched()) return;
        const { canvasWidth: width, canvasHeight: height } = ctx;

        const shift = box.wholePixelShift(piece.canvas);
        if (shift) {
            const moved = translateSelection(
                selection,
                shift.x - piece.bounds.x,
                shift.y - piece.bounds.y
            );
            void this.apply(
                {
                    ...placing,
                    matrix: translation(shift.x - piece.bounds.x, shift.y - piece.bounds.y),
                    moved,
                    placed: selectionBounds(moved, width, height)
                },
                ctx
            );
            return;
        }

        const matrix = box.delta();
        if (!matrix) return;
        const quad = box.quad();
        const xs = quad.map((corner) => corner.x);
        const ys = quad.map((corner) => corner.y);
        const left = Math.floor(Math.min(...xs));
        const top = Math.floor(Math.min(...ys));
        const placed = intersectRect(
            {
                x: left,
                y: top,
                width: Math.ceil(Math.max(...xs)) - left,
                height: Math.ceil(Math.max(...ys)) - top
            },
            { x: 0, y: 0, width, height }
        );
        const moved = carrySelection(selection, piece.bounds, width, height, (surface, mask) =>
            box.paint(surface, mask)
        );
        void this.apply({ ...placing, matrix, moved, placed }, ctx);
    }

    /** The layer changes only after the reply, so cancel or failure leaves it untouched. */
    private async apply(move: Move, ctx: ToolContext): Promise<void> {
        const { layer, target, selection } = move;
        const { canvasWidth: width, canvasHeight: height } = ctx;
        if (!layer.canvas) return;
        const release = this.store.beginProcessing();
        if (!release) return;
        const requestId = nextBatchId();
        this.store.setProcessingJob({ requestId, progress: 0 });

        let unlisten: UnlistenFn | null = null;
        try {
            unlisten = await watchContentFillProgress(requestId, (share) =>
                this.store.setProcessingJob({ requestId, progress: share })
            );
            const { contentMoveMode, contentMoveStructure, contentMoveColor } = this.options;
            const result = await contentAwareMove(
                await encodePng(layer.canvas),
                await selectionFillMask(selection, width, height),
                {
                    requestId,
                    matrix: move.matrix,
                    mode: contentMoveMode,
                    structure: contentMoveStructure,
                    color: contentMoveColor
                }
            );
            const before = selectionBounds(selection, width, height);
            const rect = move.placed ? unionRect(before, move.placed) : before;
            await withPngBitmap(result, (bitmap) => {
                ensureNotCancelled(requestId);
                ctx.markDirty(rect);
                target.clearRect(rect.x, rect.y, rect.width, rect.height);
                target.drawImage(
                    bitmap,
                    rect.x,
                    rect.y,
                    rect.width,
                    rect.height,
                    rect.x,
                    rect.y,
                    rect.width,
                    rect.height
                );
            });
            ctx.compositeToMain?.();
            this.store.setSelection(move.moved);
            ctx.canvasApi?.saveHistoryState('contentAwareMove');
        } catch (error) {
            if (isCancelled(error)) return;
            toast.error(`${get(t)('designer.contentMove.failed')}: ${errorText(error)}`);
        } finally {
            unlisten?.();
            release();
        }
    }
}
