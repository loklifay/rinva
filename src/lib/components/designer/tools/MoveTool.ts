import type {
    BrushPoint,
    Layer,
    PixelRect,
    Point,
    SelectionData,
    ToolType
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { arrowNudge } from './nudge';
import { isVectorLayer, transformedVector, translation } from '../vectorLayers';
import { LinkedFollowers } from './linkedLayers';
import { activeSmartFilters, smartFiltersSuspended, suspendSmartFilters } from '../smartObjects';
import { unionRect } from '../pixelRect';
import { canvasAlphaBounds, layerBounds } from '../layerBounds';
import {
    drawSmartGuides,
    smartGuidesEnabled,
    snapMove,
    snapReach,
    snapScene,
    type SmartGuides,
    type SnapScene
} from '../smartGuides';
import {
    liftSelection,
    selectionBounds,
    translateSelection,
    type LiftedSelection
} from '../selection';

type LayerContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Move tool. With a selection it lifts the selected pixels and carries them with the frame;
 * without one it moves the whole layer. A history step is written only for a real shift.
 */
export class MoveTool extends BaseTool {
    readonly type: ToolType = 'move';

    private origin: Point | null = null;
    /** The cutout returns to the layer it came from, not the one active at release. */
    private lifted: {
        piece: LiftedSelection;
        layerCtx: LayerContext;
        selection: SelectionData | null;
    } | null = null;
    private offset: Point = { x: 0, y: 0 };

    /** The selection is ignored for vector layers, since lifting would rasterize them. */
    private vectorStart: Layer | null = null;

    /** Only without a selection. */
    private linked: LinkedFollowers | null = null;

    private snap: { start: PixelRect; scene: SnapScene; whole: boolean } | null = null;
    private guides: SmartGuides | null = null;

    getCursor(): string {
        return this.lifted || this.vectorStart ? 'grabbing' : 'move';
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        const step = arrowNudge(event);
        if (!step) return false;
        event.preventDefault();
        if (!this.lifted && !this.vectorStart) this.nudge(step, ctx);
        return true;
    }

    /** The merge key folds a run of arrow presses into one history step. */
    private nudge(step: Point, ctx: ToolContext): void {
        const layer = this.store.getActiveLayer();
        if (layer && isVectorLayer(layer) && !this.isPositionLocked) {
            const shift = translation(step.x, step.y);
            const linked = LinkedFollowers.begin(layer.id, ctx.canvasWidth, ctx.canvasHeight);
            this.store.setLayerVector(
                layer.id,
                linked?.transformed(layer, shift) ?? transformedVector(layer, shift)
            );
            linked?.follow(shift);
            ctx.compositeToMain?.();
            ctx.canvasApi?.saveHistoryState('move', { layerIds: [], merge: `move:${layer.id}` });
            return;
        }
        if (!this.lift(ctx)) return;
        this.offset = step;
        this.beginLinked(ctx);
        this.followLinked();
        const moved = this.place(ctx);
        this.endLinked(moved);
        if (moved && layer) ctx.canvasApi?.saveHistoryState('move', { merge: `move:${layer.id}` });
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const layer = this.store.getActiveLayer();
        if (layer && isVectorLayer(layer) && !this.isPositionLocked) {
            this.vectorStart = layer;
            if (activeSmartFilters(layer).length > 0) suspendSmartFilters(layer.id);
            this.origin = { x: point.x, y: point.y };
            this.beginSnap(layerBounds(layer), false, ctx);
            this.beginLinked(ctx);
            return;
        }
        const selection = this.store.state.selection;
        const layerBox = layer && !selection ? layerBounds(layer) : null;
        if (!this.lift(ctx)) return;
        const piece = this.lifted?.piece;
        const moving =
            selection && piece
                ? canvasAlphaBounds(piece.canvas, piece.bounds.x, piece.bounds.y)
                : layerBox;

        this.origin = { x: point.x, y: point.y };
        this.beginSnap(moving, true, ctx);
        this.beginLinked(ctx);
        this.store.startDrawing();
        this.drawPreview(ctx);
        ctx.compositeToMain?.();
    }

    /** Linked layers join the moved bounds; must precede [`MoveTool.beginLinked`]. */
    private beginSnap(own: PixelRect | null, whole: boolean, ctx: ToolContext): void {
        this.snap = null;
        this.guides = null;
        const layerId = this.store.state.activeLayerId;
        if (!layerId || !own || !smartGuidesEnabled(undefined)) return;
        const moving = new Set([layerId]);
        let start = own;
        if (!this.lifted?.selection) {
            for (const layer of this.store.linkedLayers(layerId)) {
                if (layer.locked || layer.lockPosition) continue;
                moving.add(layer.id);
                const bounds = layerBounds(layer);
                if (bounds) start = unionRect(start, bounds);
            }
        }
        this.snap = { start, scene: snapScene(moving, ctx.canvasWidth, ctx.canvasHeight), whole };
    }

    /** Ctrl disables snapping for the gesture. */
    private dragOffset(point: Point, event: MouseEvent | undefined): Point {
        const origin = this.origin ?? point;
        const raw = { x: point.x - origin.x, y: point.y - origin.y };
        const snap = this.snap;
        if (!snap || !smartGuidesEnabled(event)) {
            this.guides = null;
            return raw;
        }
        const snapped = snapMove(snap.start, raw, snap.scene, snapReach(this.store.state.zoom), {
            whole: snap.whole
        });
        this.guides = snapped;
        return snapped.offset;
    }

    drawChrome(ctx: ToolContext): void {
        if (this.guides) drawSmartGuides(ctx.chromeCtx, this.guides, this.store.state.zoom);
    }

    private beginLinked(ctx: ToolContext): void {
        const layerId = this.store.state.activeLayerId;
        if (!layerId || this.lifted?.selection) return;
        try {
            this.linked = LinkedFollowers.begin(layerId, ctx.canvasWidth, ctx.canvasHeight);
        } catch (error) {
            this.cancel(ctx);
            throw error;
        }
    }

    /** The one shift of the moved layer and its link, fractional only if all of them are vector. */
    private shift(): Point {
        const { x, y } = this.offset;
        const fractional = this.vectorStart !== null && !this.linked?.hasRaster;
        return fractional ? { x, y } : { x: Math.round(x), y: Math.round(y) };
    }

    /** `true` if linked layers moved and need recompositing. */
    private followLinked(): boolean {
        if (!this.linked) return false;
        const { x, y } = this.shift();
        this.linked.follow(translation(x, y));
        return true;
    }

    private endLinked(moved: boolean): void {
        if (!moved) this.linked?.cancel();
        this.linked = null;
    }

    /** `false` if there is nothing to move. */
    private lift(ctx: ToolContext): boolean {
        const layer = this.store.getActiveLayer();
        const layerCtx = ctx.activeLayerCtx;
        if (!layer?.canvas || !layerCtx || this.isPositionLocked) return false;

        const sel = this.store.state.selection;
        const width = ctx.canvasWidth;
        const height = ctx.canvasHeight;

        // Only the source is marked here; `place` marks the destination.
        ctx.markDirty(selectionBounds(sel, width, height));
        const piece = liftSelection(layerCtx, layer.canvas, sel, width, height);
        if (!piece) {
            ctx.canvasApi?.discardStep();
            return false;
        }

        this.lifted = { piece, layerCtx, selection: sel };
        this.offset = { x: 0, y: 0 };
        return true;
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event?: MouseEvent): void {
        if (this.vectorStart && this.origin) {
            this.offset = this.dragOffset(point, event);
            const { x, y } = this.shift();
            const matrix = translation(x, y);
            this.store.setLayerVector(
                this.vectorStart.id,
                this.linked?.transformed(this.vectorStart, matrix) ??
                    transformedVector(this.vectorStart, matrix)
            );
            this.followLinked();
            ctx.compositeToMain?.();
            ctx.repaintChrome();
            return;
        }
        if (!this.lifted || !this.origin) return;
        this.offset = this.dragOffset(point, event);
        this.drawPreview(ctx);
        if (this.followLinked()) ctx.compositeToMain?.();
        ctx.repaintChrome();
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        this.drop(ctx);
        ctx.repaintChrome();
    }

    onDeactivate(ctx: ToolContext): void {
        // Drop first, or the layer is left with a hole.
        this.drop(ctx);
        super.onDeactivate(ctx);
    }

    holdsLayerPixels(): boolean {
        return this.lifted !== null;
    }

    /** History travel would restore another step, so a move in progress is canceled. */
    beforeHistoryTravel(ctx: ToolContext): void {
        this.cancel(ctx);
    }

    private cancel(ctx: ToolContext): void {
        if (this.vectorStart) this.store.setLayerVector(this.vectorStart.id, this.vectorStart);
        this.vectorStart = null;
        this.endLinked(false);
        const lifted = this.lifted;
        if (lifted) {
            lifted.piece.restore(lifted.layerCtx);
            ctx.canvasApi?.discardStep();
            this.clearOverlay(ctx);
            this.store.endDrawing();
        }
        this.reset();
        suspendSmartFilters(null);
        ctx.compositeToMain?.();
        ctx.repaintChrome();
    }

    /** Smart filters are suspended only during the drag. */
    private resumeSmartFilters(layerId: string, ctx: ToolContext): void {
        if (!smartFiltersSuspended(layerId)) return;
        suspendSmartFilters(null);
        ctx.compositeToMain?.();
    }

    private drawPreview(ctx: ToolContext): void {
        const lifted = this.lifted;
        if (!lifted) return;
        const { canvas, bounds } = lifted.piece;
        const { x, y } = this.shift();
        const overlay = ctx.overlayCtx;
        overlay.save();
        overlay.globalCompositeOperation = 'source-over';
        overlay.globalAlpha = 1;
        overlay.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        overlay.drawImage(canvas, bounds.x + x, bounds.y + y);
        overlay.restore();
    }

    private drop(ctx: ToolContext): void {
        if (this.vectorStart) {
            const layerId = this.vectorStart.id;
            const { x, y } = this.shift();
            const moved = x !== 0 || y !== 0;
            this.endLinked(moved);
            if (moved) ctx.canvasApi?.saveHistoryState('move', { layerIds: [] });
            this.vectorStart = null;
            this.reset();
            this.resumeSmartFilters(layerId, ctx);
            return;
        }

        const moved = this.place(ctx);
        this.endLinked(moved);
        if (moved) ctx.canvasApi?.saveHistoryState('move');
    }

    /** With no shift the layer is restored unchanged; returns whether a step is needed. */
    private place(ctx: ToolContext): boolean {
        const lifted = this.lifted;
        if (!lifted) {
            this.reset();
            return false;
        }

        const { piece, layerCtx } = lifted;
        const { x: dx, y: dy } = this.shift();
        this.clearOverlay(ctx);
        this.store.endDrawing();
        this.reset();

        if (dx === 0 && dy === 0) {
            piece.restore(layerCtx);
            ctx.canvasApi?.discardStep();
            ctx.compositeToMain?.();
            return false;
        }

        const { bounds } = piece;
        ctx.markDirty({ ...bounds, x: bounds.x + dx, y: bounds.y + dy });
        layerCtx.drawImage(piece.canvas, bounds.x + dx, bounds.y + dy);
        ctx.compositeToMain?.();

        if (lifted.selection) {
            this.store.setSelection(translateSelection(lifted.selection, dx, dy));
        }
        return true;
    }

    private reset(): void {
        this.lifted = null;
        this.origin = null;
        this.offset = { x: 0, y: 0 };
        this.snap = null;
        this.guides = null;
    }
}
