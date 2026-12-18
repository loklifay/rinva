<script lang="ts">
    import { onDestroy, untrack } from 'svelte';
    import { devicePixelRatio } from 'svelte/reactivity/window';
    import { t } from '#lib/i18n/index.js';
    import { isPixelated } from '#lib/components/viewer/fit.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { paintSamplingTint } from './samplingArea';
    import { channelMatrix } from './channels';
    import type { Rgb } from './colorRange';
    import { documentPick, type DocumentPickRequest } from './documentPick.svelte';
    import { loadOnImageChange } from './imageLoad.svelte';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import type {
        Assistant,
        Point,
        BrushPoint,
        CanvasApi,
        DocumentOrigin,
        PixelRect,
        ProjectDocument,
        SelectionData,
        SelectionMask,
        ToolType
    } from '#lib/types/designer.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { buildDesignerMenu } from './designerContextMenu';
    import { TRANSFORM_SHORTCUT_MODE, buildDesignerMainMenu } from './designerMenus';
    import { whenIdle, type DesignerCommands } from './designerCommands';
    import { getTool, type ToolContext } from './tools';
    import { createDesignerClipboard } from './clipboard.svelte';
    import {
        canvasToMask,
        clipToSelection as clipContextToSelection,
        createSelectionRenderer,
        selectionAlphaCanvas,
        selectionBounds,
        selectionFromMask
    } from './selection';
    import { QUICK_MASK_ID, paintQuickMaskFilm } from './quickMask';
    import { CanvasContextError } from './canvas2d';
    import {
        compositeLayersToMain,
        getCompositeBlobUrl,
        getCompositePng,
        type CompositeDamage
    } from './canvasCompositor';
    import { releaseScratchBuffers } from './scratchBuffers';
    import { logError } from '#lib/services/diagnostics.js';
    import { unionRect } from './pixelRect';
    import {
        fitZoomToContainer,
        loadImageElement,
        releaseImageUrl,
        sameOriginImageUrl
    } from './imageLoader';
    import { destinationRevision } from '#lib/services/tauri/index.js';
    import { createHistoryOps } from './history/historyOps';
    import { bumpAllLayerPixels, bumpLayerPixels } from './pixelRevisions';
    import { withCloneDamage } from './cloneLayers';
    import { documentPrint } from './compositePlan';
    import { createPointerInput, wheelGesture } from './pointerInput';
    import { createDocumentOps } from './documentOps';
    import {
        ASSISTANT_TOOLS,
        AUTO_SCROLL_TOOLS,
        BRUSH_CURSOR_TOOLS,
        PIXEL_TOOLS,
        TOOL_OPTIONS
    } from './toolDefs';
    import { ToolGesture } from './toolGesture';
    import { drawAssistants, drawIsometricGrid, drawPerspectiveGrid } from './assistantChrome';
    import { hasLayerPixels, isVectorLayer } from './vectorLayers';
    import { ensureRasterLayer } from './layerOps.svelte';
    import {
        applyDocTransform,
        clearScreenLayer,
        crispLine,
        fitScreenLayer,
        type ScreenView
    } from './screenLayers';
    import { checkerPattern, drawWrapTiles, type TileBackground } from './wrapAround';
    import { adjustBrush, drawBrushCursor } from './brushCursor';
    import {
        colorHudHex,
        drawColorHud,
        openColorHud,
        pickColorHud,
        type ColorHud
    } from './colorHud';
    import {
        docToScreen,
        dragRotation,
        panByScreen,
        rotatedExtent,
        screenAngle,
        screenToDoc,
        viewCss,
        visibleDocRect,
        type ViewFrame,
        type ViewState
    } from './viewTransform';
    import DesignerRulers from './DesignerRulers.svelte';
    import { chromePalette } from './chromePalette';
    import { analysisView, screenView, type CompositeView } from './compositeView';
    import { HISTOGRAM_SAMPLE_SIDE } from '#lib/services/histogram.js';
    import { createScreenPreview, type LayerOverride } from './screenPreview';
    import { compositeReach } from './corrections';
    import { createGpuPresenter, type GpuPresenter } from './gpu/gpuPresenter';
    import { layerCpuReason } from './gpu/gpuSupport';
    import {
        setLiveStroke as setCompositorLiveStroke,
        withLiveStroke,
        type StrokeSpec,
        type StrokeSurface
    } from './strokeComposite';

    interface Props {
        imageData: string;
        imagePath: string;
        /**
         * The image cannot be replaced: the document is not bound to it, so Save falls back to
         * Save As.
         */
        readOnly?: boolean;
        width: number;
        height: number;
        canvasApi?: CanvasApi;
        /** Mode commands; the canvas context menu invokes them like the main menu does. */
        commands: DesignerCommands;
    }

    let {
        imageData,
        imagePath,
        readOnly = false,
        width,
        height,
        canvasApi = $bindable(),
        commands
    }: Props = $props();

    const pixelated = $derived(
        isPixelated(designerStore.state.zoom * (devicePixelRatio.current ?? 1))
    );

    const uid = $props.id();
    const channelFilterId = `${uid}-channels`;

    /** Applies to on-screen canvases only; flatten, histogram and navigator see all channels. */
    const channelValues = $derived(channelMatrix(designerStore.state.channelVisibility));
    const channelFilter = $derived(channelValues ? `url(#${channelFilterId})` : null);

    let containerRef: HTMLDivElement | undefined = $state();
    let mainCanvas: HTMLCanvasElement | undefined = $state();
    let overlayCanvas: HTMLCanvasElement | undefined = $state();
    let samplingCanvas: HTMLCanvasElement | undefined = $state();
    let quickMaskCanvas: HTMLCanvasElement | undefined = $state();
    let guidesCanvas: HTMLCanvasElement | undefined = $state();
    let chromeCanvas: HTMLCanvasElement | undefined = $state();
    let selectionCanvas: HTMLCanvasElement | undefined = $state();
    let cursorCanvas: HTMLCanvasElement | undefined = $state();
    let screenCanvas: HTMLCanvasElement | undefined = $state();
    let wrapCanvas: HTMLCanvasElement | undefined = $state();

    let mainCtx: CanvasRenderingContext2D | null = $state(null);
    let overlayCtx: CanvasRenderingContext2D | null = $state(null);
    let samplingCtx: CanvasRenderingContext2D | null = $state(null);
    let quickMaskFilmCtx: CanvasRenderingContext2D | null = $state(null);
    let guidesCtx: CanvasRenderingContext2D | null = $state(null);
    let chromeCtx: CanvasRenderingContext2D | null = $state(null);
    let selectionCtx: CanvasRenderingContext2D | null = $state(null);
    let cursorCtx: CanvasRenderingContext2D | null = $state(null);
    let screenCtx: CanvasRenderingContext2D | null = $state(null);

    let isPointerDown = $state(false);
    let isMiddlePanning = $state(false);
    let middlePanStart = { x: 0, y: 0, panX: 0, panY: 0 };
    let canvasWidth = $state(0);
    let canvasHeight = $state(0);

    let compositeRafId: number | null = null;
    let gpuCanvas: HTMLCanvasElement | undefined = $state();
    let gpu: GpuPresenter | null = null;
    /** The last frame was composited on the GPU: its canvas is visible and the main one lags. */
    let gpuShown = $state(false);
    /** Work the main canvas has not composited while the GPU draws the screen (`syncMain`). */
    let mainBehind: { full: boolean; damage: CompositeDamage | null } = {
        full: false,
        damage: null
    };
    /**
     * Adjustment layer being edited in a dialog during GPU preview: everything below it is
     * cached, so a slider tick recomputes only it and the layers above.
     */
    let gpuEditing: string | null = null;
    let pendingFull = false;
    let pendingDamage: CompositeDamage | null = null;
    /**
     * Union of the `markDirty` marks made by tools since the last flatten.
     * `layerIds: null` means the edited layer is unknown.
     */
    let toolDamage: { rect: PixelRect; layerIds: Set<string> | null } | null = null;
    let currentCursor = $state('crosshair');
    /** Last cursor position over the canvas, in CSS pixels; `null` once the cursor leaves. */
    let hoverClient: { x: number; y: number } | null = null;
    let layerView: ScreenView | null = null;

    /**
     * Quick brush adjustment by Alt+right-button drag. The ring stays at the press point; a
     * click without a drag is an ordinary right click and opens the menu.
     */
    interface BrushAdjust {
        startX: number;
        startY: number;
        size: number;
        hardness: number;
        moved: boolean;
    }
    let brushAdjust: BrushAdjust | null = null;
    let colorHud: ColorHud | null = null;
    /**
     * Menu requested during a right-button gesture; opened or dropped on release.
     */
    let deferredContextMenu: MouseEvent | null = null;
    /** The right-button gesture ended; a menu event arriving after release is its tail. */
    let swallowContextMenu = false;
    /** Movement in screen pixels after which a press counts as a drag. */
    const DRAG_THRESHOLD = 3;
    const clipboard = createDesignerClipboard();
    const selectionRenderer = createSelectionRenderer();

    /**
     * Recomposites at most once per frame. Without `damage` the whole document is rebuilt;
     * rectangles damaged within a frame are unioned, and a full rebuild absorbs them.
     */
    function scheduleComposite(damage: CompositeDamage | null = null) {
        if (!damage) {
            pendingFull = true;
            pendingDamage = null;
        } else if (!pendingFull) {
            const spread = withCloneDamage(
                damage,
                designerStore.state.layers,
                canvasWidth,
                canvasHeight
            );
            pendingDamage = pendingDamage
                ? {
                      rect: unionRect(pendingDamage.rect, spread.rect),
                      layerIds: [...new Set([...pendingDamage.layerIds, ...spread.layerIds])]
                  }
                : spread;
        }
        requestFrame();
    }

    /** Waiters for the downscaled copy, which is taken in the same frame after compositing. */
    let thumbnailWaiters: ((thumbnail: OffscreenCanvas | null) => void)[] = [];

    function requestFrame(): void {
        if (compositeRafId !== null) return;
        compositeRafId = requestAnimationFrame(() => {
            compositeRafId = null;
            drawScreen(() => {
                if (!screenPreview.active()) composePending();
                else if (!screenPreview.render()) scheduleComposite();
            });
            paintWrapTiles();
            const waiters = thumbnailWaiters;
            thumbnailWaiters = [];
            if (waiters.length === 0) return;
            const thumbnail = drawThumbnail();
            for (const resolve of waiters) resolve(thumbnail);
        });
    }

    function getThumbnail(): Promise<OffscreenCanvas | null> {
        return new Promise((resolve) => {
            thumbnailWaiters.push(resolve);
            requestFrame();
        });
    }

    /**
     * Copy of the main canvas no larger than the histogram sample size; the histogram is
     * computed from it and reads it one to one.
     */
    function drawThumbnail(): OffscreenCanvas | null {
        if (!mainCanvas || mainCanvas.width === 0 || mainCanvas.height === 0) return null;
        const view = analysisView(mainCanvas.width, mainCanvas.height, HISTOGRAM_SAMPLE_SIDE);
        const fromGpu = gpu?.thumbnail(view.outWidth, view.outHeight);
        if (fromGpu) return fromGpu;
        drawScreen(syncMain);
        if (mainBehind.full) return null;
        const thumbnail = new OffscreenCanvas(view.outWidth, view.outHeight);
        const ctx = thumbnail.getContext('2d');
        if (!ctx) return null;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(mainCanvas, 0, 0, view.outWidth, view.outHeight);
        return thumbnail;
    }

    /**
     * Composites pending work immediately. Adjustment preview leaves the main canvas alone;
     * a full rebuild restores it when the preview ends.
     */
    function composePending(): void {
        if (screenPreview.active() || !mainCtx || !mainCanvas) return;
        if (!pendingFull && !pendingDamage) return;
        const damage = pendingFull ? undefined : (pendingDamage ?? undefined);
        pendingFull = false;
        pendingDamage = null;
        if (!damage) toolDamage = null;
        const editing = gpuEditing ?? undefined;
        if (gpu?.render(canvasWidth, canvasHeight, { damage, editing })) {
            gpuShown = true;
            mainBehind = {
                full: mainBehind.full || !damage,
                damage: damage ? mergeDamage(mainBehind.damage, damage) : null
            };
            return;
        }
        gpuShown = false;
        const behind = mainBehind;
        updateMain(behind.full || !damage ? undefined : mergeDamage(behind.damage, damage));
    }

    /** If it throws, the canvas stays marked as fully out of date. */
    function updateMain(damage: CompositeDamage | undefined): void {
        if (!mainCtx || !mainCanvas) return;
        mainBehind = { full: true, damage: null };
        compositeLayersToMain(mainCtx, mainCanvas, damage);
        mainBehind = { full: false, damage: null };
    }

    /** The screen keeps its last frame without a canvas context. Exports report it instead. */
    function drawScreen(draw: () => void): void {
        try {
            draw();
        } catch (error) {
            if (!(error instanceof CanvasContextError)) throw error;
            logError('Designer frame skipped', error);
        }
    }

    function mergeDamage(into: CompositeDamage | null, damage: CompositeDamage): CompositeDamage {
        if (!into) return damage;
        return {
            rect: unionRect(into.rect, damage.rect),
            layerIds: [...new Set([...into.layerIds, ...damage.layerIds])]
        };
    }

    /**
     * Brings the main canvas up to the latest edit while the GPU draws the screen. The
     * eyedropper, magic wand and other all-layer samplers read it.
     */
    function syncMain(): void {
        if (screenPreview.active()) return;
        const behind = mainBehind;
        if (!behind.full && !behind.damage) return;
        updateMain(behind.full ? undefined : (behind.damage ?? undefined));
    }

    /** Full rebuild without waiting for a frame; it absorbs pending work. */
    function compositeNow(): void {
        pendingFull = true;
        drawScreen(composePending);
        paintWrapTiles();
    }

    /**
     * The document canvas was cleared by a resize, so only a full rebuild is valid.
     */
    function mainCleared(): void {
        pendingFull = true;
        pendingDamage = null;
    }

    /**
     * Quick mask coverage that tools paint into. Rebuilt from the selection only when it changed
     * outside a stroke. Leaving the mode or the document frees it.
     */
    let quickMaskSurface: OffscreenCanvas | null = null;
    let quickMaskSource: { selection: SelectionData | null } | null = null;

    function quickMaskContext(): OffscreenCanvasRenderingContext2D | null {
        if (!designerStore.state.quickMask || canvasWidth === 0 || canvasHeight === 0) {
            quickMaskSurface = null;
            quickMaskSource = null;
            return null;
        }
        const selection = designerStore.state.selection;
        if (
            !quickMaskSurface ||
            quickMaskSurface.width !== canvasWidth ||
            quickMaskSurface.height !== canvasHeight
        ) {
            quickMaskSurface = new OffscreenCanvas(canvasWidth, canvasHeight);
            quickMaskSource = null;
        }
        const ctx = quickMaskSurface.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        if (quickMaskSource?.selection !== selection) {
            ctx.clearRect(0, 0, canvasWidth, canvasHeight);
            if (selection) {
                ctx.drawImage(selectionAlphaCanvas(selection, canvasWidth, canvasHeight), 0, 0);
            }
            quickMaskSource = { selection };
        }
        return ctx;
    }

    /** Quick mask film together with the stroke being drawn on it. */
    function repaintQuickMask(
        rect: PixelRect = { x: 0, y: 0, width: canvasWidth, height: canvasHeight }
    ): void {
        if (!quickMaskFilmCtx) return;
        const surface = quickMaskContext()?.canvas ?? null;
        paintQuickMaskFilm(
            quickMaskFilmCtx,
            selectionPreview ??
                withLiveStroke(
                    QUICK_MASK_ID,
                    'quickMask',
                    surface,
                    canvasWidth,
                    canvasHeight,
                    rect
                ),
            rect
        );
    }

    /**
     * Select and Mask result shown on the quick mask film over the store's selection. Tiles
     * arrive from workers in batches, so the film is redrawn at most once per frame.
     */
    let selectionPreview: OffscreenCanvas | null = null;
    let selectionPreviewShown = $state(false);
    let selectionPreviewDamage: PixelRect | null = null;
    let selectionPreviewFrame = 0;

    function showSelectionPreview(mask: SelectionMask | null, rect?: PixelRect): void {
        cancelAnimationFrame(selectionPreviewFrame);
        selectionPreviewFrame = 0;
        if (!mask) {
            selectionPreview = null;
            selectionPreviewShown = false;
            selectionPreviewDamage = null;
            repaintQuickMask();
            return;
        }
        let area = rect ?? { x: 0, y: 0, width: mask.width, height: mask.height };
        if (selectionPreview?.width !== mask.width || selectionPreview.height !== mask.height) {
            selectionPreview = new OffscreenCanvas(mask.width, mask.height);
            area = { x: 0, y: 0, width: mask.width, height: mask.height };
        }
        const context = selectionPreview.getContext('2d');
        if (!context || area.width <= 0 || area.height <= 0) return;
        const image = context.createImageData(area.width, area.height);
        for (let y = 0; y < area.height; y++) {
            const from = (area.y + y) * mask.width + area.x;
            for (let x = 0; x < area.width; x++) {
                const to = (y * area.width + x) * 4;
                image.data[to] = 255;
                image.data[to + 1] = 255;
                image.data[to + 2] = 255;
                image.data[to + 3] = mask.data[from + x];
            }
        }
        context.putImageData(image, area.x, area.y);
        selectionPreviewShown = true;
        selectionPreviewDamage = unionRect(selectionPreviewDamage, area);
        selectionPreviewFrame = requestAnimationFrame(() => {
            selectionPreviewFrame = 0;
            const damage = selectionPreviewDamage;
            selectionPreviewDamage = null;
            if (damage) repaintQuickMask(damage);
        });
    }

    /** What was painted on the film becomes the selection and a history step. */
    function commitQuickMask(action: string): void {
        const surface = quickMaskContext()?.canvas;
        const coverage = surface && canvasToMask(surface);
        if (!coverage) return;
        designerStore.setSelection(selectionFromMask(coverage, true));
        quickMaskSource = { selection: designerStore.state.selection };
        saveHistoryState(action, { layerIds: [] });
        repaintQuickMask();
    }

    /** Marks an edit for both history and the next flatten. */
    function markDirty(rect: PixelRect, surface?: StrokeSurface): void {
        if (surface === 'quickMask') {
            const left = Math.max(0, Math.floor(rect.x));
            const top = Math.max(0, Math.floor(rect.y));
            const right = Math.min(canvasWidth, Math.ceil(rect.x + rect.width));
            const bottom = Math.min(canvasHeight, Math.ceil(rect.y + rect.height));
            if (right > left && bottom > top) {
                repaintQuickMask({ x: left, y: top, width: right - left, height: bottom - top });
            }
            return;
        }
        historyOps.markDirty(rect, surface);
        const layerId = designerStore.state.activeLayerId;
        if (layerId) bumpLayerPixels(layerId);
        const known = toolDamage === null || toolDamage.layerIds !== null;
        toolDamage = {
            rect: unionRect(toolDamage?.rect ?? null, rect),
            layerIds: known && layerId ? new Set([...(toolDamage?.layerIds ?? []), layerId]) : null
        };
    }

    /**
     * Flatten after a tool edit, limited to what its marks touched. With no marks since the
     * last flatten everything is rebuilt because the change is unknown.
     */
    function compositeToolDamage(): void {
        const damage = toolDamage;
        toolDamage = null;
        if (!damage?.layerIds) {
            compositeUnknown();
            return;
        }
        scheduleComposite({ rect: damage.rect, layerIds: [...damage.layerIds] });
    }

    /**
     * Full rebuild after an edit that may have changed any layer's pixels without a mark. All
     * layer revisions are bumped and the caches above adjustments are recomputed.
     */
    function compositeUnknown(): void {
        bumpAllLayerPixels();
        scheduleComposite();
    }

    let previewCanvas: HTMLCanvasElement | undefined = $state();
    /** Screen-sized copy view while an adjustment dialog is open; `null` otherwise. */
    let previewView = $state<CompositeView | null>(null);

    const screenPreview = createScreenPreview({
        view: (override) => {
            const visible = viewport();
            if (!visible) return null;
            const screenScale = designerStore.state.zoom * window.devicePixelRatio;
            return screenView(
                visible,
                canvasWidth,
                canvasHeight,
                screenScale,
                compositeReach(
                    designerStore.state.layers,
                    Math.min(1, screenScale),
                    override?.correction() ?? null
                )
            );
        },
        show: (view) => (previewView = view),
        target: () => previewCanvas?.getContext('2d') ?? null
    });

    /**
     * A layer the GPU composites itself is shown on the GPU across the whole document;
     * pixel overrides and everything else use the copy of the visible area.
     */
    function beginScreenPreview(
        override: LayerOverride | null = null,
        editing: string | null = null
    ): void {
        const layer = designerStore.state.layers.find((item) => item.id === editing);
        if (!override && layer && gpuShown && !layerCpuReason(layer)) {
            gpuEditing = layer.id;
        } else {
            screenPreview.begin(override, editing);
        }
        scheduleComposite();
    }

    function endScreenPreview(): void {
        if (gpuEditing) {
            gpuEditing = null;
            scheduleComposite();
            return;
        }
        if (!screenPreview.active()) return;
        screenPreview.end();
        compositeUnknown();
    }

    const historyOps = createHistoryOps({
        docSize: () => ({ width: canvasWidth, height: canvasHeight }),
        resizeDoc: (w, h) => resizeDocCanvases(w, h),
        composite: scheduleComposite,
        clearOverlay: () => {
            if (overlayCtx && overlayCanvas) {
                overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
            }
        }
    });
    const saveHistoryState = historyOps.saveHistoryState;

    const documentOps = createDocumentOps({
        docSize: () => ({ width: canvasWidth, height: canvasHeight }),
        mainCanvas: () => {
            syncMain();
            return mainCanvas ?? null;
        },
        mainCtx: () => {
            syncMain();
            return mainCtx;
        },
        resizeDoc: (w, h) => resizeDocCanvases(w, h),
        composite: compositeUnknown,
        markDirty,
        saveHistory: saveHistoryState,
        commitSelection: historyOps.commitSelection,
        discardStep: () => historyOps.discardStep(),
        beginPreview: beginScreenPreview,
        endPreview: endScreenPreview,
        newLayerName: () => $t('layers.layerN', { values: { n: designerStore.nextLayerIndex() } }),
        showSelectionPreview,
        clipboard
    });

    // The active-layer mirror is the "before" side of a history step: refreshed before an edit.
    $effect(() => {
        void designerStore.state.activeLayerId;
        void designerStore.state.layers.length;
        untrack(() => {
            if (toolGesture?.lostLayer) settlePress();
            const tool = getTool(designerStore.state.currentTool);
            const ctx = getToolContext();
            if (tool && ctx) tool.onActiveLayerChange(ctx);
            historyOps.syncMirror();
        });
    });

    $effect(() => {
        if (width > 0 && canvasWidth === 0) canvasWidth = width;
        if (height > 0 && canvasHeight === 0) canvasHeight = height;
    });

    loadOnImageChange(
        () => Boolean(mainCanvas && mainCtx),
        () => imageData,
        () => imagePath,
        loadImage
    );

    function applyImageToCanvases(
        img: HTMLImageElement,
        imageSource: string,
        path: string,
        savePath: string | null
    ) {
        if (!mainCanvas || !mainCtx) {
            releaseImageUrl(imageSource);
            return;
        }

        pointer.invalidate();
        // An SVG without width/height reports 300×150, so the size comes from the backend.
        const isSvg = path.toLowerCase().endsWith('.svg');
        const w = isSvg && width ? width : img.width;
        const h = isSvg && height ? height : img.height;

        canvasWidth = w;
        canvasHeight = h;
        mainCanvas.width = w;
        mainCanvas.height = h;
        mainCleared();

        if (overlayCanvas) {
            overlayCanvas.width = w;
            overlayCanvas.height = h;
        }
        if (samplingCanvas) {
            samplingCanvas.width = w;
            samplingCanvas.height = h;
        }

        mainCtx.drawImage(img, 0, 0, w, h);
        historyOps.reset();
        originalGeneration += 1;
        designerStore.activate(imageSource, w, h, savePath);

        designerStore.initLayers(w, h, img, $t('layers.background'));

        fitView(w, h);
        saveHistoryState('open');
    }

    function viewState(): ViewState {
        return designerStore.view();
    }

    /** View centred in canvas window coordinates, which on-screen layers draw in. */
    function localFrame(): ViewFrame | null {
        const rect = pointer.containerRect();
        if (!rect) return null;
        return { ...viewState(), centerX: rect.width / 2, centerY: rect.height / 2 };
    }

    /** Fits the document to the window, accounting for view rotation, and centres it. */
    function fitView(docWidth: number, docHeight: number): void {
        if (!containerRef) return;
        const extent = rotatedExtent(docWidth, docHeight, viewState().rotation);
        designerStore.setZoom(fitZoomToContainer(containerRef, extent.width, extent.height));
        designerStore.setPan(-docWidth / 2, -docHeight / 2);
    }

    /**
     * Bumped whenever the document is replaced or the canvas goes away: a project original encoded
     * for an earlier document is freed instead of shown.
     */
    let originalGeneration = 0;

    /** Loads a document from a project file; the project itself is the comparison original. */
    function loadProject(document: ProjectDocument, origin: DocumentOrigin) {
        // An image still decoding would replace this document when it finishes.
        imageLoadGeneration += 1;
        pointer.invalidate();
        resizeDocCanvases(document.canvasWidth, document.canvasHeight);
        historyOps.reset();
        designerStore.installDocument(document, origin);
        fitView(document.canvasWidth, document.canvasHeight);

        compositeNow();
        const generation = ++originalGeneration;
        designerStore.setOriginalImage(null);
        getCompositeBlobUrl(mainCanvas, canvasWidth, canvasHeight).then(
            (url) => {
                if (generation === originalGeneration) designerStore.setOriginalImage(url);
                else releaseImageUrl(url);
            },
            (error: unknown) => logError('Project original failed to encode', error)
        );
        saveHistoryState('open');
    }

    /** Visible part of the document in document pixels; the bounding rectangle when rotated. */
    function viewport(): PixelRect | null {
        const frame = localFrame();
        const container = pointer.containerRect();
        if (!frame || !container) return null;
        return visibleDocRect(frame, 0, 0, container.width, container.height);
    }

    /** The document point `-pan` lies under the window centre. */
    function centerOn(x: number, y: number): void {
        designerStore.setPan(-x, -y);
    }

    function zoomToSelection(): void {
        const sel = designerStore.state.selection;
        const container = pointer.containerRect();
        if (!sel || !container) return;

        const bounds = selectionBounds(sel, canvasWidth, canvasHeight);
        if (bounds.width < 1 || bounds.height < 1) return;

        const padding = 40;
        const extent = rotatedExtent(bounds.width, bounds.height, viewState().rotation);
        designerStore.setZoom(
            Math.min(
                (container.width - padding * 2) / extent.width,
                (container.height - padding * 2) / extent.height
            )
        );
        centerOn(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    }

    /**
     * Bumped when a document starts to replace the open one and when the canvas goes away, so an
     * image decoded after that is dropped.
     */
    let imageLoadGeneration = 0;

    /**
     * Creates a document from an image. The file version is taken before its pixels are read, so
     * a race makes Save ask needlessly but never overwrite an unseen change.
     */
    async function loadImage() {
        if (!mainCanvas || !mainCtx) return;

        const generation = ++imageLoadGeneration;
        const path = imagePath;
        const data = imageData;
        const savePath = readOnly ? null : path;
        const opened = savePath
            ? await destinationRevision(savePath).catch(() => undefined)
            : undefined;
        let imageSource: string;
        try {
            imageSource = await sameOriginImageUrl(data, path);
        } catch {
            if (generation === imageLoadGeneration) toast.error($t('designer.loadFailed'));
            return;
        }
        if (generation !== imageLoadGeneration) {
            releaseImageUrl(imageSource);
            return;
        }

        loadImageElement(
            imageSource,
            (img) => {
                if (generation !== imageLoadGeneration) {
                    releaseImageUrl(imageSource);
                    return;
                }
                applyImageToCanvases(img, imageSource, path, savePath);
                if (savePath && opened !== undefined) {
                    designerStore.setFileRevision(savePath, opened);
                }
            },
            () => {
                releaseImageUrl(imageSource);
                if (generation === imageLoadGeneration) toast.error($t('designer.loadFailed'));
            }
        );
    }

    const pointer = createPointerInput({
        container: () => containerRef,
        view: viewState,
        snapToPixels: () => settingsStore.state.designer.snapToPixels,
        snapToGuides: () => settingsStore.state.designer.snapToGrid,
        gridStep: () =>
            settingsStore.state.designer.gridVisible && !settingsStore.state.designer.gridIsometric
                ? settingsStore.state.designer.gridSize
                : 0,
        guides: () => designerStore.state.guides,
        smoothing: () => settingsStore.state.designer.brushSmoothing
    });

    function getCanvasPoint(e: MouseEvent): Point {
        return pointer.canvasPoint(e);
    }

    function getBrushPoint(e: PointerEvent): BrushPoint {
        return pointer.brushPoint(e, BRUSH_CURSOR_TOOLS.has(designerStore.state.currentTool));
    }

    function getHoverPoint(e: MouseEvent): BrushPoint {
        return pointer.hoverPoint(e);
    }

    $effect(() => {
        void designerStore.view();
        pointer.invalidate();
    });

    let viewportWidth = $state(0);
    let viewportHeight = $state(0);

    $effect(() => {
        if (!containerRef) return;
        const el = containerRef;
        const observer = new ResizeObserver(() => {
            viewportWidth = el.clientWidth;
            viewportHeight = el.clientHeight;
            pointer.invalidate();
        });
        observer.observe(el);
        viewportWidth = el.clientWidth;
        viewportHeight = el.clientHeight;
        return () => observer.disconnect();
    });

    /** Fits on-screen layers to the window and view; they do not follow the document. */
    function syncScreenLayers(): void {
        pointer.invalidate();
        const container = pointer.containerRect();
        const frame = localFrame();
        if (!container || !frame) return;

        const dpr = window.devicePixelRatio || 1;
        const view: ScreenView = { frame, dpr };
        layerView = view;

        for (const layer of [guidesCanvas, chromeCanvas, selectionCanvas, cursorCanvas]) {
            if (layer) fitScreenLayer(layer, container.width, container.height, dpr);
        }
        if (chromeCtx) applyDocTransform(chromeCtx, view);
        if (selectionCtx) applyDocTransform(selectionCtx, view);
        if (screenCanvas && screenCtx) {
            fitScreenLayer(screenCanvas, container.width, container.height, dpr);
            screenCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }

        paintGuides();
        paintWrapTiles();
        refreshHover();
        repaintChrome();
        selectionRenderer.redraw();
        paintBrushCursor();
    }

    /** Last hover with no button pressed; `null` when the cursor is outside the canvas. */
    let hoverEvent: PointerEvent | null = null;

    /**
     * A view change without mouse movement puts another document point under the cursor; the
     * lasso rubber band and handle highlight must update without waiting for the next move.
     */
    function refreshHover(): void {
        const event = hoverEvent;
        if (!event || isPointerDown || isMiddlePanning || panHeld || rotateHeld) return;
        if (brushAdjust || colorHud) return;
        const tool = getTool(designerStore.state.currentTool);
        const ctx = getToolContext();
        if (!tool || !ctx) return;
        tool.onHover(getHoverPoint(event), ctx, event);
        restoreCursor();
    }

    $effect(() => {
        void designerStore.view();
        void viewportWidth;
        void viewportHeight;
        void canvasWidth;
        void canvasHeight;
        void chromeCtx;
        untrack(syncScreenLayers);
    });

    $effect(() => {
        void designerStore.state.toolOptions.symmetry;
        untrack(repaintChrome);
    });

    function repaintChrome(): void {
        if (!chromeCtx) return;
        clearScreenLayer(chromeCtx);
        const tool = getTool(designerStore.state.currentTool);
        const ctx = getToolContext();
        if (!tool || !ctx) return;
        chromeCtx.save();
        tool.drawChrome(ctx);
        chromeCtx.restore();
    }

    /**
     * Brush ring drawn by the canvas; it follows the cursor during a stroke and uses the dab
     * parameters.
     */
    function paintBrushCursor(): void {
        if (!cursorCtx) return;
        clearScreenLayer(cursorCtx);
        const view = layerView;
        if (colorHud) {
            if (view) drawColorHud(cursorCtx, colorHud, view.dpr);
            return;
        }
        const type = designerStore.state.currentTool;
        const tool = getTool(type);
        const at = brushAdjust ? { x: brushAdjust.startX, y: brushAdjust.startY } : hoverClient;
        const rect = pointer.containerRect();
        if (!BRUSH_CURSOR_TOOLS.has(type) || !tool || !view || !at || !rect) return;
        if (tool.hidesBrushCursor() || isMiddlePanning || rotateHeld || panHeld) return;
        if (documentPick.request) return;

        const options = designerStore.state.toolOptions;
        const shaped = TOOL_OPTIONS[type].includes('brushShape');
        const x = at.x - rect.left;
        const y = at.y - rect.top;
        const source = tool.cursorSource(screenToDoc(view.frame, { x, y }));
        const toolCtx = source ? getToolContext() : null;
        const sampleImage = toolCtx ? tool.cursorSample(toolCtx) : null;
        drawBrushCursor(
            cursorCtx,
            {
                x,
                y,
                radius: (options.size / 2) * view.frame.zoom,
                angle: screenAngle(view.frame, shaped ? options.brushAngle : 0),
                roundness: shaped ? options.brushRoundness : 100,
                hardness: TOOL_OPTIONS[type].includes('hardness') ? options.hardness : 100,
                source: source ? docToScreen(view.frame, source) : null,
                sample:
                    source && sampleImage
                        ? {
                              image: sampleImage,
                              x: source.x,
                              y: source.y,
                              view: view.frame
                          }
                        : null,
                label: brushAdjust ? brushAdjustLabel(type) : null
            },
            view.dpr
        );
    }

    function brushAdjustLabel(type: ToolType): string {
        const options = designerStore.state.toolOptions;
        const size = `${$t('designer.options.size')} ${options.size} px`;
        if (!TOOL_OPTIONS[type].includes('hardness')) return size;
        return `${size} · ${$t('designer.options.hardness')} ${options.hardness} %`;
    }

    /**
     * Alt+right button adjusts the brush; Alt+Shift+right button picks a colour at the cursor.
     * Both apply only to tools with a brush ring; for others Alt+right button is a plain click.
     */
    function beginRightGesture(e: PointerEvent): boolean {
        const type = designerStore.state.currentTool;
        const rect = pointer.containerRect();
        if (!BRUSH_CURSOR_TOOLS.has(type) || !rect) return false;

        if (e.shiftKey) {
            colorHud = openColorHud(
                e.clientX - rect.left,
                e.clientY - rect.top,
                designerStore.state.foregroundColor
            );
            currentCursor = 'crosshair';
        } else {
            if (!TOOL_OPTIONS[type].includes('size')) return false;
            const options = designerStore.state.toolOptions;
            brushAdjust = {
                startX: e.clientX,
                startY: e.clientY,
                size: options.size,
                hardness: options.hardness,
                moved: false
            };
        }
        e.preventDefault();
        paintBrushCursor();
        return true;
    }

    function moveRightGesture(e: PointerEvent): void {
        const rect = pointer.containerRect();
        if (colorHud && rect) {
            colorHud = pickColorHud(colorHud, e.clientX - rect.left, e.clientY - rect.top);
        } else if (brushAdjust) {
            const dx = e.clientX - brushAdjust.startX;
            const dy = e.clientY - brushAdjust.startY;
            if (!brushAdjust.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
            brushAdjust.moved = true;
            const next = adjustBrush(brushAdjust, dx, dy, designerStore.state.zoom);
            const hasHardness = TOOL_OPTIONS[designerStore.state.currentTool].includes('hardness');
            designerStore.setToolOptions(hasHardness ? next : { size: next.size });
        }
        paintBrushCursor();
    }

    /** `apply: false` means the gesture was aborted and the colour is unchanged. */
    function finishRightGesture(apply: boolean): void {
        const click = brushAdjust !== null && !brushAdjust.moved;
        if (colorHud && apply) {
            const color = colorHudHex(colorHud);
            if (color !== colorHud.initial) designerStore.setForegroundColor(color);
        }
        colorHud = null;
        brushAdjust = null;
        const tool = getTool(designerStore.state.currentTool);
        if (tool) currentCursor = tool.getCursor();

        const deferred = deferredContextMenu;
        deferredContextMenu = null;
        if (click) {
            if (deferred) openCanvasMenu(deferred);
        } else if (!deferred) {
            swallowContextMenu = true;
        }
        paintBrushCursor();
    }

    $effect(() => {
        const options = designerStore.state.toolOptions;
        void options.size;
        void options.hardness;
        void options.brushAngle;
        void options.brushRoundness;
        void options.stampSource;
        void designerStore.state.currentTool;
        untrack(paintBrushCursor);
    });

    /** All pen samples since the last frame; a fast stroke degrades to a polyline without them. */
    function coalescedSteps(e: PointerEvent): PointerEvent[] {
        const steps = e.getCoalescedEvents?.();
        return steps && steps.length > 0 ? steps : [e];
    }

    function clipToSelection(
        target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
    ): boolean {
        return clipContextToSelection(
            target,
            designerStore.state.selection,
            canvasWidth,
            canvasHeight
        );
    }

    function getToolContext(): ToolContext | null {
        if (!mainCtx || !overlayCtx || !chromeCtx || !selectionCtx || !samplingCtx) return null;
        const composite = mainCtx;
        const activeLayer = designerStore.getActiveLayer();
        const activeLayerCtx = activeLayer?.canvas?.getContext('2d') ?? null;

        return {
            mainCtx,
            overlayCtx,
            chromeCtx,
            repaintChrome,
            refreshCursor: restoreCursor,
            selectionCtx,
            samplingCtx,
            screenCtx,
            canvasWidth,
            canvasHeight,
            canvasApi,
            activeLayerCtx,
            sampleCtx: () => {
                if (designerStore.state.toolOptions.sampleAllLayers || !activeLayerCtx) {
                    syncMain();
                    return composite;
                }
                return activeLayerCtx;
            },
            compositeToMain: compositeToolDamage,
            clipToSelection,
            docToScreen: pointer.docToScreen,
            screenToDoc: pointer.screenToDoc,
            markDirty,
            setLiveStroke,
            quickMaskCtx: quickMaskContext(),
            commitQuickMask
        };
    }

    /**
     * The overlay is hidden while the flatten shows the stroke.
     */
    function setLiveStroke(spec: StrokeSpec | null): void {
        setCompositorLiveStroke(spec, overlayCanvas ?? null);
        if (overlayCanvas) overlayCanvas.style.visibility = spec ? 'hidden' : '';
        if (!spec && designerStore.state.quickMask) repaintQuickMask();
    }

    $effect(() => {
        void designerStore.state.toolOptions;
        untrack(() => {
            const tool = getTool(designerStore.state.currentTool);
            const ctx = getToolContext();
            if (tool && ctx) tool.onOptionsChange(ctx);
        });
    });

    let previousToolType: string | null = null;

    $effect(() => {
        const currentType = designerStore.state.currentTool;

        if (previousToolType && previousToolType !== currentType) {
            untrack(settlePress);
            const prevTool = getTool(previousToolType as ToolType);
            const ctx = getToolContext();
            if (prevTool && ctx) prevTool.onDeactivate(ctx);
        }

        if (currentType !== previousToolType) {
            const newTool = getTool(currentType);
            const ctx = getToolContext();
            if (newTool && ctx) newTool.onActivate(ctx);
            if (newTool) currentCursor = newTool.getCursor();
            untrack(repaintChrome);
        }

        previousToolType = currentType;
    });

    let draggingGuideId: string | null = null;
    /** Guide position before the drag; a click without movement is not a history step. */
    let draggingGuideFrom = 0;

    /** Nearest guide under the cursor; the threshold is in screen pixels. */
    function guideUnderCursor(point: Point): string | null {
        if (!designerStore.state.guidesVisible) return null;
        const reach = 4 / Math.max(0.01, designerStore.state.zoom);
        for (const guide of designerStore.state.guides) {
            const distance =
                guide.orientation === 'horizontal'
                    ? Math.abs(point.y - guide.position)
                    : Math.abs(point.x - guide.position);
            if (distance <= reach) return guide.id;
        }
        return null;
    }

    /**
     * Until this pointer is released, presses and moves of others, such as a palm next to the pen,
     * are ignored.
     */
    let pressPointerId: number | null = null;

    function isForeignPointer(e: PointerEvent): boolean {
        return pressPointerId !== null && e.pointerId !== pressPointerId;
    }

    function handlePointerDown(e: PointerEvent) {
        if (isForeignPointer(e)) return;
        pressPointerId = e.pointerId;
        // Without capture, `pointerleave` at the window edge splits a stroke into two steps.
        containerRef?.setPointerCapture(e.pointerId);
        lastPointerEvent = e;
        swallowContextMenu = false;

        if (e.button === 2 && e.altKey && !isPointerDown && beginRightGesture(e)) return;

        if (e.button === 0 && rotateHeld) {
            const frame = pointer.frame();
            if (!frame) return;
            e.preventDefault();
            rotateUsed = true;
            rotateDrag = {
                start: designerStore.state.rotation,
                center: { x: frame.centerX, y: frame.centerY },
                from: { x: e.clientX, y: e.clientY }
            };
            currentCursor = 'grabbing';
            return;
        }

        if (e.button === 1 || (e.button === 0 && panHeld)) {
            e.preventDefault();
            isMiddlePanning = true;
            middlePanStart = {
                x: e.clientX,
                y: e.clientY,
                panX: designerStore.state.panX,
                panY: designerStore.state.panY
            };
            currentCursor = 'grabbing';
            return;
        }
        if (e.button !== 0) return;
        e.preventDefault();
        if (documentPick.request) {
            const at = getBrushPoint(e);
            pickDrag = documentPick.press(() => documentOps.correctionSample(null, at), e);
            return;
        }
        isPointerDown = true;
        pointer.resetStroke();
        const point = getBrushPoint(e);

        // Guides take the press before the tool.
        if (designerStore.state.currentTool === 'move') {
            const guideId = guideUnderCursor(point);
            if (guideId) {
                draggingGuideId = guideId;
                draggingGuideFrom =
                    designerStore.state.guides.find((g) => g.id === guideId)?.position ?? 0;
                return;
            }
        }

        const activeLayer = designerStore.getActiveLayer();
        const tool = getTool(designerStore.state.currentTool);
        if (
            PIXEL_TOOLS.has(designerStore.state.currentTool) &&
            isVectorLayer(activeLayer) &&
            tool?.editsLayerPixels()
        ) {
            isPointerDown = false;
            pressPointerId = null;
            containerRef?.releasePointerCapture(e.pointerId);
            void ensureRasterLayer(activeLayer, saveHistoryState).then((rasterized) => {
                if (rasterized) scheduleComposite();
            });
            return;
        }

        if (tool && getToolContext()) {
            toolGesture = new ToolGesture(tool, getToolContext, strokeAssistants(e));
            toolGesture.begin(point, e);
        }
        paintBrushCursor();
    }

    /** Sample request that received the press, pending until the button is released. */
    let pickDrag: DocumentPickRequest | null = null;

    let toolGesture: ToolGesture | null = null;

    /**
     * Assistants the stroke starting at press `e` snaps to. Empty when the tool is not a brush,
     * snapping is off, assistants are hidden or Ctrl is held; the stroke then ignores assistants.
     */
    function strokeAssistants(e: PointerEvent): Assistant[] {
        const state = designerStore.state;
        const off =
            e.ctrlKey ||
            !settingsStore.state.designer.snapToAssistants ||
            !state.assistantsVisible ||
            !ASSISTANT_TOOLS.has(state.currentTool);
        return off ? [] : state.assistants;
    }

    function updateBrushCursor(e: MouseEvent) {
        hoverClient = { x: e.clientX, y: e.clientY };
        paintBrushCursor();
    }

    let cursorRafId: number | null = null;
    let cursorPoint: Point | null = null;

    /**
     * Cursor position for the status bar and Info panel, at most once per frame. The size of
     * what the tool is dragging is reported in the same frame.
     */
    function reportCursor(point: Point | null) {
        cursorPoint = point;
        if (cursorRafId !== null) return;
        cursorRafId = requestAnimationFrame(() => {
            cursorRafId = null;
            const at = cursorPoint;
            const inside =
                at && at.x >= 0 && at.y >= 0 && at.x < canvasWidth && at.y < canvasHeight;
            designerStore.setCursor(
                inside && at ? { x: Math.floor(at.x), y: Math.floor(at.y) } : null
            );
            designerStore.setToolMeasure(
                getTool(designerStore.state.currentTool)?.measure() ?? null
            );
        });
    }

    /** Pixel under a document point, from the same source tools sample. */
    function samplePixel(point: Point): Uint8ClampedArray | null {
        const x = Math.floor(point.x);
        const y = Math.floor(point.y);
        if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) return null;
        const allLayers =
            designerStore.state.toolOptions.sampleAllLayers ||
            !designerStore.getActiveLayer()?.canvas;
        const fromGpu = allLayers ? gpu?.pixel(x, y) : null;
        if (fromGpu) return fromGpu;
        return getToolContext()?.sampleCtx().getImageData(x, y, 1, 1).data ?? null;
    }

    /**
     * The sampling window floats above everything, so the canvas is found beneath it in the
     * element stack; a point over a panel or ruler yields no sample.
     */
    function documentPointUnderDialog(clientX: number, clientY: number): Point | null {
        const hit = document
            .elementsFromPoint(clientX, clientY)
            .find((element) => !element.closest('[role="dialog"]'));
        if (!hit || !containerRef?.contains(hit) || hit.closest('.ruler')) return null;
        return pointer.screenToDoc(clientX, clientY);
    }

    function colorRangeSampleAt(clientX: number, clientY: number): Rgb | null {
        const at = documentPointUnderDialog(clientX, clientY);
        return at ? documentOps.colorRangeSample(at) : null;
    }

    function correctionSampleAt(
        layerId: string | null,
        clientX: number,
        clientY: number
    ): Rgb | null {
        const at = documentPointUnderDialog(clientX, clientY);
        return at ? documentOps.correctionSample(layerId, at) : null;
    }

    function handlePointerMove(e: PointerEvent) {
        if (isForeignPointer(e)) return;
        if (rotateDrag) {
            designerStore.setRotation(
                dragRotation(
                    rotateDrag.start,
                    rotateDrag.center,
                    rotateDrag.from,
                    { x: e.clientX, y: e.clientY },
                    e.shiftKey ? ROTATION_SNAP : null
                )
            );
            return;
        }
        if (rotateHeld) {
            reportCursor(getHoverPoint(e));
            return;
        }

        if (isMiddlePanning) {
            const pan = panByScreen(
                { ...viewState(), panX: middlePanStart.panX, panY: middlePanStart.panY },
                e.clientX - middlePanStart.x,
                e.clientY - middlePanStart.y
            );
            designerStore.setPan(pan.panX, pan.panY);
            return;
        }
        if (brushAdjust || colorHud) {
            moveRightGesture(e);
            return;
        }
        if (panHeld && !isPointerDown) {
            reportCursor(getHoverPoint(e));
            return;
        }

        const point = getHoverPoint(e);
        if (pickDrag) {
            reportCursor(point);
            pickDrag.drag?.(() => documentOps.correctionSample(null, point), e);
            return;
        }
        const ctx = getToolContext();
        const tool = getTool(designerStore.state.currentTool);
        updateBrushCursor(e);
        reportCursor(point);

        if (draggingGuideId) {
            const guide = designerStore.state.guides.find((g) => g.id === draggingGuideId);
            if (guide) {
                const position = guide.orientation === 'horizontal' ? point.y : point.x;
                designerStore.updateGuidePosition(draggingGuideId, Math.round(position));
            }
            return;
        }

        if (!isPointerDown && designerStore.state.currentTool === 'move') {
            const hovered = guideUnderCursor(point);
            if (hovered) {
                const guide = designerStore.state.guides.find((g) => g.id === hovered);
                currentCursor = guide?.orientation === 'horizontal' ? 'ns-resize' : 'ew-resize';
                return;
            }
        }

        if (!isPointerDown) {
            hoverEvent = e;
            if (documentPick.request) {
                currentCursor = documentPick.request.cursor;
                return;
            }
            if (tool && ctx) {
                tool.onHover(point, ctx, e);
                currentCursor = tool.getCursor();
                if (tool.autoScrollsOnHover()) {
                    lastPointerEvent = e;
                    if (autoScrollDelta(e)) startAutoScroll();
                }
            }
            return;
        }

        lastPointerEvent = e;
        if (AUTO_SCROLL_TOOLS.has(designerStore.state.currentTool) && autoScrollDelta(e)) {
            startAutoScroll();
        }

        if (tool && ctx) {
            for (const step of coalescedSteps(e)) {
                toolGesture?.move(getBrushPoint(step), step);
            }
            currentCursor = tool.getCursor();
        }
    }

    function handleDblClick(e: MouseEvent) {
        const point = getHoverPoint(e);
        const ctx = getToolContext();
        const tool = getTool(designerStore.state.currentTool);
        if (tool && ctx) tool.onDblClick(point, ctx, e);
    }

    function handlePointerUp(e: PointerEvent) {
        if (!isForeignPointer(e)) endPress(e);
    }

    /** Capture lost without a release. The event has no usable position, so the last one counts. */
    function handlePointerLost(e: PointerEvent) {
        if (e.pointerId === pressPointerId) endPress(lastPointerEvent ?? e);
    }

    /** Ends a tool press or guide drag where it is, as a release would. */
    function settlePress(): void {
        if (isPointerDown && lastPointerEvent) endPress(lastPointerEvent);
    }

    function currentTool() {
        return getTool(designerStore.state.currentTool);
    }

    /** Returns `false` if the tool still holds layer pixels, for example after a failed scale. */
    async function settleEdits(): Promise<boolean> {
        settlePress();
        const tool = currentTool();
        const ctx = getToolContext();
        if (tool && ctx) await tool.settle(ctx);
        return !tool?.holdsLayerPixels();
    }

    function endPress(e: PointerEvent): void {
        pressPointerId = null;
        stopAutoScroll();
        hoverEvent = e;
        if (brushAdjust || colorHud) {
            hoverClient = { x: e.clientX, y: e.clientY };
            finishRightGesture(true);
            return;
        }
        if (rotateDrag) {
            rotateDrag = null;
            restoreCursor();
            return;
        }
        if (pickDrag) {
            documentPick.release(pickDrag);
            pickDrag = null;
            return;
        }
        if (!isPointerDown && !isMiddlePanning) return;

        if (draggingGuideId) {
            const guide = designerStore.state.guides.find((g) => g.id === draggingGuideId);
            const point = getHoverPoint(e);
            const outside =
                guide &&
                (guide.orientation === 'horizontal'
                    ? point.y < 0 || point.y > canvasHeight
                    : point.x < 0 || point.x > canvasWidth);
            if (outside) {
                designerStore.removeGuide(draggingGuideId);
                saveHistoryState('guideDelete', { layerIds: [] });
            } else if (guide && guide.position !== draggingGuideFrom) {
                saveHistoryState('guideMove', { layerIds: [] });
            }
            draggingGuideId = null;
            isPointerDown = false;
            return;
        }

        if (isMiddlePanning) {
            isMiddlePanning = false;
            restoreCursor();
            return;
        }
        isPointerDown = false;
        const gesture = toolGesture;
        toolGesture = null;
        if (gesture) {
            const tail = BRUSH_CURSOR_TOOLS.has(gesture.tool.type) ? pointer.catchUp(e) : null;
            if (tail && !gesture.lostLayer) gesture.move(tail, e);
            gesture.end(tail ?? getBrushPoint(e), e);
        }
        paintBrushCursor();
        reportCursor(getHoverPoint(e));
    }

    function handlePointerLeave() {
        // The pointer is captured, so a stroke continues past the edge and ends in `pointerup`.
        if (isPointerDown || brushAdjust || colorHud) return;

        stopAutoScroll();
        hoverEvent = null;
        hoverClient = null;
        paintBrushCursor();
        reportCursor(null);
    }

    function handleContextMenu(e: MouseEvent) {
        e.preventDefault();
        if (brushAdjust || colorHud) {
            deferredContextMenu = e;
            return;
        }
        if (swallowContextMenu) {
            swallowContextMenu = false;
            return;
        }
        openCanvasMenu(e);
    }

    function openCanvasMenu(e: MouseEvent) {
        const point = getCanvasPoint(e);
        const onCanvas =
            point.x >= 0 && point.x <= canvasWidth && point.y >= 0 && point.y <= canvasHeight;

        contextMenuStore.open(
            e.clientX,
            e.clientY,
            buildDesignerMenu(onCanvas ? 'canvas' : 'empty', {
                onUndo: commands.onUndo,
                onRedo: commands.onRedo,
                onCut: commands.onCut,
                onCopy: commands.onCopy,
                onCopyMerged: commands.onCopyMerged,
                onPaste: commands.onPaste,
                onSelectAll: commands.onSelectAll,
                onDeselect: commands.onDeselect,
                onInvertSelection: commands.onInvertSelection,
                onCopyToLayer: commands.onCopyToLayer,
                onCutToLayer: commands.onCutToLayer,
                onFill: commands.onFill,
                onStroke: commands.onStroke,
                onDelete: commands.onDelete,
                onCrop: whenIdle(() => designerStore.setTool('crop')),
                onTransform: () => commands.onTransform(TRANSFORM_SHORTCUT_MODE),
                hasSelection: designerStore.state.selection !== null,
                hasActiveLayer: designerStore.getActiveLayer() !== null,
                activeLayerHasPixels: hasLayerPixels(designerStore.getActiveLayer()),
                canUndo: designerStore.canUndo,
                canRedo: designerStore.canRedo
            }).concat({ type: 'divider' }, buildDesignerMainMenu(commands)),
            'designer-canvas'
        );
    }

    function resizeDocCanvases(w: number, h: number) {
        canvasWidth = w;
        canvasHeight = h;
        if (mainCanvas) {
            mainCanvas.width = w;
            mainCanvas.height = h;
            mainCleared();
        }
        if (gpuCanvas) {
            gpuCanvas.width = w;
            gpuCanvas.height = h;
        }
        if (overlayCanvas) {
            overlayCanvas.width = w;
            overlayCanvas.height = h;
        }
        if (samplingCanvas) {
            samplingCanvas.width = w;
            samplingCanvas.height = h;
        }
        designerStore.setCanvasSize(w, h);
    }

    /**
     * Losing focus mid-gesture (Alt+Tab) ends it like `pointerup`.
     */
    function handleWindowBlur() {
        if (brushAdjust || colorHud) finishRightGesture(false);
        const last = lastPointerEvent;
        if ((isPointerDown || isMiddlePanning || rotateDrag) && last) endPress(last);
        pressPointerId = null;
        stopAutoScroll();
        const tool = getTool(designerStore.state.currentTool);
        const ctx = getToolContext();
        if (tool && ctx) tool.onFocusLost(ctx);
    }

    /** View rotation step with Shift, in degrees. */
    const ROTATION_SNAP = 15;

    /**
     * Spring-loaded view rotation. `rotateUsed` tells a drag from a plain press; a plain
     * press passes the key to its second binding, tool selection.
     */
    let rotateHeld = false;
    let rotateUsed = false;
    let rotateDrag: { start: number; center: Point; from: Point } | null = null;

    /** Space held: the left button pans the view like the middle one; the tool does not change. */
    let panHeld = false;

    function restoreCursor(): void {
        if (rotateHeld) {
            currentCursor = rotateDrag ? 'grabbing' : 'grab';
            return;
        }
        if (panHeld || isMiddlePanning) {
            currentCursor = isMiddlePanning ? 'grabbing' : 'grab';
            return;
        }
        const tool = getTool(designerStore.state.currentTool);
        currentCursor = documentPick.request?.cursor ?? (tool ? tool.getCursor() : 'crosshair');
    }

    $effect(() => {
        void documentPick.request;
        untrack(restoreCursor);
    });

    $effect(() => {
        void designerStore.state.currentTool;
        untrack(() => documentPick.clear());
    });

    function beginViewRotationHold(): void {
        if (rotateHeld) return;
        rotateHeld = true;
        rotateUsed = false;
        restoreCursor();
        paintBrushCursor();
    }

    function endViewRotationHold(): boolean {
        const used = rotateUsed;
        rotateHeld = false;
        rotateUsed = false;
        restoreCursor();
        paintBrushCursor();
        return used;
    }

    function beginPanHold(): void {
        if (panHeld) return;
        panHeld = true;
        restoreCursor();
        paintBrushCursor();
    }

    function endPanHold(): void {
        panHeld = false;
        restoreCursor();
        paintBrushCursor();
    }

    function cancelViewRotation(): boolean {
        if (!rotateHeld && !rotateDrag) return false;
        rotateDrag = null;
        rotateUsed = true;
        designerStore.setRotation(0);
        restoreCursor();
        return true;
    }

    let autoScrollRafId: number | null = null;
    let lastPointerEvent: PointerEvent | null = null;

    /** Width of the strip at the window edge where the cursor scrolls the canvas. */
    const AUTO_SCROLL_EDGE = 40;
    const AUTO_SCROLL_SPEED = 8;

    /** Pan per frame for a cursor at this point; `null` when the cursor is not near an edge. */
    function autoScrollDelta(e: MouseEvent): { dx: number; dy: number } | null {
        const rect = pointer.containerRect();
        if (!rect) return null;
        let dx = 0;
        let dy = 0;
        if (e.clientX - rect.left < AUTO_SCROLL_EDGE) dx = AUTO_SCROLL_SPEED;
        else if (rect.right - e.clientX < AUTO_SCROLL_EDGE) dx = -AUTO_SCROLL_SPEED;
        if (e.clientY - rect.top < AUTO_SCROLL_EDGE) dy = AUTO_SCROLL_SPEED;
        else if (rect.bottom - e.clientY < AUTO_SCROLL_EDGE) dy = -AUTO_SCROLL_SPEED;
        return dx !== 0 || dy !== 0 ? { dx, dy } : null;
    }

    /**
     * Edge scrolling. With a button pressed it lasts until release; without one, while the tool
     * requests it and the cursor is at the edge, so the canvas does not slide from under it.
     */
    function startAutoScroll() {
        if (autoScrollRafId !== null) return;

        function tick() {
            autoScrollRafId = null;
            const event = lastPointerEvent;
            const tool = getTool(designerStore.state.currentTool);
            const ctx = getToolContext();
            if (!event || !tool || !ctx) return;
            const hovering = !isPointerDown;
            if (hovering && (!tool.autoScrollsOnHover() || panHeld || rotateHeld)) return;

            const delta = autoScrollDelta(event);
            if (delta) {
                const pan = panByScreen(viewState(), delta.dx, delta.dy);
                designerStore.setPan(pan.panX, pan.panY);
                if (hovering) tool.onHover(getHoverPoint(event), ctx, event);
                else toolGesture?.move(getBrushPoint(event), event);
            } else if (hovering) {
                return;
            }
            autoScrollRafId = requestAnimationFrame(tick);
        }
        autoScrollRafId = requestAnimationFrame(tick);
    }

    function stopAutoScroll() {
        if (autoScrollRafId !== null) {
            cancelAnimationFrame(autoScrollRafId);
            autoScrollRafId = null;
        }
        lastPointerEvent = null;
    }

    const WHEEL_PAN = 0.5;

    function handleWheel(e: WheelEvent) {
        e.preventDefault();

        const tool = getTool(designerStore.state.currentTool);
        const ctx = getToolContext();
        if (tool && ctx && tool.onWheel(e, ctx)) return;

        const gesture = wheelGesture(e, settingsStore.state.designer.ctrlWheelZoom);
        if (gesture === 'zoom') {
            const factor = 1 - e.deltaY * 0.002 * settingsStore.state.designer.zoomSpeed;
            designerStore.zoomAt(
                pointer.canvasPoint(e),
                designerStore.state.zoom * Math.max(0.5, Math.min(2, factor))
            );
        } else if (gesture === 'horizontal') {
            const amount = e.deltaX || e.deltaY;
            const pan = panByScreen(viewState(), -amount * WHEEL_PAN, 0);
            designerStore.setPan(pan.panX, pan.panY);
        } else {
            const pan = panByScreen(
                viewState(),
                -(e.deltaX || 0) * WHEEL_PAN,
                -e.deltaY * WHEEL_PAN
            );
            designerStore.setPan(pan.panX, pan.panY);
        }
    }

    $effect(() => {
        if (mainCanvas) mainCtx = mainCanvas.getContext('2d');
        if (overlayCanvas) overlayCtx = overlayCanvas.getContext('2d');
        if (samplingCanvas) samplingCtx = samplingCanvas.getContext('2d');
        if (quickMaskCanvas) quickMaskFilmCtx = quickMaskCanvas.getContext('2d');
        if (guidesCanvas) guidesCtx = guidesCanvas.getContext('2d');
        if (chromeCanvas) chromeCtx = chromeCanvas.getContext('2d');
        if (selectionCanvas) selectionCtx = selectionCanvas.getContext('2d');
        if (cursorCanvas) cursorCtx = cursorCanvas.getContext('2d');
        if (screenCanvas) screenCtx = screenCanvas.getContext('2d');

        untrack(() => {
            canvasApi = {
                getCanvasBlobUrl: () => getCompositeBlobUrl(mainCanvas, canvasWidth, canvasHeight),
                getThumbnail,
                getCanvasPng: (size) =>
                    getCompositePng(mainCanvas, canvasWidth, canvasHeight, size),
                applyHistoryTransition(from: number, to: number): void {
                    historyOps.applyTransition(from, to);
                },
                samplePixel,
                captureHistorySnapshot: historyOps.captureSnapshot,
                restoreHistorySnapshot: historyOps.restoreSnapshot,
                historySourcePixels: (layerId) =>
                    historyOps.sourcePixels(designerStore.state.historySource, layerId),
                markDirty,
                discardStep: () => historyOps.discardStep(),
                saveHistoryState,
                commitSelection: historyOps.commitSelection,
                copySelection: documentOps.copySelection,
                pasteClipboard: (placement) => void documentOps.pasteClipboard(placement),
                placeImage: documentOps.placeImage,
                cutSelection: documentOps.cutSelection,
                deleteSelection: documentOps.deleteSelection,
                layerViaCopy: documentOps.layerViaCopy,
                layerViaCut: documentOps.layerViaCut,
                invertColors: documentOps.invertColors,
                strokeSelection: documentOps.strokeSelection,
                copyMerged: documentOps.copyMerged,
                snapshotDocument: documentOps.snapshotDocument,
                fitToWindow: () => fitView(canvasWidth, canvasHeight),
                viewport,
                centerOn,
                zoomToSelection,
                beginViewRotationHold,
                endViewRotationHold,
                cancelViewRotation,
                beginPanHold,
                endPanHold,
                transformDocument: documentOps.transformDocument,
                cropDocument: documentOps.cropDocument,
                perspectiveCropDocument: documentOps.perspectiveCropDocument,
                resampleDocument: documentOps.resampleDocument,
                rotateDocument: documentOps.rotateDocument,
                loadProject,
                selectionFromPath: documentOps.selectionFromPath,
                strokePath: documentOps.strokePath,
                fillPath: documentOps.fillPath,
                modifySelection: documentOps.modifySelection,
                selectObject: documentOps.selectObject,
                saveSelection: documentOps.saveSelection,
                loadSelection: documentOps.loadSelection,
                invertLayerMask: documentOps.invertLayerMask,
                applyLayerMask: documentOps.applyLayerMask,
                selectLayerMask: documentOps.selectLayerMask,
                toggleQuickMask: documentOps.toggleQuickMask,
                colorRangePixels: documentOps.colorRangePixels,
                colorRangeSampleAt,
                correctionSampleAt,
                applyColorRange: documentOps.applyColorRange,
                beginRefineEdge: documentOps.beginRefineEdge,
                previewRefineEdge: documentOps.previewRefineEdge,
                cancelRefineEdge: documentOps.cancelRefineEdge,
                applyRefineEdge: documentOps.applyRefineEdge,
                beginAdjustment: documentOps.beginAdjustment,
                previewAdjustment: documentOps.previewAdjustment,
                cancelAdjustment: documentOps.cancelAdjustment,
                commitAdjustment: documentOps.commitAdjustment,
                adjustmentHistograms: documentOps.adjustmentHistograms,
                beginScreenPreview: (editing) => beginScreenPreview(null, editing ?? null),
                endScreenPreview,
                squareThumbnail: documentOps.squareThumbnail,
                resizeCanvas: documentOps.resizeCanvas,
                selectAll: documentOps.selectAll,
                deselect: documentOps.deselect,
                invertSelection: documentOps.invertSelection,
                getToolContext: () => getToolContext(),
                settlePress,
                settleEdits,
                editInProgress: () => isPointerDown || (currentTool()?.holdsLayerPixels() ?? false),
                compositeContext: () => {
                    composePending();
                    syncMain();
                    return mainCtx;
                }
            };
        });

        window.addEventListener('blur', handleWindowBlur);

        return () => {
            selectionRenderer.stop();
            documentOps.cancelRefineEdge();
            window.removeEventListener('blur', handleWindowBlur);
            const tool = getTool(designerStore.state.currentTool);
            const ctx = getToolContext();
            if (tool && ctx) tool.onDeactivate(ctx);
        };
    });

    /** Frames are cancelled with the canvas. */
    onDestroy(() => {
        if (compositeRafId !== null) cancelAnimationFrame(compositeRafId);
        compositeRafId = null;
        if (cursorRafId !== null) cancelAnimationFrame(cursorRafId);
        cursorRafId = null;
        const waiters = thumbnailWaiters;
        thumbnailWaiters = [];
        for (const resolve of waiters) resolve(null);
        stopAutoScroll();
        gpu?.destroy();
        gpu = null;
        originalGeneration += 1;
        imageLoadGeneration += 1;
        releaseScratchBuffers();
    });

    $effect(() => {
        if (!gpuCanvas || gpu) return;
        gpu = createGpuPresenter(gpuCanvas, {
            onLost: () => {
                gpuShown = false;
                scheduleComposite();
            },
            onRestored: () => scheduleComposite()
        });
        gpu.setEnabled(untrack(() => settingsStore.state.designer.gpuAcceleration));
        gpu.setMemoryLimit(untrack(() => settingsStore.state.designer.gpuMemoryLimitMb));
    });

    $effect(() => {
        const enabled = settingsStore.state.designer.gpuAcceleration;
        const memoryLimit = settingsStore.state.designer.gpuMemoryLimitMb;
        untrack(() => {
            gpu?.setEnabled(enabled);
            gpu?.setMemoryLimit(memoryLimit);
            scheduleComposite();
        });
    });

    let scenePrint = '';

    // History navigation triggers this effect too, after flattening what it touched itself.
    $effect(() => {
        const { layers, layerGroups, globalLight } = designerStore.state;
        const print = documentPrint(layers, layerGroups, globalLight);
        if (print === scenePrint) return;
        scenePrint = print;
        untrack(() => scheduleComposite());
    });

    // The frame and nodes also change outside the tool: options bar, paths panel, undo.
    $effect(() => {
        const activeId = designerStore.state.activeLayerId;
        const active = designerStore.state.layers.find((layer) => layer.id === activeId);
        void active?.text;
        void active?.shape;
        void active?.smart;
        void designerStore.state.activePathId;
        void designerStore.state.paths;
        untrack(repaintChrome);
    });

    $effect(() => {
        void designerStore.view();
        untrack(() => {
            if (!screenPreview.active()) return;
            screenPreview.refresh();
            scheduleComposite();
        });
    });

    // Redraws the whole selection highlight; a resize can invalidate the area.
    $effect(() => {
        const area = designerStore.getSamplingArea();
        const width = canvasWidth;
        const height = canvasHeight;
        if (!samplingCtx) return;
        paintSamplingTint(samplingCtx, area, 0, 0, width, height);
    });

    $effect(() => {
        void designerStore.state.quickMask;
        void designerStore.state.selection;
        void quickMaskFilmCtx;
        void canvasWidth;
        void canvasHeight;
        untrack(() => repaintQuickMask());
    });

    // Quick mask shows the selection as a film; marching ants would hide the soft edge.
    $effect(() => {
        const hasSel =
            designerStore.state.selection &&
            !designerStore.state.quickMask &&
            !selectionPreviewShown;
        const isSelecting = designerStore.state.isSelecting;
        if (hasSel && selectionCtx && !isSelecting) {
            selectionRenderer.start(selectionCtx, {
                selection: () => designerStore.state.selection,
                zoom: () => designerStore.state.zoom,
                speed: () => settingsStore.state.designer.marchingAntsSpeed,
                docSize: () => ({ width: canvasWidth, height: canvasHeight })
            });
        } else {
            selectionRenderer.stop();
            if (selectionCtx && !isSelecting) {
                selectionRenderer.clear(selectionCtx);
            }
        }
    });

    /**
     * Own layer, so tool rigging redraws do not erase guides. Grids finer than two screen
     * pixels are skipped.
     */
    function paintGuides(): void {
        const ctx = guidesCtx;
        const view = layerView;
        if (!ctx || !view) return;
        clearScreenLayer(ctx);

        const settings = settingsStore.state.designer;
        const palette = chromePalette(guidesCanvas);
        const { frame, dpr } = view;
        const aligned = frame.rotation % 90 === 0;
        const device = (point: Point) => {
            const screen = docToScreen(frame, point);
            return aligned
                ? { x: crispLine(screen.x, dpr), y: crispLine(screen.y, dpr) }
                : { x: screen.x * dpr, y: screen.y * dpr };
        };
        const line = (from: Point, to: Point) => {
            const start = device(from);
            const end = device(to);
            ctx.moveTo(start.x, start.y);
            ctx.lineTo(end.x, end.y);
        };

        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.lineWidth = 1;

        const step = settings.gridSize;
        const gridShown = settings.gridVisible && step > 0 && step * frame.zoom >= 2;
        if (gridShown && !settings.gridIsometric) {
            ctx.strokeStyle = palette.edge;
            ctx.beginPath();
            for (let x = step; x < canvasWidth; x += step) {
                line({ x, y: 0 }, { x, y: canvasHeight });
            }
            for (let y = step; y < canvasHeight; y += step) {
                line({ x: 0, y }, { x: canvasWidth, y });
            }
            ctx.stroke();
        }

        if (designerStore.state.guidesVisible) {
            const reach = visibleDocRect(
                frame,
                0,
                0,
                ctx.canvas.width / dpr,
                ctx.canvas.height / dpr
            );
            ctx.strokeStyle = palette.guide;
            ctx.setLineDash([4 * dpr, 4 * dpr]);
            ctx.beginPath();
            for (const guide of designerStore.state.guides) {
                const at = guide.position;
                if (guide.orientation === 'horizontal') {
                    line({ x: reach.x, y: at }, { x: reach.x + reach.width, y: at });
                } else {
                    line({ x: at, y: reach.y }, { x: at, y: reach.y + reach.height });
                }
            }
            ctx.stroke();
        }
        ctx.restore();

        const assistants = designerStore.state.assistantsVisible
            ? designerStore.state.assistants
            : [];
        const isometric = gridShown && settings.gridIsometric;
        const perspective = settings.perspectiveGrid && assistants.length > 0;
        if (!isometric && !perspective && assistants.length === 0) return;
        const visible = visibleDocRect(
            frame,
            0,
            0,
            ctx.canvas.width / dpr,
            ctx.canvas.height / dpr
        );
        ctx.save();
        applyDocTransform(ctx, view);
        if (isometric) {
            drawIsometricGrid(ctx, canvasWidth, canvasHeight, step, frame.zoom, palette.edge);
        }
        if (perspective) drawPerspectiveGrid(ctx, assistants, frame.zoom, visible, palette.edge);
        drawAssistants(ctx, assistants, frame.zoom, visible);
        ctx.restore();
    }

    let wrapPainted = false;

    /**
     * Document copies in a seamless tile. Without a tile the layer shrinks to one pixel and is
     * not redrawn, so the disabled mode costs no memory or frame time.
     */
    function paintWrapTiles(): void {
        const canvas = wrapCanvas;
        const view = layerView;
        const container = pointer.containerRect();
        const source = gpuShown ? gpuCanvas : mainCanvas;
        if (!canvas) return;
        if (!designerStore.state.wrapAround || !view || !container || !source || !canvasWidth) {
            if (wrapPainted) {
                canvas.width = 1;
                canvas.height = 1;
                wrapPainted = false;
            }
            return;
        }
        fitScreenLayer(canvas, container.width, container.height, view.dpr);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        clearScreenLayer(ctx);
        wrapPainted = true;
        drawWrapTiles(
            ctx,
            source,
            view,
            canvasWidth,
            canvasHeight,
            tileBackground(ctx),
            !pixelated
        );
    }

    function tileBackground(ctx: CanvasRenderingContext2D): TileBackground | null {
        const settings = settingsStore.state.designer;
        const background = settings.canvasBackground;
        const opacity = settings.canvasBackgroundOpacity / 100;
        if (background.type === 'color') return { fill: background.color, opacity };
        if (background.type !== 'checkerboard') return null;
        const fill = checkerPattern(
            ctx,
            background.checkerboardSize,
            background.checkerboardColor1,
            background.checkerboardColor2
        );
        return fill ? { fill, opacity } : null;
    }

    $effect(() => {
        void designerStore.state.wrapAround;
        void settingsStore.state.designer.canvasBackground;
        void settingsStore.state.designer.canvasBackgroundOpacity;
        void pixelated;
        untrack(paintWrapTiles);
    });

    $effect(() => {
        void designerStore.state.guides.map((guide) => guide.position);
        void designerStore.state.guidesVisible;
        void designerStore.state.assistants;
        void designerStore.state.assistantsVisible;
        void settingsStore.state.designer.gridVisible;
        void settingsStore.state.designer.gridSize;
        void settingsStore.state.designer.gridIsometric;
        void settingsStore.state.designer.perspectiveGrid;
        untrack(paintGuides);
    });
</script>

<!-- `role="application"` because the canvas has its own shortcuts. The a11y check treats the
     role as non-interactive and flags the tabindex that keyboard input needs. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
    bind:this={containerRef}
    class="designer-canvas-container"
    style:cursor={currentCursor}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerLost}
    onlostpointercapture={handlePointerLost}
    onpointerleave={handlePointerLeave}
    ondblclick={handleDblClick}
    onwheel={handleWheel}
    oncontextmenu={handleContextMenu}
    role="application"
    tabindex="0"
>
    <DesignerRulers
        {canvasWidth}
        {canvasHeight}
        onGuideAdded={() => saveHistoryState('guideAdd', { layerIds: [] })}
    />
    <canvas
        bind:this={wrapCanvas}
        class="screen-layer wrap-layer"
        width="1"
        height="1"
        style:filter={channelFilter}
    ></canvas>
    <div
        class="canvas-wrapper"
        class:pixelated
        class:wrapped={designerStore.state.wrapAround}
        style:transform={viewCss(viewState())}
    >
        {#if settingsStore.state.designer.canvasBackground.type === 'checkerboard'}
            <div
                class="checkerboard-bg"
                style="width: {canvasWidth}px; height: {canvasHeight}px; opacity: {settingsStore
                    .state.designer.canvasBackgroundOpacity / 100};
                    --cb-size: {settingsStore.state.designer.canvasBackground.checkerboardSize}px;
                    --cb-half: {settingsStore.state.designer.canvasBackground.checkerboardSize /
                    2}px;
                    --cb-color1: {settingsStore.state.designer.canvasBackground.checkerboardColor1};
                    --cb-color2: {settingsStore.state.designer.canvasBackground.checkerboardColor2}"
            ></div>
        {:else if settingsStore.state.designer.canvasBackground.type === 'color'}
            <div
                class="solid-bg"
                style="width: {canvasWidth}px; height: {canvasHeight}px;
                    background: {settingsStore.state.designer.canvasBackground.color};
                    opacity: {settingsStore.state.designer.canvasBackgroundOpacity / 100}"
            ></div>
        {/if}

        <canvas
            bind:this={mainCanvas}
            class="main-canvas"
            width={canvasWidth}
            height={canvasHeight}
            style:visibility={previewView || gpuShown ? 'hidden' : null}
            style:filter={channelFilter}
        ></canvas>

        <canvas
            bind:this={gpuCanvas}
            class="gpu-canvas"
            width={canvasWidth}
            height={canvasHeight}
            style:visibility={gpuShown && !previewView ? null : 'hidden'}
            style:filter={channelFilter}
        ></canvas>

        <canvas
            bind:this={previewCanvas}
            class="preview-canvas"
            width={previewView?.outWidth ?? 0}
            height={previewView?.outHeight ?? 0}
            style:display={previewView ? null : 'none'}
            style:filter={channelFilter}
            style:left="{previewView?.x ?? 0}px"
            style:top="{previewView?.y ?? 0}px"
            style:width="{previewView?.width ?? 0}px"
            style:height="{previewView?.height ?? 0}px"
        ></canvas>

        <canvas
            bind:this={overlayCanvas}
            class="overlay-canvas"
            width={canvasWidth}
            height={canvasHeight}
        ></canvas>

        <canvas
            bind:this={samplingCanvas}
            class="sampling-canvas"
            width={canvasWidth}
            height={canvasHeight}
        ></canvas>

        <canvas
            bind:this={quickMaskCanvas}
            class="quick-mask-canvas"
            width={canvasWidth}
            height={canvasHeight}
        ></canvas>
    </div>

    {#if channelValues}
        <svg class="channel-filter" aria-hidden="true">
            <filter id={channelFilterId} color-interpolation-filters="sRGB">
                <feColorMatrix type="matrix" values={channelValues.join(' ')} />
            </filter>
        </svg>
    {/if}

    <canvas bind:this={guidesCanvas} class="screen-layer guides-layer"></canvas>
    <canvas bind:this={chromeCanvas} class="screen-layer chrome-layer"></canvas>
    <canvas bind:this={selectionCanvas} class="screen-layer selection-layer"></canvas>
    <canvas bind:this={cursorCanvas} class="screen-layer cursor-layer"></canvas>
    <canvas bind:this={screenCanvas} class="screen-layer screen-overlay-canvas"></canvas>
</div>

<style>
    .designer-canvas-container {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        position: relative;
        /* Touch draws instead of scrolling or zooming the WebView. */
        touch-action: none;
    }

    /* Zero size with its corner at the window centre is the origin for `viewCss`; content is
       positioned absolutely from that corner. */
    .canvas-wrapper {
        position: absolute;
        left: 50%;
        top: 50%;
        width: 0;
        height: 0;
        transform-origin: 0 0;
        box-shadow: var(--shadow-md);
    }

    .canvas-wrapper.wrapped {
        box-shadow: none;
    }

    .canvas-wrapper.pixelated canvas {
        image-rendering: pixelated;
    }

    .checkerboard-bg {
        position: absolute;
        top: 0;
        left: 0;
        background-image:
            linear-gradient(45deg, var(--cb-color1) 25%, transparent 25%),
            linear-gradient(-45deg, var(--cb-color1) 25%, transparent 25%),
            linear-gradient(45deg, transparent 75%, var(--cb-color1) 75%),
            linear-gradient(-45deg, transparent 75%, var(--cb-color1) 75%);
        background-size: var(--cb-size) var(--cb-size);
        background-position:
            0 0,
            0 var(--cb-half),
            var(--cb-half) calc(-1 * var(--cb-half)),
            calc(-1 * var(--cb-half)) 0;
        background-color: var(--cb-color2);
    }

    .solid-bg {
        position: absolute;
        top: 0;
        left: 0;
    }

    .main-canvas,
    .gpu-canvas,
    .overlay-canvas,
    .sampling-canvas,
    .quick-mask-canvas {
        position: absolute;
        top: 0;
        left: 0;
    }

    .main-canvas,
    .gpu-canvas {
        z-index: 1;
    }

    .preview-canvas {
        position: absolute;
        z-index: 1;
        pointer-events: none;
    }

    .channel-filter {
        position: absolute;
        width: 0;
        height: 0;
    }

    .overlay-canvas {
        z-index: 2;
    }

    .sampling-canvas,
    .quick-mask-canvas {
        z-index: 3;
        pointer-events: none;
    }

    /* Rulers (z-index 10–12) sit above the rigging so a frame extending past the window edge
       does not cover the ticks. */
    .screen-layer {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
    }

    .guides-layer {
        z-index: 5;
    }

    .chrome-layer {
        z-index: 6;
    }

    .selection-layer {
        z-index: 7;
    }

    .cursor-layer {
        z-index: 8;
    }

    .screen-overlay-canvas {
        z-index: 40;
    }
</style>
