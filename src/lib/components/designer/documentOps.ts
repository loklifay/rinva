import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { errorText, isCancelled } from '#lib/errors.js';
import { logWarning } from '#lib/services/diagnostics.js';
import { canFilterOffThread, filterOffThread } from './filters/offThread';
import { layerPixelRevision } from './pixelRevisions';
import { nextBatchId } from '#lib/services/batch-cancel.js';
import { readClipboardImage, selectObjectMask } from '#lib/services/tauri/index.js';
import type {
    Affine,
    Guide,
    HistoryActionOptions,
    PastePlacement,
    PixelRect,
    Point,
    SelectionData,
    SelectionMask,
    SelectionMode,
    VectorPath
} from '#lib/types/designer.js';
import type { createDesignerClipboard } from './clipboard.svelte';
import { channelHistograms, type ChannelHistograms } from './adjustments/auto';
import {
    applyCorrection,
    blendByCoverage,
    correctionReach,
    isFilter,
    type Correction
} from './corrections';
import { grownRect, intersectRect } from './pixelRect';
import { context2d } from './canvas2d';
import { compositeLayers, createCompositePool } from './canvasCompositor';
import {
    analysisView,
    createViewSource,
    drawView,
    maskCoverage,
    multiplyCoverage,
    readPixels,
    sampleView,
    selectionCoverage,
    type CompositeView
} from './compositeView';
import type { LayerOverride } from './screenPreview';
import { isImageSide } from '#lib/limits.js';
import { rotateAround } from './cropGeometry';
import { rotatedCanvasSize } from './documentSize';
import { runExclusive } from './designerCommands';
import {
    maskFromModelAlpha,
    objectSelectionStatus,
    pluginAvailable,
    promptRegion,
    type ObjectPrompt
} from './objectSelection';
import { encodePng, pngToCanvas, withPngBitmap } from './png';
import { isConvexQuad, squareToQuad, unmapPoint, warpQuadToRect } from './quadWarp';
import {
    fillPath as fillVectorPath,
    mapPathNodes,
    pathToSelection,
    strokePath as strokeVectorPath
} from './paths';
import {
    combineMasks,
    canvasToMask,
    combineSelection,
    createMask,
    eraseSelection,
    extractSelection,
    maskToCanvas,
    modifyMask,
    rasterizeSelection,
    replaceThroughSelection,
    selectionAlphaCanvas,
    selectionBounds,
    selectionFromMask,
    selectionOutline,
    transformSelectionRaster,
    type SelectionModifyKind
} from './selection';
import type { RefineEdgeApply, RefineEdgeOptions, RefineEdgeTargets } from './selection/refineEdge';
import { createRefineEdgeSession, type RefineEdgeSession } from './selection/refineEdgeSession';
import { confirm } from '#lib/stores/confirm.svelte.js';
import { duplicateLayer, ensureRasterLayer } from './layerOps.svelte';
import {
    affineDraw,
    applyAffine,
    hasLayerPixels,
    isVectorLayer,
    layerPixels,
    multiplyAffine,
    translation
} from './vectorLayers';
import { atOrigin, type PlacedPixels } from './placedPixels';
import { effectiveLayerMask } from './maskProperties';
import {
    colorRangeCoverage,
    documentPixel,
    sampleColor,
    type ColorRangeOptions,
    type ColorRangeTarget,
    type Rgb
} from './colorRange';
import { maskLevelOf, paintStroke, strokeSpecFor, type StrokePaint } from './strokeComposite';
import { recorded } from './actions/recorder.svelte';
import type { StepCommand } from './actions/steps';
import {
    filteredSmartContent,
    newSmartObject,
    renderedLayerCanvas,
    sourceCanvas
} from './smartObjects';

/**
 * Designer document operations: clipboard, selection, invert, stroke, crop, rotate and flip. They
 * live outside `DesignerCanvas.svelte` so the document facade can be tested without mounting it.
 */
export interface DocumentOpsDeps {
    /** Document size; changed by crop and rotate. */
    docSize(): { width: number; height: number };
    /** Screen composite, the source for copying the merged document. */
    mainCanvas(): HTMLCanvasElement | null;
    /** Composite context, drawn into when the document has no layers. */
    mainCtx(): CanvasRenderingContext2D | null;
    /** Resizes the canvas elements to the new document size. */
    resizeDoc(width: number, height: number): void;
    composite(): void;
    markDirty(rect: PixelRect, surface?: 'image' | 'mask'): void;
    saveHistory(action: string, options?: HistoryActionOptions): void;
    /** Commits a selection as a history step ([`CanvasApi.commitSelection`]). */
    commitSelection(selection: SelectionData | null, action: string): void;
    /** Drops the open step after the preview is cancelled and pixels are restored. */
    discardStep(): void;
    /** Switches compositing to the screen copy while a correction dialog is open. */
    beginPreview(override: LayerOverride): void;
    endPreview(): void;
    /** New layer name; the component owns the i18n lookup. */
    newLayerName(): string;
    /**
     * Shows `mask` as a quick-mask film instead of marching ants, redrawing `rect` (default: all).
     * `null` restores the normal selection display.
     */
    showSelectionPreview(mask: SelectionMask | null, rect?: PixelRect): void;
    clipboard: ReturnType<typeof createDesignerClipboard>;
}

export interface DocumentOps {
    copySelection(): boolean;
    copyMerged(): boolean;
    /** A copy of the merged document or a rectangle of it; not stored in history or clipboard. */
    snapshotDocument(rect?: PixelRect): OffscreenCanvas | null;
    pasteClipboard(placement: PastePlacement): Promise<void>;
    /** @returns whether a layer was created; an empty image or canvas-less document gets none. */
    placeImage(
        image: CanvasImageSource,
        imageWidth: number,
        imageHeight: number,
        name: string,
        link?: string
    ): boolean;
    deleteSelection(): void;
    cutSelection(): void;
    /**
     * Ctrl+J as in Photoshop: the selection moves to a new layer and is cleared. Without a
     * selection, or for a layer without own pixels (adjustment, fill), the layer is duplicated.
     */
    layerViaCopy(): void;
    /** Ctrl+Shift+J: a no-op without a selection or without the layer's own pixels. */
    layerViaCut(): void;
    invertColors(): void;
    strokeSelection(): void;
    transformDocument(options: { quarterTurns?: number; flipX?: boolean; flipY?: boolean }): void;
    /** @returns `false` when the frame leaves nothing of the document. */
    cropDocument(rect: PixelRect, angle?: number): boolean;
    perspectiveCropDocument(quad: readonly Point[]): void;
    selectionFromPath(pathId: string): void;
    strokePath(pathId: string): void;
    fillPath(pathId: string): void;
    modifySelection(kind: SelectionModifyKind, amount: number): void;
    selectObject(prompt: ObjectPrompt, mode: SelectionMode): Promise<void>;
    saveSelection(name: string): void;
    loadSelection(id: string, mode: SelectionMode): void;
    invertLayerMask(): void;
    applyLayerMask(): void;
    selectLayerMask(mode: SelectionMode): void;
    toggleQuickMask(): void;
    colorRangePixels(maxSide: number): ImageData | null;
    colorRangeSample(point: Point): Rgb | null;
    /**
     * The color a correction sees under a document point, for its eyedroppers. `layerId` is an
     * adjustment layer; `null` means the active layer.
     */
    correctionSample(layerId: string | null, point: Point): Rgb | null;
    applyColorRange(options: ColorRangeOptions, target: ColorRangeTarget): void;
    /** "Select and Mask": captures selection and image, shows the selection as a film. */
    beginRefineEdge(): RefineEdgeTargets | null;
    previewRefineEdge(options: RefineEdgeOptions): void;
    cancelRefineEdge(): void;
    applyRefineEdge(apply: RefineEdgeApply): Promise<void>;
    beginAdjustment(): boolean;
    previewAdjustment(adjustment: Correction): void;
    cancelAdjustment(): void;
    commitAdjustment(adjustment: Correction): Promise<void>;
    /** `layerId` is an adjustment layer; `null` means the active raster layer. */
    adjustmentHistograms(layerId: string | null): ChannelHistograms | null;
    squareThumbnail(size: number): ImageData | null;
    resampleDocument(options: { width: number; height: number; smooth: boolean }): void;
    /** @returns `false` when the grown canvas would exceed the image side limit. */
    rotateDocument(options: { angle: number; smooth: boolean }): boolean;
    resizeCanvas(options: CanvasResizeOptions): void;
    selectAll(): void;
    deselect(): void;
    invertSelection(): void;
}

/** Anchor of existing content per axis: 0 start, 1 center, 2 end, as in Photoshop's grid. */
export interface CanvasResizeOptions {
    width: number;
    height: number;
    anchorX: 0 | 1 | 2;
    anchorY: 0 | 1 | 2;
}

/** A placed image is centered, or fitted with its proportions kept if larger than the canvas. */
export function placementRect(
    imageWidth: number,
    imageHeight: number,
    docWidth: number,
    docHeight: number
): PixelRect {
    const scale = Math.min(1, docWidth / imageWidth, docHeight / imageHeight);
    const width = Math.max(1, Math.round(imageWidth * scale));
    const height = Math.max(1, Math.round(imageHeight * scale));
    return {
        x: Math.round((docWidth - width) / 2),
        y: Math.round((docHeight - height) / 2),
        width,
        height
    };
}

type LayerContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const MODIFY_STEPS: Record<SelectionModifyKind, string> = {
    expand: 'selectionExpand',
    contract: 'selectionContract',
    border: 'selectionBorder',
    smooth: 'selectionSmooth'
};

export function createDocumentOps(deps: DocumentOpsDeps): DocumentOps {
    function selection(): SelectionData | null {
        return designerStore.state.selection;
    }

    /**
     * Where "Color Range" and "Select and Mask" sample colors, following the "sample all layers"
     * flag like the tools. A pixel-less layer has colors only in the merged document.
     */
    function sampledSource(): CanvasImageSource | null {
        const main = deps.mainCanvas();
        const layer = designerStore.getActiveLayer();
        if (designerStore.state.toolOptions.sampleAllLayers || !layer) return main;
        if (layer.canvas) return layer.canvas;
        const { width, height } = deps.docSize();
        const pixels = layerPixels(layer, width, height);
        if (!pixels) return main;
        const placed = new OffscreenCanvas(width, height);
        context2d(placed).drawImage(pixels.image, pixels.x, pixels.y);
        return placed;
    }

    function activeLayerCtx(): LayerContext | null {
        return designerStore.getActiveLayer()?.canvas?.getContext('2d') ?? null;
    }

    /** Whether the active layer is fully locked, which is reported to the user. */
    function refusesPixelEdit(): boolean {
        if (!designerStore.getActiveLayer()?.locked) return false;
        toast.error(get(t)('designer.fill.layerLocked'));
        return true;
    }

    /**
     * A vector layer first asks to rasterize and is edited only if allowed, a raster layer is
     * edited synchronously. An edit that throws leaves no open step.
     */
    function editActiveLayer(edit: (context: LayerContext) => void): void {
        if (refusesPixelEdit()) return;
        const run = () => {
            const context = activeLayerCtx();
            if (!context) return;
            try {
                edit(context);
            } catch (error) {
                deps.discardStep();
                throw error;
            }
        };
        const layer = designerStore.getActiveLayer();
        if (!layer || !isVectorLayer(layer)) {
            run();
            return;
        }
        void ensureRasterLayer(layer, deps.saveHistory).then((rasterized) => {
            if (rasterized) run();
        });
    }

    /** Active layer pixels: a vector layer's raster, or a smart object's with its smart filters. */
    function activeLayerPixels(): PlacedPixels | null {
        const layer = designerStore.getActiveLayer();
        if (!layer) return null;
        const { width, height } = deps.docSize();
        return filteredSmartContent(layer, width, height) ?? layerPixels(layer, width, height);
    }

    /**
     * Puts the cutout in the internal and the system clipboard. The internal one remembers the
     * source position; the system one allows pasting into other apps.
     */
    function shareToClipboard(source: PlacedPixels): boolean {
        const { width, height } = deps.docSize();
        const extracted = extractSelection(source, selection(), width, height);
        if (!extracted) return false;
        return deps.clipboard.copy(extracted.canvas, extracted.bounds, encodePng(extracted.canvas));
    }

    /**
     * Puts the pasted content on a new layer and closes the history step. `origin` is where an own
     * cutout came from; an outside image has none. The selection is cleared in the same step.
     */
    function pasteOnNewLayer(
        content: CanvasImageSource & { width: number; height: number },
        origin: Point | null,
        placement: PastePlacement
    ): void {
        const sel = selection();
        if (placement === 'into' && !sel) return;
        const { width, height } = deps.docSize();
        const target = sel && placement !== 'inPlace' ? selectionBounds(sel, width, height) : null;
        const position = target
            ? {
                  x: Math.round(target.x + (target.width - content.width) / 2),
                  y: Math.round(target.y + (target.height - content.height) / 2)
              }
            : (origin ?? {
                  x: Math.round((width - content.width) / 2),
                  y: Math.round((height - content.height) / 2)
              });

        designerStore.addLayer(deps.newLayerName());
        const layer = designerStore.getActiveLayer();
        const layerCtx = layer?.canvas?.getContext('2d');
        if (!layer || !layerCtx) return;

        layerCtx.drawImage(content, position.x, position.y);
        if (placement === 'into') {
            designerStore.addLayerMask(layer.id);
            designerStore.setMaskTarget(layer.id, false);
        }
        if (sel) designerStore.consumeSelection();
        deps.composite();
        deps.saveHistory(placement === 'into' ? 'pasteInto' : 'paste', { layerIds: [layer.id] });
    }

    function clearSelectionArea(targetCtx: LayerContext): void {
        const sel = selection();
        if (!sel) return;
        const { width, height } = deps.docSize();
        eraseSelection(targetCtx, sel, width, height);
    }

    /** Cutout of the active layer by the selection: a canvas with the shape and its position. */
    function selectionContent() {
        const pixels = activeLayerPixels();
        if (!pixels) return null;
        const { width, height } = deps.docSize();
        return extractSelection(pixels, selection(), width, height);
    }

    /** Puts the cutout on a new layer at the position it came from. */
    function placeOnNewLayer(content: {
        canvas: OffscreenCanvas;
        bounds: { x: number; y: number };
    }) {
        designerStore.addLayer(deps.newLayerName());
        const newLayer = designerStore.getActiveLayer();
        const ctx = newLayer?.canvas?.getContext('2d');
        if (!newLayer || !ctx) return null;
        ctx.drawImage(content.canvas, content.bounds.x, content.bounds.y);
        return newLayer;
    }

    /**
     * Layers and selection are drawn before the document changes, so a failure leaves it as it was.
     */
    function rebuildDocument(
        newWidth: number,
        newHeight: number,
        draw: (target: OffscreenCanvasRenderingContext2D, source: OffscreenCanvas) => void,
        rebuildLayers: () => void
    ): void {
        const { width, height } = deps.docSize();
        const sel = selection();
        const moved =
            sel && transformSelectionRaster(sel, width, height, newWidth, newHeight, draw);
        rebuildLayers();
        deps.resizeDoc(newWidth, newHeight);
        if (sel) designerStore.setSelection(moved);
    }

    function transformDocumentBy(
        matrix: Affine,
        newWidth: number,
        newHeight: number,
        smooth = true
    ): void {
        rebuildDocument(newWidth, newHeight, affineDraw(matrix, smooth), () =>
            designerStore.transformLayers(newWidth, newHeight, matrix, smooth)
        );
        remapVectors((point) => applyAffine(matrix, point));
    }

    /** Carries pen paths and drawing helpers along with the pixels; paths keep their IDs. */
    function remapVectors(map: (point: Point) => Point): void {
        for (const path of designerStore.state.paths) {
            designerStore.updatePath(path.id, mapPathNodes(path.nodes, map));
        }
        const assistants = designerStore.state.assistants;
        if (assistants.length === 0) return;
        designerStore.setAssistants(
            assistants.map((assistant) => ({ ...assistant, points: assistant.points.map(map) }))
        );
    }

    /** Carries guides; a `null` from the mapping removes the guide. */
    function remapGuides(map: (guide: Guide) => Guide | null): void {
        const guides = designerStore.state.guides;
        if (guides.length === 0) return;
        designerStore.setGuides(guides.map(map).filter((guide) => guide !== null));
    }

    /**
     * Crop with a tilted frame: rotation and cropping in one drawing, so one interpolation. The
     * frame is not clamped to the document; the part outside stays transparent.
     */
    function cropRotated(rect: PixelRect, angle: number): boolean {
        const { width: oldWidth, height: oldHeight } = deps.docSize();
        const width = Math.round(rect.width);
        const height = Math.round(rect.height);
        if (width < 1 || height < 1) return false;

        const center = rotateAround(
            { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
            { x: oldWidth / 2, y: oldHeight / 2 },
            angle
        );
        const radians = (angle * Math.PI) / 180;
        const cos = Math.cos(-radians);
        const sin = Math.sin(-radians);
        const matrix = multiplyAffine(
            translation(width / 2, height / 2),
            multiplyAffine([cos, sin, -sin, cos, 0, 0], translation(-center.x, -center.y))
        );

        transformDocumentBy(matrix, width, height);
        designerStore.setGuides([]);

        deps.composite();
        deps.saveHistory('crop', {
            layerIds: designerStore.state.layers.map((l) => l.id),
            values: { angle }
        });
        return true;
    }

    function perspectiveCrop(quad: readonly Point[]): void {
        const [topLeft, topRight, bottomRight, bottomLeft] = quad;
        const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
        const width = Math.max(
            1,
            Math.round(Math.max(distance(topLeft, topRight), distance(bottomLeft, bottomRight)))
        );
        const height = Math.max(
            1,
            Math.round(Math.max(distance(topLeft, bottomLeft), distance(topRight, bottomRight)))
        );

        const draw = (target: OffscreenCanvasRenderingContext2D, source: OffscreenCanvas) => {
            const pixels = context2d(source, { willReadFrequently: true }).getImageData(
                0,
                0,
                source.width,
                source.height
            );
            const warped = warpQuadToRect(pixels, quad, width, height);
            if (!warped) return;
            const image = target.createImageData(width, height);
            image.data.set(warped);
            target.putImageData(image, 0, 0);
        };

        rebuildDocument(width, height, draw, () =>
            designerStore.warpLayers(width, height, draw, renderedLayerCanvas)
        );
        const homography = squareToQuad(quad);
        if (homography) {
            remapVectors((point) => {
                const unit = unmapPoint(homography, point);
                return unit ? { x: unit.x * width, y: unit.y * height } : point;
            });
        }
        designerStore.setGuides([]);

        deps.composite();
        deps.saveHistory('perspectiveCrop', {
            layerIds: designerStore.state.layers.map((l) => l.id)
        });
    }

    /**
     * The open correction of the active layer. Nothing is written to the layer before "Apply"; the
     * preview substitutes its pixels in the screen copy.
     */
    let adjustment: {
        layerId: string;
        value: Correction | null;
        /** "Apply" is computing the full frame; edits and cancel wait for it. */
        committing?: boolean;
        preview: {
            view: CompositeView;
            value: Correction;
            original: ImageData;
            coverage: Uint8Array | null;
            canvas: OffscreenCanvas;
        } | null;
    } | null = null;

    let refine: RefineEdgeSession | null = null;

    /** Replaces the layer mask coverage with that of `mask`. */
    function paintLayerMask(layerId: string, mask: SelectionMask): void {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        const context = layer?.mask?.getContext('2d');
        if (!context) return;
        context.clearRect(0, 0, mask.width, mask.height);
        context.drawImage(maskToCanvas(mask), 0, 0);
    }

    /**
     * A copy of the active layer with the correction, using the arithmetic "Apply" bakes and the
     * same selection-coverage blend `α·new + (1−α)·old`.
     */
    function adjustedCopy(view: CompositeView, original: OffscreenCanvas): CanvasImageSource {
        const value = adjustment?.value;
        if (!adjustment || !value) return original;
        let preview = adjustment.preview;
        if (preview?.view === view && preview.value === value) return preview.canvas;

        if (preview?.view !== view) {
            const pixels = readPixels(original);
            if (!pixels) return original;
            const { width, height } = deps.docSize();
            preview = {
                view,
                value,
                original: pixels,
                coverage: selectionCoverage(view, selection(), width, height),
                canvas: new OffscreenCanvas(original.width, original.height)
            };
        }
        preview.value = value;
        adjustment.preview = preview;

        const source = preview.original.data;
        const next = new Uint8ClampedArray(source);
        applyCorrection(
            { data: next, width: original.width, height: original.height },
            value,
            view,
            deps.docSize()
        );
        if (preview.coverage) blendByCoverage(source, next, preview.coverage);
        preview.canvas
            .getContext('2d')
            ?.putImageData(new ImageData(next, original.width, original.height), 0, 0);
        return preview.canvas;
    }

    /** The stroke follows the selection boundary unclipped; half its width is outside. */
    function strokeSelectionInto(targetCtx: LayerContext): void {
        const sel = selection();
        if (!sel) return;
        const { width, height } = deps.docSize();
        const reach = Math.ceil(designerStore.state.toolOptions.size / 2) + 1;
        const outline = sel.inverted
            ? selectionBounds({ ...sel, inverted: false }, width, height)
            : selectionBounds(sel, width, height);
        deps.markDirty({
            x: outline.x - reach,
            y: outline.y - reach,
            width: outline.width + reach * 2,
            height: outline.height + reach * 2
        });
        targetCtx.save();
        targetCtx.strokeStyle = designerStore.state.foregroundColor;
        targetCtx.lineWidth = designerStore.state.toolOptions.size;
        targetCtx.lineJoin = 'round';
        targetCtx.stroke(selectionOutline(sel, width, height));
        targetCtx.restore();

        deps.composite();
        deps.saveHistory('stroke');
    }

    /**
     * Drawn by the same [`paintStroke`] as a brush stroke: into the mask or quick mask being
     * edited, within the selection at its feathered coverage.
     */
    function paintVectorPath(
        pathId: string,
        draw: (context: OffscreenCanvasRenderingContext2D, path: VectorPath) => void,
        action: string
    ): void {
        const path = designerStore.state.paths.find((item) => item.id === pathId);
        const { width, height } = deps.docSize();
        if (!path || width === 0 || height === 0) return;
        const stroke = new OffscreenCanvas(width, height);
        const strokeContext = stroke.getContext('2d');
        if (!strokeContext) return;
        draw(strokeContext, path);
        const area = { x: 0, y: 0, width, height };
        const paint: StrokePaint = {
            composite: 'source-over',
            maskLevel: maskLevelOf(designerStore.state.foregroundColor),
            opacity: 1,
            selection: selection(),
            keepAlpha: false
        };

        if (designerStore.state.quickMask) {
            const coverage = new OffscreenCanvas(width, height);
            const coverageContext = coverage.getContext('2d');
            const spec = strokeSpecFor(null, 'quickMask', paint);
            if (!coverageContext || !spec) return;
            const sel = selection();
            if (sel) coverageContext.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
            paintStroke(coverageContext, stroke, spec, width, height, area);
            const mask = canvasToMask(coverage);
            if (mask) deps.commitSelection(selectionFromMask(mask, true), action);
            return;
        }

        const layer = designerStore.getActiveLayer();
        if (designerStore.targetsMask(layer)) {
            const maskContext = layer?.mask?.getContext('2d');
            const spec = strokeSpecFor(layer, 'mask', paint);
            if (!maskContext || !spec) return;
            deps.markDirty(area, 'mask');
            paintStroke(maskContext, stroke, spec, width, height, area);
            deps.composite();
            deps.saveHistory(action);
            return;
        }

        editActiveLayer((context) => {
            const spec = strokeSpecFor(designerStore.getActiveLayer(), 'image', paint);
            if (!spec) return;
            deps.markDirty(area);
            paintStroke(context, stroke, spec, width, height, area);
            deps.composite();
            deps.saveHistory(action);
        });
    }

    const ops: DocumentOps = {
        /** Copies the active layer; `copyMerged` copies the merged document. */
        copySelection(): boolean {
            const layer = designerStore.getActiveLayer();
            const main = layer ? null : deps.mainCanvas();
            const source = layer ? activeLayerPixels() : main && atOrigin(main);
            if (!source) return false;
            shareToClipboard(source);
            return true;
        },

        copyMerged(): boolean {
            const main = deps.mainCanvas();
            if (!main) return false;
            shareToClipboard(atOrigin(main));
            return true;
        },

        snapshotDocument(rect?: PixelRect): OffscreenCanvas | null {
            const main = deps.mainCanvas();
            const { width, height } = deps.docSize();
            const area = rect ?? { x: 0, y: 0, width, height };
            if (!main || area.width <= 0 || area.height <= 0) return null;
            const copy = new OffscreenCanvas(area.width, area.height);
            context2d(copy).drawImage(main, -area.x, -area.y);
            return copy;
        },

        /** Pastes onto a new layer per [`PastePlacement`]; "Paste Into" needs a selection. */
        async pasteClipboard(placement): Promise<void> {
            if (placement === 'into' && !selection()) return;
            // The document is held while the clipboard answers, and may still close.
            await runExclusive(async () => {
                const [opened] = designerStore.state.history;
                const paste: typeof pasteOnNewLayer = (...content) => {
                    if (designerStore.state.history[0] === opened) pasteOnNewLayer(...content);
                };
                const own = await deps.clipboard.current();
                if (own) {
                    paste(own.canvas, own.bounds, placement);
                    return;
                }
                try {
                    const png = await readClipboardImage();
                    if (png.length === 0) return;
                    await withPngBitmap(png, (bitmap) => paste(bitmap, null, placement));
                } catch (error) {
                    toast.error(errorText(error));
                }
            });
        },

        /**
         * An image file as a new layer named after the file. As a smart object
         * (`placeAsSmartObject`) the image keeps its resolution and the canvas fit goes into the
         * matrix. A linked file (`link`) is always a smart object, which alone holds the link.
         */
        placeImage(
            image: CanvasImageSource,
            imageWidth: number,
            imageHeight: number,
            name: string,
            link?: string
        ): boolean {
            const { width, height } = deps.docSize();
            if (imageWidth <= 0 || imageHeight <= 0) return false;
            if (link !== undefined || settingsStore.state.designer.placeAsSmartObject) {
                const rect = placementRect(imageWidth, imageHeight, width, height);
                const smart = newSmartObject(sourceCanvas(image, imageWidth, imageHeight), [
                    rect.width / imageWidth,
                    0,
                    0,
                    rect.height / imageHeight,
                    rect.x,
                    rect.y
                ]);
                designerStore.addVectorLayer(name, {
                    kind: 'smart',
                    smart: link === undefined ? smart : { ...smart, link: { path: link } }
                });
                const layer = designerStore.getActiveLayer();
                if (!layer) return false;
                deps.composite();
                deps.saveHistory(link === undefined ? 'placeFile' : 'placeLinked', {
                    layerIds: [layer.id]
                });
                return true;
            }
            designerStore.addLayer(name);
            const layer = designerStore.getActiveLayer();
            const ctx = layer?.canvas?.getContext('2d');
            if (!layer || !ctx) return false;
            const rect = placementRect(imageWidth, imageHeight, width, height);
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(image, rect.x, rect.y, rect.width, rect.height);
            deps.composite();
            deps.saveHistory('placeFile', { layerIds: [layer.id] });
            return true;
        },

        deleteSelection(): void {
            if (!selection()) return;
            editActiveLayer((targetCtx) => {
                const { width, height } = deps.docSize();
                deps.markDirty(selectionBounds(selection(), width, height));
                clearSelectionArea(targetCtx);
                deps.composite();
                deps.saveHistory('delete');
            });
        },

        cutSelection(): void {
            if (refusesPixelEdit()) return;
            ops.copySelection();
            ops.deleteSelection();
        },

        layerViaCopy(): void {
            const layer = designerStore.getActiveLayer();
            if (!layer) return;
            const content = selection() ? selectionContent() : null;
            if (!content) {
                duplicateLayer(layer.id, deps.saveHistory);
                return;
            }
            if (!placeOnNewLayer(content)) return;
            designerStore.consumeSelection();
            deps.composite();
            deps.saveHistory('copyToLayer');
        },

        layerViaCut(): void {
            const { width, height } = deps.docSize();
            const area = selectionBounds(selection(), width, height);
            if (!selection() || !hasLayerPixels(designerStore.getActiveLayer())) return;
            if (area.width <= 0 || area.height <= 0) return;
            editActiveLayer((sourceCtx) => {
                const content = selectionContent();
                const source = designerStore.getActiveLayer();
                if (!content || !source) return;

                deps.markDirty(area);
                // The new layer may be refused, so the source is erased after it.
                const newLayer = placeOnNewLayer(content);
                if (!newLayer) return;
                clearSelectionArea(sourceCtx);
                designerStore.consumeSelection();
                deps.composite();
                deps.saveHistory('cutToLayer', { layerIds: [source.id, newLayer.id] });
            });
        },

        invertColors(): void {
            editActiveLayer((layerCtx) => {
                const { width, height } = deps.docSize();
                const sel = selection();
                const area = selectionBounds(sel, width, height);
                if (area.width <= 0 || area.height <= 0) return;
                deps.markDirty(area);

                const imgData = layerCtx.getImageData(area.x, area.y, area.width, area.height);
                const d = imgData.data;
                for (let i = 0; i < d.length; i += 4) {
                    d[i] = 255 - d[i];
                    d[i + 1] = 255 - d[i + 1];
                    d[i + 2] = 255 - d[i + 2];
                }

                if (!sel) {
                    layerCtx.putImageData(imgData, area.x, area.y);
                } else {
                    const patch = new OffscreenCanvas(area.width, area.height);
                    context2d(patch).putImageData(imgData, 0, 0);
                    replaceThroughSelection(layerCtx, patch, sel, width, height, area);
                }

                deps.composite();
                deps.saveHistory('invert');
            });
        },

        strokeSelection(): void {
            const sel = selection();
            if (!sel) return;
            if (designerStore.getActiveLayer()) {
                editActiveLayer(strokeSelectionInto);
                return;
            }
            const mainCtx = deps.mainCtx();
            if (mainCtx) strokeSelectionInto(mainCtx);
        },

        /** Quarter-turn rotation and flip of the whole document, layer by layer. */
        transformDocument(options): void {
            const turns = (((options.quarterTurns ?? 0) % 4) + 4) % 4;
            const flipX = options.flipX ?? false;
            const flipY = options.flipY ?? false;
            if (turns === 0 && !flipX && !flipY) return;

            const { width: oldWidth, height: oldHeight } = deps.docSize();
            const swapped = turns % 2 === 1;
            const newWidth = swapped ? oldHeight : oldWidth;
            const newHeight = swapped ? oldWidth : oldHeight;

            const cos = [1, 0, -1, 0][turns];
            const sin = [0, 1, 0, -1][turns];
            const sx = flipX ? -1 : 1;
            const sy = flipY ? -1 : 1;
            const matrix = multiplyAffine(
                translation(newWidth / 2, newHeight / 2),
                multiplyAffine(
                    [cos * sx, sin * sx, -sin * sy, cos * sy, 0, 0],
                    translation(-oldWidth / 2, -oldHeight / 2)
                )
            );

            transformDocumentBy(matrix, newWidth, newHeight);

            const mapPoint = (x: number, y: number) => applyAffine(matrix, { x, y });
            remapGuides((guide) => {
                const vertical = guide.orientation === 'vertical';
                const point = vertical ? mapPoint(guide.position, 0) : mapPoint(0, guide.position);
                const orientation = swapped === vertical ? 'horizontal' : 'vertical';
                return {
                    ...guide,
                    orientation,
                    position: orientation === 'vertical' ? point.x : point.y
                };
            });

            deps.composite();
            const action = turns !== 0 ? 'rotate' : flipX ? 'flipHorizontal' : 'flipVertical';
            deps.saveHistory(action, {
                layerIds: designerStore.state.layers.map((l) => l.id),
                values: turns !== 0 ? { angle: turns * 90 } : undefined
            });
        },

        /** Crop layer by layer: each layer is cropped on its own canvas. */
        cropDocument(rect, angle = 0): boolean {
            if (angle % 360 !== 0) return cropRotated(rect, angle);
            const { width: oldWidth, height: oldHeight } = deps.docSize();
            const x = Math.max(0, Math.round(rect.x));
            const y = Math.max(0, Math.round(rect.y));
            const width = Math.min(Math.round(rect.width), oldWidth - x);
            const height = Math.min(Math.round(rect.height), oldHeight - y);
            if (width < 1 || height < 1) return false;

            transformDocumentBy(translation(-x, -y), width, height);
            remapGuides((guide) => {
                const vertical = guide.orientation === 'vertical';
                const position = guide.position - (vertical ? x : y);
                const limit = vertical ? width : height;
                return position < 0 || position > limit ? null : { ...guide, position };
            });

            deps.composite();
            deps.saveHistory('crop', { layerIds: designerStore.state.layers.map((l) => l.id) });
            return true;
        },

        /**
         * Perspective crop: the document's quadrilateral becomes a rectangle for every layer, mask
         * and selection, each side being the longer of two opposite sides. Vector layers cannot
         * express perspective, so they are cropped only after consent to rasterize.
         */
        perspectiveCropDocument(quad): void {
            if (!isConvexQuad(quad)) return;
            if (!designerStore.state.layers.some((layer) => isVectorLayer(layer))) {
                perspectiveCrop(quad);
                return;
            }
            const translate = get(t);
            void confirm({
                title: translate('designer.rasterize.title'),
                message: translate('designer.rasterize.message.perspective'),
                confirmLabel: translate('designer.rasterize.confirm'),
                icon: 'image'
            }).then((confirmed) => {
                if (confirmed) perspectiveCrop(quad);
            });
        },

        /**
         * Rotates the document by an arbitrary angle, growing the canvas to the rotated bounds.
         * Quarter turns go to [`DocumentOps.transformDocument`], which is exact.
         */
        rotateDocument({ angle, smooth }): boolean {
            const normalized = ((angle % 360) + 360) % 360;
            if (normalized === 0) return true;
            if (normalized % 90 === 0) {
                ops.transformDocument({ quarterTurns: normalized / 90 });
                return true;
            }

            const { width: oldWidth, height: oldHeight } = deps.docSize();
            const { width: newWidth, height: newHeight } = rotatedCanvasSize(
                oldWidth,
                oldHeight,
                normalized
            );
            if (!isImageSide(newWidth) || !isImageSide(newHeight)) return false;
            const radians = (normalized * Math.PI) / 180;

            const matrix = multiplyAffine(
                translation(newWidth / 2, newHeight / 2),
                multiplyAffine(
                    [
                        Math.cos(radians),
                        Math.sin(radians),
                        -Math.sin(radians),
                        Math.cos(radians),
                        0,
                        0
                    ],
                    translation(-oldWidth / 2, -oldHeight / 2)
                )
            );

            transformDocumentBy(matrix, newWidth, newHeight, smooth);
            // Guides are never tilted.
            designerStore.setGuides([]);

            deps.composite();
            deps.saveHistory('rotate', {
                layerIds: designerStore.state.layers.map((l) => l.id),
                values: { angle: normalized }
            });
            return true;
        },

        /** Resamples the document by layer, masks included; `smooth: false` skips interpolation. */
        resampleDocument({ width, height, smooth }): void {
            const { width: oldWidth, height: oldHeight } = deps.docSize();
            const newWidth = Math.max(1, Math.round(width));
            const newHeight = Math.max(1, Math.round(height));
            if (newWidth === oldWidth && newHeight === oldHeight) return;

            const matrix: Affine = [newWidth / oldWidth, 0, 0, newHeight / oldHeight, 0, 0];
            transformDocumentBy(matrix, newWidth, newHeight, smooth);
            remapGuides((guide) => ({
                ...guide,
                position:
                    guide.orientation === 'vertical'
                        ? (guide.position * newWidth) / oldWidth
                        : (guide.position * newHeight) / oldHeight
            }));

            deps.composite();
            deps.saveHistory('imageSize', {
                layerIds: designerStore.state.layers.map((l) => l.id),
                values: { width: newWidth, height: newHeight }
            });
        },

        /** A new canvas size without resampling: layers move whole, anchored to the chosen side. */
        resizeCanvas({ width, height, anchorX, anchorY }): void {
            const { width: oldWidth, height: oldHeight } = deps.docSize();
            const newWidth = Math.max(1, Math.round(width));
            const newHeight = Math.max(1, Math.round(height));
            if (newWidth === oldWidth && newHeight === oldHeight) return;

            const offsetX = Math.round(((newWidth - oldWidth) * anchorX) / 2);
            const offsetY = Math.round(((newHeight - oldHeight) * anchorY) / 2);
            transformDocumentBy(translation(offsetX, offsetY), newWidth, newHeight);
            remapGuides((guide) => {
                const vertical = guide.orientation === 'vertical';
                const position = guide.position + (vertical ? offsetX : offsetY);
                const limit = vertical ? newWidth : newHeight;
                return position < 0 || position > limit ? null : { ...guide, position };
            });

            deps.composite();
            deps.saveHistory('canvasSize', {
                layerIds: designerStore.state.layers.map((l) => l.id),
                values: { width: newWidth, height: newHeight }
            });
        },

        selectionFromPath(pathId): void {
            const path = designerStore.state.paths.find((item) => item.id === pathId);
            if (!path) return;
            const { width, height } = deps.docSize();
            const next = pathToSelection(path, width, height);
            if (next) deps.commitSelection(next, 'selectionFromPath');
        },

        /** Strokes the path with the foreground color at the brush size. */
        strokePath(pathId): void {
            paintVectorPath(
                pathId,
                (context, path) =>
                    strokeVectorPath(
                        context,
                        path,
                        designerStore.state.foregroundColor,
                        designerStore.state.toolOptions.size
                    ),
                'pathStroke'
            );
        },

        fillPath(pathId): void {
            paintVectorPath(
                pathId,
                (context, path) =>
                    fillVectorPath(context, path, designerStore.state.foregroundColor),
                'pathFill'
            );
        },

        /** Modifies the selection via its coverage mask, which handles holes and feathering. */
        modifySelection(kind, amount): void {
            const sel = selection();
            if (!sel || amount <= 0) return;
            const { width, height } = deps.docSize();
            const modified = modifyMask(rasterizeSelection(sel, width, height), kind, amount);
            deps.commitSelection(selectionFromMask(modified, sel.antiAlias), MODIFY_STEPS[kind]);
        },

        /**
         * "Select Subject" with the local ONNX plugin model, by box, by point, or the main subject.
         * The model sees the merged document. The document is busy during inference.
         */
        async selectObject(prompt, mode): Promise<void> {
            const translate = get(t);
            const settings = settingsStore.state.backgroundRemoval;
            const status = objectSelectionStatus(await pluginAvailable(), settings);
            if (status !== 'ready') {
                toast.info(translate(`designer.selectObject.${status}`));
                return;
            }

            const main = deps.mainCanvas();
            const { width, height } = deps.docSize();
            const region = promptRegion(prompt, width, height);
            if (!main || region.width < 1 || region.height < 1) return;

            await runExclusive(async () => {
                const crop = new OffscreenCanvas(region.width, region.height);
                crop.getContext('2d')?.drawImage(
                    main,
                    region.x,
                    region.y,
                    region.width,
                    region.height,
                    0,
                    0,
                    region.width,
                    region.height
                );
                try {
                    const response = await pngToCanvas(
                        await selectObjectMask(await encodePng(crop), {
                            requestId: nextBatchId(),
                            modelType: settings.localModel,
                            customModelPath:
                                settings.localModel === 'custom' ? settings.customModelPath : null,
                            device: settings.device
                        })
                    );
                    const pixels = response
                        .getContext('2d', { willReadFrequently: true })
                        ?.getImageData(0, 0, response.width, response.height);
                    const mask = pixels
                        ? maskFromModelAlpha(pixels, region, prompt, width, height)
                        : null;
                    if (!mask) {
                        toast.info(translate('designer.selectObject.notFound'));
                        return;
                    }
                    deps.commitSelection(
                        combineSelection(
                            selection(),
                            selectionFromMask(mask, designerStore.state.toolOptions.antiAlias),
                            mode,
                            width,
                            height
                        ),
                        'selectObject'
                    );
                } catch (error) {
                    if (isCancelled(error)) return;
                    toast.error(
                        `${translate('designer.selectObject.failed')}: ${errorText(error)}`
                    );
                }
            });
        },

        /** Stores the selection under a name, like a Photoshop channel. */
        saveSelection(name): void {
            const sel = selection();
            if (!sel) return;
            const { width, height } = deps.docSize();
            designerStore.saveSelection(name, rasterizeSelection(sel, width, height));
        },

        /** Combines a stored selection with the current one; a mask of another size is skipped. */
        loadSelection(id, mode): void {
            const saved = designerStore.state.savedSelections.find((item) => item.id === id);
            const { width, height } = deps.docSize();
            if (!saved || saved.mask.width !== width || saved.mask.height !== height) return;

            const current = selection();
            const combined =
                current && mode !== 'new'
                    ? combineMasks(rasterizeSelection(current, width, height), saved.mask, mode)
                    : saved.mask;
            deps.commitSelection(
                selectionFromMask(combined, current?.antiAlias ?? true),
                'selectionLoad'
            );
        },

        /** Inverts the active layer mask's alpha, where the mask stores coverage. */
        invertLayerMask(): void {
            const layer = designerStore.getActiveLayer();
            const mask = layer?.mask;
            const context = mask?.getContext('2d', { willReadFrequently: true });
            if (!layer || !mask || !context) return;

            const { width, height } = deps.docSize();
            deps.markDirty({ x: 0, y: 0, width, height }, 'mask');

            const pixels = context.getImageData(0, 0, mask.width, mask.height);
            for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255 - pixels.data[i];
            context.putImageData(pixels, 0, 0);

            deps.composite();
            deps.saveHistory('layerMask', { layerIds: [layer.id] });
        },

        /** Bakes the mask, density and feather included, into the layer pixels and removes it. */
        applyLayerMask(): void {
            const layer = designerStore.getActiveLayer();
            const context = layer?.canvas?.getContext('2d');
            const { width, height } = deps.docSize();
            const mask = layer && effectiveLayerMask(layer, width, height);
            if (!layer?.canvas || !mask || !context) return;

            deps.markDirty({ x: 0, y: 0, width, height });
            deps.markDirty({ x: 0, y: 0, width, height }, 'mask');

            context.save();
            context.globalCompositeOperation = 'destination-in';
            context.drawImage(mask, 0, 0);
            context.restore();
            designerStore.removeLayerMask(layer.id);

            deps.composite();
            deps.saveHistory('layerMask', { layerIds: [layer.id] });
        },

        /** Selection from the active layer mask as the composite sees it, density included. */
        selectLayerMask(mode): void {
            const layer = designerStore.getActiveLayer();
            const { width, height } = deps.docSize();
            const mask = layer && effectiveLayerMask(layer, width, height);
            const coverage = mask && canvasToMask(mask);
            if (!coverage) return;
            deps.commitSelection(
                combineSelection(
                    selection(),
                    selectionFromMask(coverage, true),
                    mode,
                    width,
                    height
                ),
                'selectionFromMask'
            );
        },

        /**
         * Entering and leaving quick mask are history steps. Entering without a selection opens the
         * whole document.
         */
        toggleQuickMask(): void {
            const { width, height } = deps.docSize();
            if (width === 0 || height === 0) return;
            const entering = !designerStore.state.quickMask;
            if (entering && !selection()) {
                designerStore.setSelection(selectionFromMask(createMask(width, height, 255), true));
            }
            designerStore.setQuickMask(entering);
            deps.saveHistory(entering ? 'quickMaskOn' : 'quickMaskOff', { layerIds: [] });
        },

        /** A reduced copy of what "Color Range" samples, for its dialog. */
        colorRangePixels(maxSide): ImageData | null {
            const source = sampledSource();
            const { width, height } = deps.docSize();
            if (!source || width === 0 || height === 0) return null;
            const scale = Math.min(1, maxSide / Math.max(width, height));
            const outWidth = Math.max(1, Math.round(width * scale));
            const outHeight = Math.max(1, Math.round(height * scale));
            const ctx = new OffscreenCanvas(outWidth, outHeight).getContext('2d', {
                willReadFrequently: true
            });
            if (!ctx) return null;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(source, 0, 0, outWidth, outHeight);
            return ctx.getImageData(0, 0, outWidth, outHeight);
        },

        /** A "Color Range" sample from the full-size document, not the dialog copy. */
        colorRangeSample(point): Rgb | null {
            const source = sampledSource();
            const { width, height } = deps.docSize();
            const pixel = documentPixel(point, width, height);
            if (!source || !pixel) return null;
            const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
            if (!ctx) return null;
            ctx.drawImage(source, pixel.x, pixel.y, 1, 1, 0, 0, 1, 1);
            return sampleColor(ctx.getImageData(0, 0, 1, 1).data, 1, 1, 0, 0, 1);
        },

        /**
         * For an adjustment layer the sample is the correction input (the composite below it), so
         * the eyedropper does not read an already shifted tone; for a raster, its pixels.
         */
        correctionSample(layerId, point): Rgb | null {
            const { width, height } = deps.docSize();
            const pixel = documentPixel(point, width, height);
            const layer = layerId
                ? designerStore.state.layers.find((item) => item.id === layerId)
                : designerStore.getActiveLayer();
            const side = Math.max(1, Math.round(designerStore.state.toolOptions.sampleSize));
            const view = pixel ? sampleView(width, height, pixel.x, pixel.y, side) : null;
            if (!view || !pixel || !layer) return null;
            const read = (pixels: ImageData | null) =>
                pixels
                    ? sampleColor(
                          pixels.data,
                          pixels.width,
                          pixels.height,
                          pixel.x - view.x,
                          pixel.y - view.y,
                          side
                      )
                    : null;

            if (layer.kind !== 'adjustment') {
                const source = layer.canvas ?? deps.mainCanvas();
                return source ? read(readPixels(drawView(view, source))) : null;
            }
            const target = new OffscreenCanvas(view.outWidth, view.outHeight).getContext('2d');
            if (!target) return null;
            let color: Rgb | null = null;
            compositeLayers(target, view.outWidth, view.outHeight, {
                source: createViewSource(view),
                pool: createCompositePool(),
                inspect: { layerId: layer.id, onInput: (pixels) => (color = read(pixels)) }
            });
            return color;
        },

        /** "Color Range" at full size; combines into the selection by mode, replaces a mask. */
        applyColorRange(options, target): void {
            const source = sampledSource();
            const { width, height } = deps.docSize();
            const ctx = new OffscreenCanvas(width, height).getContext('2d', {
                willReadFrequently: true
            });
            if (!source || !ctx || width === 0 || height === 0) return;
            ctx.drawImage(source, 0, 0);
            const coverage = colorRangeCoverage(
                ctx.getImageData(0, 0, width, height).data,
                options
            );

            if (target === 'selection') {
                deps.commitSelection(
                    combineSelection(
                        selection(),
                        selectionFromMask({ width, height, data: coverage }, true),
                        designerStore.state.toolOptions.selectionMode,
                        width,
                        height
                    ),
                    'colorRange'
                );
                return;
            }

            const layer = designerStore.getActiveLayer();
            const maskCtx = layer?.mask?.getContext('2d');
            if (!layer?.mask || !maskCtx) return;
            deps.markDirty({ x: 0, y: 0, width, height }, 'mask');
            const image = maskCtx.createImageData(width, height);
            for (let i = 0; i < coverage.length; i++) {
                image.data.fill(255, i * 4, i * 4 + 3);
                image.data[i * 4 + 3] = coverage[i];
            }
            maskCtx.putImageData(image, 0, 0);
            deps.composite();
            deps.saveHistory('colorRange', { layerIds: [layer.id] });
        },

        beginRefineEdge(): RefineEdgeTargets | null {
            const sel = selection();
            const { width, height } = deps.docSize();
            if (!sel || width === 0 || height === 0) return null;
            refine?.dispose();

            const readGuide = () => {
                const source = sampledSource();
                const context = new OffscreenCanvas(width, height).getContext('2d', {
                    willReadFrequently: true
                });
                if (!source || !context) return null;
                context.drawImage(source, 0, 0);
                return context.getImageData(0, 0, width, height);
            };
            const mask = rasterizeSelection(sel, width, height);
            refine = createRefineEdgeSession(mask, readGuide, (refined, rect) =>
                deps.showSelectionPreview(refined, rect)
            );
            deps.showSelectionPreview(mask);
            return {
                layerMask: designerStore.getActiveLayer() !== null,
                newLayer: activeLayerPixels() !== null
            };
        },

        previewRefineEdge(options): void {
            refine?.preview(options).catch((error: unknown) => toast.error(errorText(error)));
        },

        cancelRefineEdge(): void {
            if (!refine) return;
            refine.dispose();
            refine = null;
            deps.showSelectionPreview(null);
        },

        /**
         * Output of "Select and Mask". The selection is consumed and cleared in the same step. A
         * new layer copies the active layer's pixels (decontaminated if enabled) and hides it.
         */
        async applyRefineEdge({ options, output, decontaminate }): Promise<void> {
            const session = refine;
            if (!session) return;
            const target = decontaminate === null ? output : 'newLayerWithMask';
            await runExclusive(async () => {
                try {
                    const refined = await session.refined(options);
                    if (!refined || refine !== session) return;
                    if (target === 'selection') {
                        deps.commitSelection(selectionFromMask(refined, true), 'refineEdge');
                        return;
                    }

                    const layer = designerStore.getActiveLayer();
                    if (!layer) return;
                    if (target === 'layerMask') {
                        designerStore.consumeSelection();
                        designerStore.addLayerMask(layer.id);
                        paintLayerMask(layer.id, refined);
                        deps.composite();
                        deps.saveHistory('refineEdge', { layerIds: [layer.id] });
                        return;
                    }

                    const { width, height } = deps.docSize();
                    const pixels = activeLayerPixels();
                    const copy = new OffscreenCanvas(width, height);
                    const context = context2d(copy, { willReadFrequently: true });
                    if (!pixels) return;
                    context.drawImage(pixels.image, pixels.x, pixels.y);
                    if (decontaminate !== null) {
                        const image = context.getImageData(0, 0, width, height);
                        const done = await session.decontaminate(
                            image,
                            refined,
                            options.radius,
                            decontaminate
                        );
                        if (!done || refine !== session) return;
                        context.putImageData(image, 0, 0);
                    }

                    designerStore.consumeSelection();
                    designerStore.addLayer(`${layer.name} ${get(t)('layers.copySuffix')}`);
                    const added = designerStore.getActiveLayer();
                    if (!added) return;
                    added.canvas?.getContext('2d')?.drawImage(copy, 0, 0);
                    designerStore.addLayerMask(added.id);
                    designerStore.setMaskTarget(added.id, false);
                    paintLayerMask(added.id, refined);
                    designerStore.setLayerVisibility(layer.id, false);
                    deps.composite();
                    deps.saveHistory('refineEdge', { layerIds: [added.id] });
                } catch (error) {
                    toast.error(errorText(error));
                }
            });
        },

        /**
         * Opens the history step and the correction preview of the active layer, before "Apply" so
         * the history mirror is captured while the layer is untouched. Returns whether it can run.
         */
        beginAdjustment(): boolean {
            const layer = designerStore.getActiveLayer();
            if (!layer?.canvas || layer.locked) return false;

            const { width, height } = deps.docSize();
            deps.markDirty(selectionBounds(selection(), width, height));
            adjustment = { layerId: layer.id, value: null, preview: null };
            deps.beginPreview({
                layerId: layer.id,
                pixels: adjustedCopy,
                correction: () => adjustment?.value ?? null
            });
            return true;
        },

        previewAdjustment(value): void {
            if (!adjustment || adjustment.committing) return;
            adjustment.value = value;
            deps.composite();
        },

        cancelAdjustment(): void {
            if (!adjustment || adjustment.committing) return;
            adjustment = null;
            deps.endPreview();
            deps.discardStep();
            deps.composite();
        },

        /**
         * Histograms of what the correction edits, from a reduced frame within the selection: the
         * composite below an adjustment layer (narrowed by its mask), or the active raster layer.
         */
        adjustmentHistograms(layerId): ChannelHistograms | null {
            const { width, height } = deps.docSize();
            const view = analysisView(width, height);
            const coverage = selectionCoverage(view, selection(), width, height);

            const layer = layerId
                ? designerStore.state.layers.find((item) => item.id === layerId)
                : designerStore.getActiveLayer();
            if (!layer) return null;

            if (layer.kind !== 'adjustment') {
                const pixels = layer.canvas ? readPixels(drawView(view, layer.canvas)) : null;
                return pixels ? channelHistograms(pixels.data, coverage) : null;
            }

            const target = new OffscreenCanvas(view.outWidth, view.outHeight).getContext('2d');
            if (!target) return null;
            const weights =
                layer.maskEnabled && layer.mask
                    ? multiplyCoverage(coverage, maskCoverage(view, layer.mask))
                    : coverage;
            let histograms: ChannelHistograms | null = null;
            compositeLayers(target, view.outWidth, view.outHeight, {
                source: createViewSource(view),
                pool: createCompositePool(),
                inspect: {
                    layerId: layer.id,
                    onInput: (pixels) => (histograms = channelHistograms(pixels.data, weights))
                }
            });
            return histograms;
        },

        /**
         * Computes the correction at full resolution over the bounds recorded by `beginAdjustment`,
         * padded by [`correctionReach`]. A spatial filter runs off-thread ([`filterOffThread`]);
         * the result is discarded if the layer changed canvas or pixels meanwhile.
         */
        async commitAdjustment(value): Promise<void> {
            const open = adjustment;
            if (!open || open.committing) return;
            const layer = designerStore.state.layers.find((item) => item.id === open.layerId);
            const canvas = layer?.canvas;
            const context = canvas?.getContext('2d', { willReadFrequently: true });
            if (!layer || !canvas || !context) {
                adjustment = null;
                deps.endPreview();
                deps.discardStep();
                deps.composite();
                return;
            }

            const documentSize = deps.docSize();
            const sel = selection();
            const layerArea = { x: 0, y: 0, width: canvas.width, height: canvas.height };
            const target = intersectRect(
                selectionBounds(sel, documentSize.width, documentSize.height),
                layerArea
            );
            if (!target) {
                adjustment = null;
                deps.endPreview();
                deps.composite();
                deps.saveHistory(isFilter(value) ? 'filter' : 'adjustments', {
                    values: { kind: value.kind }
                });
                return;
            }
            const area =
                intersectRect(grownRect(target, correctionReach(value)), layerArea) ?? target;
            const frame = { x: area.x, y: area.y, scale: 1 };
            const read = () => context.getImageData(area.x, area.y, area.width, area.height);
            let pixels = read();
            if (isFilter(value) && canFilterOffThread()) {
                open.committing = true;
                const release = designerStore.beginProcessing();
                const revision = layerPixelRevision(layer.id);
                try {
                    pixels = await filterOffThread(pixels, value, frame, documentSize);
                } catch (error) {
                    logWarning('Filter worker failed, filtering on the main thread', error);
                    pixels = read();
                    applyCorrection(pixels, value, frame, documentSize);
                } finally {
                    release?.();
                }
                if (adjustment !== open) return;
                const current = designerStore.state.layers.find((item) => item.id === layer.id);
                if (current?.canvas !== canvas || layerPixelRevision(layer.id) !== revision) {
                    adjustment = null;
                    deps.endPreview();
                    deps.discardStep();
                    deps.composite();
                    return;
                }
            } else {
                applyCorrection(pixels, value, frame, documentSize);
            }
            adjustment = null;
            deps.endPreview();

            if (!sel) {
                context.putImageData(pixels, area.x, area.y);
            } else {
                const buffer = new OffscreenCanvas(pixels.width, pixels.height);
                try {
                    context2d(buffer).putImageData(pixels, 0, 0);
                    replaceThroughSelection(
                        context,
                        buffer,
                        sel,
                        documentSize.width,
                        documentSize.height,
                        area
                    );
                } catch (error) {
                    deps.discardStep();
                    deps.composite();
                    throw error;
                }
            }
            deps.composite();
            deps.saveHistory(isFilter(value) ? 'filter' : 'adjustments', {
                values: { kind: value.kind }
            });
        },

        /** The merged document center-cropped to a square at `size`, for effect thumbnails. */
        squareThumbnail(size): ImageData | null {
            const main = deps.mainCanvas();
            if (!main || main.width === 0 || main.height === 0) return null;
            const side = Math.min(main.width, main.height);
            const view = new OffscreenCanvas(size, size);
            const ctx = view.getContext('2d', { willReadFrequently: true });
            if (!ctx) return null;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(
                main,
                (main.width - side) / 2,
                (main.height - side) / 2,
                side,
                side,
                0,
                0,
                size,
                size
            );
            return ctx.getImageData(0, 0, size, size);
        },

        selectAll(): void {
            const { width, height } = deps.docSize();
            deps.commitSelection(
                {
                    type: 'rectangle',
                    bounds: { x: 0, y: 0, width, height },
                    feather: 0,
                    antiAlias: true
                },
                'selectAll'
            );
        },

        deselect(): void {
            deps.commitSelection(null, 'deselect');
            designerStore.setSelecting(false);
        },

        invertSelection(): void {
            const sel = selection();
            if (sel) deps.commitSelection({ ...sel, inverted: !sel.inverted }, 'invertSelection');
        }
    };

    return withRecording(ops);
}

/** The menu never combines rotation with a flip, so a flip is not recorded with a rotation. */
function transformCommand(options: {
    quarterTurns?: number;
    flipX?: boolean;
    flipY?: boolean;
}): StepCommand {
    const turns = (((options.quarterTurns ?? 0) % 4) + 4) % 4;
    if (turns !== 0) return { kind: 'rotate', angle: turns * 90, smooth: true };
    return { kind: 'flip', axis: options.flipX ? 'horizontal' : 'vertical' };
}

/**
 * Document commands recorded into an operation, as callers use them. Internal calls bypass the
 * wrapper (a 90° rotation from the rotate dialog goes through `transformDocument`).
 */
function withRecording(ops: DocumentOps): DocumentOps {
    return {
        ...ops,
        transformDocument: (options) =>
            recorded(transformCommand(options), () => ops.transformDocument(options)),
        cropDocument: (rect, angle = 0) =>
            recorded(
                {
                    kind: 'crop',
                    x: rect.x,
                    y: rect.y,
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    angle
                },
                () => ops.cropDocument(rect, angle)
            ),
        rotateDocument: (options) =>
            recorded({ kind: 'rotate', angle: options.angle, smooth: options.smooth }, () =>
                ops.rotateDocument(options)
            ),
        resampleDocument: (options) =>
            recorded(
                {
                    kind: 'imageSize',
                    width: Math.max(1, Math.round(options.width)),
                    height: Math.max(1, Math.round(options.height)),
                    smooth: options.smooth
                },
                () => ops.resampleDocument(options)
            ),
        resizeCanvas: (options) =>
            recorded(
                {
                    kind: 'canvasSize',
                    width: Math.max(1, Math.round(options.width)),
                    height: Math.max(1, Math.round(options.height)),
                    anchorX: options.anchorX,
                    anchorY: options.anchorY
                },
                () => ops.resizeCanvas(options)
            ),
        commitAdjustment: (value) =>
            recorded({ kind: 'correctPixels', correction: value }, () =>
                ops.commitAdjustment(value)
            ),
        selectAll: () => recorded({ kind: 'selectAll' }, ops.selectAll),
        deselect: () => recorded({ kind: 'deselect' }, ops.deselect),
        invertSelection: () => recorded({ kind: 'invertSelection' }, ops.invertSelection)
    };
}
