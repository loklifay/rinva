import type {
    Affine,
    BrushPoint,
    HistoryActionOptions,
    Layer,
    Point,
    SelectionData,
    ToolMeasure,
    ToolType,
    TransformMode
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { arrowNudge } from './nudge';
import { ensureRasterLayer } from '../layerOps.svelte';
import { canvasAlphaBounds } from '../layerBounds';
import {
    drawSmartGuides,
    smartGuidesEnabled,
    snapMove,
    snapPoint,
    snapReach,
    snapScene,
    type SmartGuides,
    type SnapScene
} from '../smartGuides';
import {
    IDENTITY,
    applyAffine,
    isVectorLayer,
    multiplyAffine,
    transformedVector,
    translation,
    vectorQuad
} from '../vectorLayers';
import {
    liftSelection,
    selectionBounds,
    transformSelectionRaster,
    translateSelection,
    type LiftedSelection
} from '../selection';
import { LinkedFollowers } from './linkedLayers';
import { activeSmartFilters, smartFiltersSuspended, suspendSmartFilters } from '../smartObjects';
import type { HandleId } from '../handles';
import { MeshSession, meshKindOf, type MeshKind } from './meshTransform';
import { ContentAwareSession, scaledSize } from './contentAwareScale';
import {
    TransformFrame,
    carrySelection,
    flatOffsets,
    frameAround,
    frameCorners,
    frameFromPlacement,
    placement,
    type CornerOffset,
    type Frame,
    type FrameSnapping
} from './transformFrame';
import { get } from 'svelte/store';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { t } from '#lib/i18n/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { errorText, isCancelled } from '#lib/errors.js';
import { logError } from '#lib/services/diagnostics.js';
import { ensureNotCancelled, nextBatchId } from '#lib/services/batch-cancel.js';
import { watchContentFillProgress } from '#lib/services/tauri/index.js';

const MESH_HISTORY: Record<MeshKind, string> = { warp: 'warp', puppet: 'puppetWarp' };

/** Session driver: the frame (`null`), a mesh or seams. Changing kind applies pending work. */
function sessionKind(mode: TransformMode): MeshKind | 'contentAware' | null {
    return mode === 'contentAware' ? mode : meshKindOf(mode);
}

/** Last applied transform, for Transform Again. */
interface AppliedTransform {
    /** Document transform from the initial frame to the final one. */
    matrix: Affine;
    offsets: CornerOffset[];
    warped: boolean;
}

/** Free transform of the selection, or of the whole layer without one. */
export class TransformTool extends BaseTool {
    readonly type: ToolType = 'transform';

    /** The result returns to this layer even if another one became active. */
    private lifted: {
        piece: LiftedSelection;
        layerId: string;
        layerCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    } | null = null;
    private box: TransformFrame | null = null;
    private startSelection: SelectionData | null = null;
    /** Vector layers are not lifted; the frame edits their parameter transform. */
    private vector: { layer: Layer; rollback: () => void } | null = null;
    /** Follow the same transform while the frame is affine. */
    private linked: LinkedFollowers | null = null;
    private lastApplied: AppliedTransform | null = null;

    /** Created on the first gesture: raster bounds scan pixels, and frames are often untouched. */
    private snap: { content: Point[]; scene: SnapScene } | null = null;
    private guides: SmartGuides | null = null;

    private mesh: MeshSession | null = null;

    /** `committing` blocks reapplying while the backend computes the result. */
    private scaling: ContentAwareSession | null = null;
    private committing: Promise<void> | null = null;

    private get warpMode(): TransformMode {
        return this.options.transformMode;
    }

    private get zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    measure(): ToolMeasure | null {
        return this.box?.measure() ?? null;
    }

    getCursor(): string {
        if (this.mesh) return this.mesh.cursor;
        return this.box?.cursor ?? 'default';
    }

    onActivate(ctx: ToolContext): void {
        const layer = this.store.getActiveLayer();
        if (layer && isVectorLayer(layer) && !this.isPositionLocked && this.warpMode !== 'free') {
            void this.rasterizeThenActivate(layer, ctx);
            return;
        }
        this.begin(ctx);
    }

    get canTransformAgain(): boolean {
        return this.lastApplied !== null;
    }

    /** Applies the last transform at once; a repeated translation moves another step. */
    async transformAgain(ctx: ToolContext): Promise<void> {
        const last = this.lastApplied;
        if (!last) return;
        if (this.box) await this.applyTransform(ctx);
        if (this.box || this.isPositionLocked) return;

        let target = ctx;
        const layer = this.store.getActiveLayer();
        if (layer && isVectorLayer(layer) && last.warped) {
            const history = (action: string, options?: HistoryActionOptions) =>
                ctx.canvasApi?.saveHistoryState(action, options);
            if (!(await ensureRasterLayer(layer, history))) return;
            const fresh = ctx.canvasApi?.getToolContext?.() as ToolContext | undefined;
            if (!fresh) return;
            target = fresh;
        }

        const box = this.begin(target, null);
        if (!box) return;
        box.frame = frameFromPlacement(multiplyAffine(last.matrix, placement(box.initial)));
        box.offsets = last.offsets.map((offset) => ({ ...offset }));
        this.updateVector(target);
        void this.applyTransform(target);
    }

    private begin(ctx: ToolContext, kind = sessionKind(this.warpMode)): TransformFrame | null {
        const layer = this.store.getActiveLayer();
        if (layer && isVectorLayer(layer) && !this.isPositionLocked) {
            return this.activateVector(layer, ctx);
        }

        const layerCtx = ctx.activeLayerCtx;
        if (!layer?.canvas || !layerCtx || this.isPositionLocked || this.committing) return null;
        const meshKind = kind === 'contentAware' ? null : kind;

        const sel = this.store.state.selection;
        const bounds = selectionBounds(sel, ctx.canvasWidth, ctx.canvasHeight);
        if (bounds.width < 1 || bounds.height < 1) return null;

        // The content can move anywhere, so the step bounds are unknown in advance.
        ctx.markDirty({ x: 0, y: 0, width: ctx.canvasWidth, height: ctx.canvasHeight });

        const piece = liftSelection(layerCtx, layer.canvas, sel, ctx.canvasWidth, ctx.canvasHeight);
        if (!piece) {
            ctx.canvasApi?.discardStep();
            return null;
        }

        if (meshKind) {
            this.mesh = this.beginMesh(meshKind, piece, sel !== null, ctx);
            if (!this.mesh) {
                this.putBack(piece, layerCtx, ctx);
                return null;
            }
        }
        if (kind === 'contentAware') {
            this.scaling = this.beginScaling(piece, sel !== null);
            if (!this.scaling) {
                this.putBack(piece, layerCtx, ctx);
                return null;
            }
        }

        this.lifted = { piece, layerId: layer.id, layerCtx };
        this.startSelection = sel;
        if (!sel && !kind) {
            try {
                this.linked = LinkedFollowers.begin(layer.id, ctx.canvasWidth, ctx.canvasHeight);
            } catch (error) {
                this.cancelTransform(ctx);
                throw error;
            }
        }
        const box = this.scaling?.origin ?? piece.bounds;
        this.box = new TransformFrame(frameAround(box), {
            flips: !this.scaling,
            rotates: !this.scaling
        });
        ctx.compositeToMain?.();
        ctx.repaintChrome();
        return this.box;
    }

    /** Returns the layer to its state before the lift and drops the step the lift opened. */
    private putBack(
        piece: LiftedSelection,
        layerCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
        ctx: ToolContext
    ): void {
        piece.restore(layerCtx);
        ctx.canvasApi?.discardStep();
    }

    /** Without a selection the mesh covers the opaque area, so nodes do not miss the picture. */
    private beginMesh(
        kind: MeshKind,
        piece: LiftedSelection,
        selected: boolean,
        ctx: ToolContext
    ): MeshSession | null {
        const domain = selected
            ? piece.bounds
            : canvasAlphaBounds(piece.canvas, piece.bounds.x, piece.bounds.y);
        if (!domain || domain.width < 1 || domain.height < 1) return null;
        return MeshSession.create(kind, piece.canvas, piece.bounds, domain, this.options, {
            width: ctx.canvasWidth,
            height: ctx.canvasHeight
        });
    }

    private beginScaling(piece: LiftedSelection, selected: boolean): ContentAwareSession | null {
        const domain = selected
            ? piece.bounds
            : canvasAlphaBounds(piece.canvas, piece.bounds.x, piece.bounds.y);
        if (!domain || domain.width < 1 || domain.height < 1) return null;
        return ContentAwareSession.create(
            piece.canvas,
            piece.bounds,
            domain,
            this.options,
            (id) => this.store.state.savedSelections.find((saved) => saved.id === id)?.mask ?? null
        );
    }

    /** Rotated with the layer so text stretches along its lines; no flips (frame is rebuilt). */
    private activateVector(layer: Layer, ctx: ToolContext): TransformFrame | null {
        const quad = vectorQuad(layer);
        if (!quad) return null;
        const [topLeft, topRight, , bottomLeft] = quad;
        const width = Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y);
        const height = Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y);
        if (width < 1 || height < 1) return null;

        this.vector = { layer, rollback: this.store.beginPreview() };
        if (activeSmartFilters(layer).length > 0) suspendSmartFilters(layer.id);
        this.linked = LinkedFollowers.begin(layer.id, ctx.canvasWidth, ctx.canvasHeight);
        const frame: Frame = {
            cx: quad.reduce((sum, corner) => sum + corner.x, 0) / 4,
            cy: quad.reduce((sum, corner) => sum + corner.y, 0) / 4,
            width,
            height,
            rotation: Math.atan2(topRight.y - topLeft.y, topRight.x - topLeft.x)
        };
        this.box = new TransformFrame(frame, { flips: false, rotates: true });
        ctx.repaintChrome();
        return this.box;
    }

    /** Vector parameters express only affine transforms, so non-affine modes rasterize first. */
    private async rasterizeThenActivate(layer: Layer, ctx: ToolContext): Promise<void> {
        const history = (action: string, options?: HistoryActionOptions) =>
            ctx.canvasApi?.saveHistoryState(action, options);
        if (!(await ensureRasterLayer(layer, history))) return;
        if (this.store.state.currentTool !== this.type) return;
        const fresh = ctx.canvasApi?.getToolContext?.() as ToolContext | undefined;
        ctx.compositeToMain?.();
        if (fresh) this.onActivate(fresh);
    }

    private updateVector(ctx: ToolContext): void {
        const vector = this.vector;
        const box = this.box;
        const delta = box?.delta() ?? null;
        if (this.linked && box && delta) {
            this.linked.follow(box.warped ? IDENTITY : delta);
            if (!vector) ctx.compositeToMain?.();
        }
        if (!vector || !delta) return;
        this.store.setLayerVector(
            vector.layer.id,
            this.linked?.transformed(vector.layer, delta) ?? transformedVector(vector.layer, delta)
        );
        ctx.compositeToMain?.();
    }

    onDeactivate(ctx: ToolContext): void {
        // Dropping a pending transform would lose the lifted pixels.
        if (this.box) void this.applyTransform(ctx);
        this.reset(ctx);
        super.onDeactivate(ctx);
    }

    async settle(ctx: ToolContext): Promise<void> {
        if (this.box) await this.applyTransform(ctx);
    }

    holdsLayerPixels(): boolean {
        return this.lifted !== null || this.committing !== null;
    }

    /** Cancels like Escape: history ignores lifted pixels, so applying them would duplicate. */
    beforeHistoryTravel(ctx: ToolContext): void {
        if (this.box) this.cancelTransform(ctx);
    }

    onActiveLayerChange(ctx: ToolContext): void {
        const layerId = this.lifted?.layerId ?? this.vector?.layer.id;
        if (this.box && layerId !== this.store.state.activeLayerId) {
            void this.applyTransform(ctx);
        }
    }

    /** Frame, mesh and seams do not convert, so switching applies pending work. */
    onOptionsChange(ctx: ToolContext): void {
        if (!this.box) return;
        const current = this.scaling ? 'contentAware' : (this.mesh?.kind ?? null);
        if (sessionKind(this.warpMode) !== current) {
            const pending = this.applyTransform(ctx);
            if (!pending) {
                this.onActivate(ctx);
                return;
            }
            void pending.then(() => {
                if (this.store.state.currentTool !== this.type || this.box) return;
                const fresh = ctx.canvasApi?.getToolContext?.() as ToolContext | undefined;
                this.onActivate(fresh ?? ctx);
            });
            return;
        }
        if (this.scaling) {
            if (this.scaling.syncOptions(this.options)) this.refreshPreview(ctx);
            return;
        }
        if (!this.mesh) return;
        this.mesh.syncOptions(this.options);
        ctx.repaintChrome();
    }

    private refreshPreview(ctx: ToolContext): void {
        const frame = this.box?.frame;
        if (!frame || !this.scaling) return;
        this.scaling.requestPreview(frame.width, frame.height, () => ctx.repaintChrome());
    }

    onHover(point: BrushPoint): void {
        if (this.mesh) {
            this.mesh.hover(point, this.zoom);
            return;
        }
        this.box?.hover(point, this.zoom);
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (!this.box) return;
        if (this.mesh) {
            this.mesh.press(point, event.altKey, this.zoom);
            ctx.repaintChrome();
            return;
        }
        this.ensureSnap(ctx);
        this.box.press(point, this.zoom, this.vector ? 'free' : this.warpMode);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (this.mesh) {
            if (this.mesh.dragTo(point)) ctx.repaintChrome();
            return;
        }
        const box = this.box;
        if (!box?.dragging) return;
        this.guides = null;
        box.drag(point, event, this.snapping(event));
        this.updateVector(ctx);
        ctx.repaintChrome();
    }

    private snapping(event: MouseEvent): FrameSnapping {
        return {
            move: (frame) => this.snapFrame(frame, event),
            handle: (point, handle) => this.snapHandle(point, handle, event)
        };
    }

    /** Linked layers move with the frame, so they are not snap targets. */
    private ensureSnap(ctx: ToolContext): void {
        const box = this.box;
        const layerId = this.lifted?.layerId ?? this.vector?.layer.id;
        if (this.snap || !box || !layerId || !smartGuidesEnabled(undefined)) return;

        let content: Point[];
        const piece = this.lifted?.piece;
        if (piece) {
            const bounds = canvasAlphaBounds(piece.canvas, piece.bounds.x, piece.bounds.y);
            if (!bounds) return;
            content = [
                { x: bounds.x, y: bounds.y },
                { x: bounds.x + bounds.width, y: bounds.y },
                { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
                { x: bounds.x, y: bounds.y + bounds.height }
            ];
        } else {
            content = frameCorners(box.initial);
        }

        const moving = new Set([layerId]);
        if (this.linked) {
            for (const layer of this.store.linkedLayers(layerId)) {
                if (!layer.locked && !layer.lockPosition) moving.add(layer.id);
            }
        }
        this.snap = { content, scene: snapScene(moving, ctx.canvasWidth, ctx.canvasHeight) };
    }

    private snapFrame(frame: Frame, event: MouseEvent | undefined): void {
        const snap = this.snap;
        const delta = this.box?.delta();
        if (!snap || !delta || !smartGuidesEnabled(event)) return;
        const corners = snap.content.map((corner) => applyAffine(delta, corner));
        const xs = corners.map((corner) => corner.x);
        const ys = corners.map((corner) => corner.y);
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        const box = {
            x: left,
            y: top,
            width: Math.max(...xs) - left,
            height: Math.max(...ys) - top
        };
        const snapped = snapMove(box, { x: 0, y: 0 }, snap.scene, snapReach(this.store.state.zoom));
        frame.cx += snapped.offset.x;
        frame.cy += snapped.offset.y;
        this.guides = snapped;
    }

    /** Only an unrotated, undistorted frame snaps; a rotated side does not run along an axis. */
    private snapHandle(point: Point, handle: HandleId, event: MouseEvent | undefined): Point {
        const box = this.box;
        if (
            !this.snap ||
            !box ||
            box.warped ||
            Math.abs(box.frame.rotation) > 1e-9 ||
            !smartGuidesEnabled(event)
        ) {
            return point;
        }
        const axes = {
            x: handle[1] === 'l' || handle[1] === 'r',
            y: handle[0] === 't' || handle[0] === 'b'
        };
        const snapped = snapPoint(point, this.snap.scene, snapReach(this.store.state.zoom), axes);
        this.guides = snapped;
        return snapped.point;
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        this.mesh?.release();
        if (this.box?.scaling) this.refreshPreview(ctx);
        this.guides = null;
        this.box?.release();
        ctx.repaintChrome();
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        const box = this.box;
        if (!box) return false;
        if (event.key === 'Enter') {
            event.preventDefault();
            void this.applyTransform(ctx);
            return true;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.cancelTransform(ctx);
            return true;
        }
        const step = arrowNudge(event);
        const mesh = this.mesh;
        if (mesh) {
            const handled =
                (step !== null && mesh.nudge(step)) ||
                ((event.key === 'Delete' || event.key === 'Backspace') && mesh.removeSelected());
            if (!handled) return false;
            event.preventDefault();
            ctx.repaintChrome();
            return true;
        }
        if (step && box.nudge(step)) {
            event.preventDefault();
            this.updateVector(ctx);
            ctx.repaintChrome();
            return true;
        }
        return false;
    }

    /** Content is clipped to the canvas, as only that lands in the layer; handles show past it. */
    drawChrome(ctx: ToolContext): void {
        const box = this.box;
        const content = this.lifted?.piece.canvas;
        if (!box || (!content && !this.vector)) return;

        const overlay = ctx.chromeCtx;

        if (this.mesh) {
            this.mesh.drawChrome(overlay, this.zoom, this.options.puppetShowMesh);
            return;
        }

        if (content) {
            overlay.save();
            overlay.beginPath();
            overlay.rect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
            overlay.clip();
            this.paint(overlay, content, box);
            overlay.restore();
        }

        box.draw(overlay, this.zoom);
        if (this.guides) drawSmartGuides(overlay, this.guides, this.zoom);
    }

    /** For seams, a promise that settles when the backend result lands or work is canceled. */
    private applyTransform(ctx: ToolContext): Promise<void> | null {
        if (this.committing) return this.committing;
        const vector = this.vector;
        const box = this.box;
        if (vector) {
            const changed = this.store.state.layers.some(
                (layer) =>
                    layer.id === vector.layer.id &&
                    (layer.text !== vector.layer.text ||
                        layer.shape !== vector.layer.shape ||
                        layer.smart !== vector.layer.smart ||
                        layer.clone !== vector.layer.clone)
            );
            const matrix = box?.delta() ?? null;
            if (changed && matrix) {
                this.lastApplied = { matrix, offsets: flatOffsets(), warped: false };
                this.linked?.follow(matrix);
            } else {
                this.linked?.cancel();
            }
            if (changed) ctx.canvasApi?.saveHistoryState('transform', { layerIds: [] });
            else vector.rollback();
            this.reset(ctx);
            return null;
        }

        const lifted = this.lifted;
        if (!box || !lifted) {
            this.reset(ctx);
            this.clearOverlay(ctx);
            return null;
        }

        if (box.untouched() && !this.mesh?.changed) {
            this.cancelTransform(ctx);
            return null;
        }
        if (this.scaling) {
            this.committing = this.commitScaling(ctx).finally(() => {
                this.committing = null;
            });
            return this.committing;
        }

        const content = lifted.piece.canvas;
        const shift = this.mesh ? null : box.wholePixelShift(content);
        let selection: SelectionData | null;
        try {
            // May run out of canvas memory, so it precedes the write into the layer.
            selection = this.movedSelection(lifted.piece, shift, box, ctx);
        } catch (error) {
            toast.error(errorText(error));
            this.cancelTransform(ctx);
            return null;
        }

        this.paint(lifted.layerCtx, content, box);
        this.clearOverlay(ctx);
        ctx.compositeToMain?.();

        const matrix = shift
            ? translation(shift.x - lifted.piece.bounds.x, shift.y - lifted.piece.bounds.y)
            : box.delta();
        if (this.mesh) {
            this.lastApplied = null;
        } else if (matrix) {
            this.lastApplied = {
                matrix,
                offsets: box.offsets.map((offset) => ({ ...offset })),
                warped: box.warped
            };
        }
        if (matrix && !box.warped && !this.mesh) this.linked?.follow(matrix);
        else this.linked?.cancel();
        if (this.linked) ctx.compositeToMain?.();

        if (this.startSelection) this.store.setSelection(selection);

        const action = this.mesh ? MESH_HISTORY[this.mesh.kind] : 'transform';
        ctx.canvasApi?.saveHistoryState(action, { layerIds: [lifted.layerId] });
        this.reset(ctx);
        return null;
    }

    private movedSelection(
        { bounds, canvas }: LiftedSelection,
        shift: Point | null,
        box: TransformFrame,
        ctx: ToolContext
    ): SelectionData | null {
        if (!this.startSelection) return null;
        if (shift) {
            return translateSelection(this.startSelection, shift.x - bounds.x, shift.y - bounds.y);
        }
        return carrySelection(
            this.startSelection,
            { ...bounds, width: canvas.width, height: canvas.height },
            ctx.canvasWidth,
            ctx.canvasHeight,
            (target, piece) => this.paint(target, piece, box)
        );
    }

    /**
     * Everything needed is captured up front: a tool switch resets the session without waiting for
     * the reply. Cancel or failure with a live session leaves the frame in place.
     */
    private async commitScaling(ctx: ToolContext): Promise<void> {
        const session = this.scaling;
        const lifted = this.lifted;
        const frame = this.box?.frame;
        const selection = this.startSelection;
        if (!session || !lifted || !frame) return;
        const release = this.store.beginProcessing();
        if (!release) return;

        const size = scaledSize(frame.width, frame.height);
        const x = Math.round(frame.cx - size.width / 2);
        const y = Math.round(frame.cy - size.height / 2);
        const requestId = nextBatchId();
        this.store.setProcessingJob({ requestId, progress: 0 });
        let unlisten: UnlistenFn | null = null;
        try {
            unlisten = await watchContentFillProgress(requestId, (progress) =>
                this.store.setProcessingJob({ requestId, progress })
            );
            const result = await session.scale(size.width, size.height, requestId);
            ensureNotCancelled(requestId);
            let moved: SelectionData | null = null;
            if (selection) {
                const origin = session.origin;
                moved = transformSelectionRaster(
                    selection,
                    ctx.canvasWidth,
                    ctx.canvasHeight,
                    ctx.canvasWidth,
                    ctx.canvasHeight,
                    (target, source) => {
                        target.imageSmoothingEnabled = true;
                        target.imageSmoothingQuality = 'high';
                        target.drawImage(
                            source,
                            origin.x,
                            origin.y,
                            origin.width,
                            origin.height,
                            x,
                            y,
                            size.width,
                            size.height
                        );
                    }
                );
            }
            lifted.layerCtx.drawImage(result, x, y);
            if (selection) this.store.setSelection(moved);
            ctx.compositeToMain?.();
            this.lastApplied = null;
            ctx.canvasApi?.saveHistoryState('contentAwareScale', { layerIds: [lifted.layerId] });
            if (this.scaling === session) {
                this.clearOverlay(ctx);
                this.reset(ctx);
            }
        } catch (error) {
            if (!isCancelled(error)) {
                logError('Content-aware scale failed', error);
                toast.error(`${get(t)('designer.contentAwareScale.failed')}: ${errorText(error)}`);
            }
            if (this.scaling !== session) {
                this.putBack(lifted.piece, lifted.layerCtx, ctx);
                ctx.compositeToMain?.();
            }
        } finally {
            unlisten?.();
            release();
        }
    }

    private cancelTransform(ctx: ToolContext): void {
        this.linked?.cancel();
        const vector = this.vector;
        if (vector) {
            this.store.setLayerVector(vector.layer.id, vector.layer);
            vector.rollback();
            ctx.compositeToMain?.();
            this.reset(ctx);
            return;
        }

        const lifted = this.lifted;
        if (lifted) {
            this.putBack(lifted.piece, lifted.layerCtx, ctx);
            ctx.compositeToMain?.();
        }
        this.clearOverlay(ctx);
        this.reset(ctx);
    }

    private reset(ctx: ToolContext): void {
        const suspended = this.vector && smartFiltersSuspended(this.vector.layer.id);
        if (suspended) {
            suspendSmartFilters(null);
            ctx.compositeToMain?.();
        }
        this.vector = null;
        this.linked = null;
        this.mesh = null;
        this.scaling?.dispose();
        this.scaling = null;
        this.lifted = null;
        this.box = null;
        this.startSelection = null;
        this.snap = null;
        this.guides = null;
        ctx.repaintChrome();
    }

    private paint(
        target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
        source: OffscreenCanvas,
        box: TransformFrame
    ): void {
        const origin = this.lifted?.piece.bounds;
        if (this.mesh && origin) {
            this.mesh.paint(target, source, origin);
            return;
        }
        if (this.scaling) {
            const width = Math.abs(box.frame.width);
            const height = Math.abs(box.frame.height);
            this.scaling.paint(target, {
                x: box.frame.cx - width / 2,
                y: box.frame.cy - height / 2,
                width,
                height
            });
            return;
        }
        box.paint(target, source);
    }
}
