import type {
    Affine,
    Assistant,
    DesignerState,
    ToolType,
    ToolOptions,
    SelectionData,
    HistoryEntry,
    Point,
    Layer,
    LayerGroup,
    LayerMetadata,
    LayerSurfaces,
    BlendMode,
    ChannelVisibility,
    ColorizeMask,
    GlobalLight,
    GroupBlendMode,
    Guide,
    LayerStyle,
    DocumentOrigin,
    ProjectDocument,
    PathNode,
    ProcessingJob,
    SavedSelection,
    SelectionMask,
    ShapeLayerData,
    SmartObjectData,
    TextLayerData,
    HistorySnapshot,
    HistorySource,
    ToolMeasure,
    VectorPath
} from '#lib/types/designer.js';
import type { Correction } from '#lib/components/designer/corrections.js';
import { context2d } from '#lib/components/designer/canvas2d.js';
import { ALL_CHANNELS_VISIBLE } from '#lib/components/designer/channels.js';
import {
    clampZoom,
    normalizeRotation,
    panForRotationAt,
    panForZoomAt,
    type ViewState
} from '#lib/components/designer/viewTransform.js';
import type { ExistingDestination, FileRevision } from '#lib/services/tauri/fileService.js';
import { samePath } from '#lib/paths.js';
import { actualPixel } from './uiScale.svelte';
import { designerSession, linkDesignerDocument, setDesignerActive } from './designerSession.svelte';

import {
    affineDraw,
    documentTransformedVector,
    isVectorLayer,
    pruneVectorRasters,
    rasterizeVector,
    type VectorParams
} from '#lib/components/designer/vectorLayers.js';
import { pruneSmartContents } from '#lib/components/designer/smartObjects.js';
import { releaseImageUrl } from '#lib/components/designer/imageLoader.js';
import { edgeOrder, groupedOrder, steppedOrder } from '#lib/components/designer/layerDrag.js';
import { fitSelection } from '#lib/components/designer/selection/mask.js';
import { mergeLayerPixels } from '#lib/components/designer/history/tiles.js';
import { groupsInUse } from '#lib/components/designer/layerMerge.js';
import { selectionLayerMask } from '#lib/components/designer/selection/ops.js';
import { surfaceRebuilder } from '#lib/components/designer/surfaceRebuilder.js';
import {
    DEFAULT_GLOBAL_LIGHT,
    sameGlobalLight
} from '#lib/components/designer/layerStyleFormat.js';
import {
    MASK_DENSITY_MAX,
    normalizeMaskProperties
} from '#lib/components/designer/maskProperties.js';

function viewOf(state: DesignerState): ViewState {
    return {
        zoom: state.zoom,
        panX: state.panX,
        panY: state.panY,
        rotation: normalizeRotation(state.rotation + state.toolRotation),
        mirrored: state.viewMirrored
    };
}
import { getDefaultToolOptions } from '#lib/types/designer.js';
import { newLayer } from '#lib/components/designer/newLayer.js';
import { settingsStore } from './settings.svelte';
import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';

/** History is never trimmed below this many entries; a single full-size entry can exceed any limit. */
const HISTORY_MIN_ENTRIES = 5;

/** Milliseconds of inactivity that end merging of slider entries. */
const HISTORY_MERGE_MS = 400;

/**
 * An entry that replaces the last one; `null` when they cannot merge. Metadata comes from
 * the new entry, pixel diffs combine, and incompatible pixels cancel the merge.
 */
function mergedEntry(
    top: HistoryEntry,
    entry: Omit<HistoryEntry, 'id' | 'timestamp'>,
    isLatest: boolean
): Omit<HistoryEntry, 'id' | 'timestamp'> | null {
    if (
        !isLatest ||
        entry.mergeKey === undefined ||
        top.mergeKey !== entry.mergeKey ||
        Date.now() - top.timestamp >= HISTORY_MERGE_MS
    ) {
        return null;
    }
    const layerSnapshots: HistoryEntry['layerSnapshots'] = {};
    for (const [id, snapshot] of Object.entries(entry.layerSnapshots)) {
        const older = top.layerSnapshots[id]?.pixels ?? { kind: 'unchanged' };
        const pixels = mergeLayerPixels(older, snapshot.pixels);
        if (!pixels) return null;
        layerSnapshots[id] = { ...snapshot, pixels };
    }
    return { ...entry, layerSnapshots };
}

/** Snapshot for [`travelView`]: selection and panel view, not the document. */
export interface TravelView {
    activeLayerId: string | null;
    selectedLayerIds: string[];
    activePathId: string | null;
    shownMasks: string[];
    collapsedGroups: string[];
}

const NO_VECTOR = { text: null, shape: null, smart: null, clone: null } as const;

/** Properties of a new mask: it hides exactly what is painted on it. */
const MASK_DEFAULTS = { maskDensity: MASK_DENSITY_MAX, maskFeather: 0 } as const;

function createDesignerStore() {
    let historyRaw = $state.raw<HistoryEntry[]>([]);
    let snapshotsRaw = $state.raw<HistorySnapshot[]>([]);

    /**
     * Not reset between documents, so a late save of the previous document cannot mark
     * the new one as saved.
     */
    let revisionSource = 0;
    let revision = $state(0);
    /** Edits outside history: undo returns to an earlier revision, but they stay in the document. */
    let detachedEdits = 0;
    /** Revision written to disk; `null` when the document matches no file. */
    let savedRevision = $state<number | null>(0);
    /** Revision after each entry, kept outside the entry: it tracks saved state, not content. */
    let entryRevisions = new WeakMap<HistoryEntry, number>();
    interface KnownFile {
        path: string;
        /** Version when the document was read from or written to it, `null` if absent or unknown. */
        revision: FileRevision | null;
    }
    let documentFile = $state.raw<KnownFile | null>(null);
    let projectFile: KnownFile | null = null;
    /** Document geometry the sampling area was marked in. */
    let samplingGeometryId = '';

    /**
     * Called by every setter of state that a history entry describes; an edit not yet
     * closed by an entry (a preview, a pending slider entry) is also unsaved.
     */
    function touch(): void {
        revisionSource += 1;
        revision = revisionSource;
    }

    /** An edit of state that no history entry describes. */
    function detachSaved(): void {
        touch();
        detachedEdits += 1;
        savedRevision = null;
    }

    /** The selection's coverage; fully revealed when there is no selection. */
    function newLayerMask(): OffscreenCanvas {
        const { selection, canvasWidth, canvasHeight } = state;
        if (selection) return selectionLayerMask(selection, canvasWidth, canvasHeight);
        const mask = new OffscreenCanvas(canvasWidth, canvasHeight);
        const ctx = context2d(mask);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, mask.width, mask.height);
        return mask;
    }

    /**
     * Clones of a removed source become raster layers, as in Krita. `retarget` points clones
     * at the layer that took the source's place with the same pixels.
     */
    function settleClones(next: Layer[], retarget?: { from: string; to: string }): Layer[] {
        const alive = new Set(next.map((layer) => layer.id));
        return next.map((layer): Layer => {
            if (!layer.clone || alive.has(layer.clone.sourceId)) return layer;
            if (retarget && layer.clone.sourceId === retarget.from) {
                return { ...layer, clone: { ...layer.clone, sourceId: retarget.to } };
            }
            return {
                ...layer,
                kind: 'raster',
                canvas: rasterizeVector(layer, state.canvasWidth, state.canvasHeight),
                ...NO_VECTOR
            };
        });
    }

    const state = $state<DesignerState>({
        get active() {
            return designerSession.active;
        },
        set active(value: boolean) {
            setDesignerActive(value);
        },
        currentTool: 'brush',
        toolOptions: getDefaultToolOptions(),

        foregroundColor: '#000000',
        backgroundColor: '#FFFFFF',

        selection: null,
        quickMask: false,
        isSelecting: false,
        savedSelections: [],
        paths: [],
        activePathId: null,

        canvasWidth: 0,
        canvasHeight: 0,
        geometryId: '',
        zoom: 1,
        panX: 0,
        panY: 0,
        rotation: 0,
        toolRotation: 0,
        viewMirrored: false,
        wrapAround: false,

        isDrawing: false,
        cursor: null,
        toolMeasure: null,

        get history() {
            return historyRaw;
        },
        set history(v: HistoryEntry[]) {
            historyRaw = v;
        },
        historyIndex: -1,

        get revision() {
            return revision;
        },
        get hasUnsavedChanges() {
            return revision !== savedRevision;
        },
        imagePath: null,
        projectPath: null,
        isProcessing: false,
        processingJob: null,
        originalImageData: null,

        layers: [],
        layerGroups: [],
        activeLayerId: null,
        selectedLayerIds: [],
        maskTargetLayerId: null,
        layerCounter: 1,

        recentColors: [],
        samplingArea: null,
        guides: [],
        assistants: [],
        globalLight: DEFAULT_GLOBAL_LIGHT,
        guidesVisible: true,
        assistantsVisible: true,
        rulersVisible: false,
        channelVisibility: ALL_CHANNELS_VISIBLE,
        historyMemoryBytes: 0,
        get historySnapshots() {
            return snapshotsRaw;
        },
        set historySnapshots(v: HistorySnapshot[]) {
            snapshotsRaw = v;
        },
        historySource: null
    });

    /**
     * How many history entries hold each buffer. Adjacent entries share their before and
     * after sides, so memory is counted per distinct buffer.
     */
    let bufferRefs = new WeakMap<ImageData, number>();
    let pixelBytes = 0;

    function eachBuffer(entry: HistoryEntry, visit: (data: ImageData) => void): void {
        for (const snapshot of Object.values(entry.layerSnapshots)) {
            const pixels = snapshot.pixels;
            if (pixels.kind === 'tiles') {
                for (const tile of [...pixels.image, ...pixels.mask]) {
                    visit(tile.before);
                    visit(tile.after);
                }
            } else if (pixels.kind === 'full') {
                for (const side of [pixels.before, pixels.after]) {
                    if (side?.image) visit(side.image);
                    if (side?.mask) visit(side.mask);
                }
            }
        }
    }

    function sharedSurfaces(
        layers: readonly Pick<Layer, 'smart' | 'colorize'>[]
    ): OffscreenCanvas[] {
        const canvases: OffscreenCanvas[] = [];
        for (const layer of layers) {
            if (layer.smart) canvases.push(layer.smart.source.canvas);
            if (layer.smart?.filterMask) canvases.push(layer.smart.filterMask.canvas);
            if (layer.colorize?.result) canvases.push(layer.colorize.result.canvas);
        }
        return canvases;
    }

    function entrySharedSurfaces(entry: HistoryEntry): OffscreenCanvas[] {
        return sharedSurfaces(Object.values(entry.layerSnapshots).map((shot) => shot.metadata));
    }

    function entryBytes(entry: Omit<HistoryEntry, 'id' | 'timestamp'>): number {
        let bytes = 0;
        eachBuffer(entry as HistoryEntry, (data) => {
            bytes += data.data.byteLength;
        });
        return bytes;
    }

    function snapshotBuffers(snapshot: HistorySnapshot, visit: (data: ImageData) => void): void {
        for (const layer of Object.values(snapshot.layers)) {
            if (layer.surfaces.image) visit(layer.surfaces.image);
            if (layer.surfaces.mask) visit(layer.surfaces.mask);
        }
    }

    function retain(data: ImageData): void {
        const count = bufferRefs.get(data) ?? 0;
        if (count === 0) pixelBytes += data.data.byteLength;
        bufferRefs.set(data, count + 1);
    }

    function release(data: ImageData): void {
        const count = bufferRefs.get(data);
        if (!count) return;
        if (count > 1) {
            bufferRefs.set(data, count - 1);
            return;
        }
        bufferRefs.delete(data);
        pixelBytes -= data.data.byteLength;
    }

    function retainEntry(entry: HistoryEntry): void {
        eachBuffer(entry, retain);
    }

    function releaseEntry(entry: HistoryEntry): void {
        eachBuffer(entry, release);
    }

    /**
     * Pixels of entries and snapshots plus shared surfaces and selection masks the document
     * no longer holds. Evicting entries frees neither a live layer surface nor the live mask.
     */
    function refreshHistoryMemory(): void {
        const live = new Set(sharedSurfaces(state.layers));
        const held = new Set([
            ...state.history.flatMap(entrySharedSurfaces),
            ...state.historySnapshots.flatMap((snapshot) =>
                sharedSurfaces(Object.values(snapshot.layers).map((layer) => layer.metadata))
            )
        ]);
        let detached = 0;
        for (const canvas of held) {
            if (!live.has(canvas)) detached += canvas.width * canvas.height * 4;
        }
        const liveMask = state.selection?.mask?.data;
        const heldMasks = new Set(
            [...state.history, ...state.historySnapshots].flatMap((item) =>
                item.selection?.mask ? [item.selection.mask.data] : []
            )
        );
        for (const data of heldMasks) {
            if (data !== liveMask) detached += data.byteLength;
        }
        state.historyMemoryBytes = pixelBytes + detached;
    }

    /**
     * Snapshots are never evicted, but their buffers count toward the budget and push entries out.
     * The current entry always stays: the entries around it are differences from the document.
     */
    function enforceHistoryLimits(): void {
        refreshHistoryMemory();
        const historyLimit = Math.max(
            HISTORY_MIN_ENTRIES,
            settingsStore.state.designer.historyLimit
        );
        const memoryBudget = settingsStore.state.designer.historyMemoryLimitMb * 1024 * 1024;
        while (
            state.history.length > historyLimit ||
            (state.historyMemoryBytes > memoryBudget && state.history.length > HISTORY_MIN_ENTRIES)
        ) {
            if (state.historyIndex > 0) dropOldest();
            else dropNewest();
        }
        forgetLostSource();
    }

    /** When the history brush source entry leaves the history, the first entry becomes the source again. */
    function forgetLostSource(): void {
        const source = state.historySource;
        if (source?.kind === 'step' && !state.history.some((e) => e.id === source.entryId)) {
            state.historySource = null;
        }
    }

    /** The new first entry also loses its pixels: there is nothing to undo to, and they never reach the canvas. */
    function dropOldest(): void {
        const [dropped, first, ...rest] = state.history;
        if (!dropped || !first) return;
        releaseEntry(dropped);
        state.historyIndex -= 1;
        releaseEntry(first);
        const stripped: HistoryEntry = {
            ...first,
            layerSnapshots: Object.fromEntries(
                Object.entries(first.layerSnapshots).map(([id, snapshot]) => [
                    id,
                    { ...snapshot, pixels: { kind: 'unchanged' as const } }
                ])
            ),
            memoryBytes: 0
        };
        const at = entryRevisions.get(first);
        if (at !== undefined) entryRevisions.set(stripped, at);
        state.history = [stripped, ...rest];
        refreshHistoryMemory();
    }

    /** Gives up the farthest redo step. */
    function dropNewest(): void {
        const dropped = state.history.at(-1);
        if (!dropped) return;
        releaseEntry(dropped);
        state.history = state.history.slice(0, -1);
        refreshHistoryMemory();
    }

    /** The comparison original belongs to the open document and is freed with it. */
    function replaceOriginal(url: string | null): void {
        if (state.originalImageData !== url) releaseImageUrl(state.originalImageData);
        state.originalImageData = url;
    }

    function clearHistory(): void {
        state.history = [];
        state.historyIndex = -1;
        state.historySnapshots = [];
        state.historySource = null;
        bufferRefs = new WeakMap();
        pixelBytes = 0;
        entryRevisions = new WeakMap();
        state.historyMemoryBytes = 0;
    }

    return {
        get state() {
            return state;
        },

        /** `imagePath` is the file for "Save"; without it only "Save as" is available. */
        activate(
            imageData: string,
            width: number,
            height: number,
            imagePath: string | null = null
        ) {
            this.openDocument(width, height, imagePath);
            state.active = true;
            replaceOriginal(imageData);
        },

        /** Does not enter designer mode; batch processing uses this store while the designer is closed. */
        openDocument(width: number, height: number, imagePath: string | null = null) {
            state.canvasWidth = width;
            state.canvasHeight = height;
            state.imagePath = imagePath;
            documentFile = null;
            projectFile = null;
            state.projectPath = null;
            touch();
            savedRevision = revision;
            state.isDrawing = false;
            clearHistory();
            state.selection = null;
            state.quickMask = false;
            state.zoom = 1;
            state.panX = 0;
            state.panY = 0;
            state.rotation = 0;
            state.toolRotation = 0;
            state.viewMirrored = false;
            state.wrapAround = false;
            state.layers = [];
            state.layerGroups = [];
            state.activeLayerId = null;
            state.selectedLayerIds = [];
            state.guides = [];
            state.assistants = [];
            state.globalLight = DEFAULT_GLOBAL_LIGHT;
            state.guidesVisible = true;
            state.assistantsVisible = true;
            state.rulersVisible = false;
            state.channelVisibility = ALL_CHANNELS_VISIBLE;
            state.samplingArea = null;
            state.savedSelections = [];
            state.paths = [];
            state.activePathId = null;
        },

        /** Frame for "compare with original"; for a project, its state at open time. */
        setOriginalImage(url: string | null) {
            replaceOriginal(url);
        },

        /** Also drops the per-layer rasters the composite derived from the closed document. */
        deactivate() {
            state.active = false;
            replaceOriginal(null);
            state.imagePath = null;
            documentFile = null;
            projectFile = null;
            state.projectPath = null;
            state.selection = null;
            state.quickMask = false;
            state.isDrawing = false;
            clearHistory();
            state.layers = [];
            state.layerGroups = [];
            state.activeLayerId = null;
            state.selectedLayerIds = [];
            state.guides = [];
            state.assistants = [];
            state.samplingArea = null;
            state.savedSelections = [];
            state.paths = [];
            state.activePathId = null;
            pruneVectorRasters([]);
            pruneSmartContents([]);
        },

        setTool(tool: ToolType) {
            state.currentTool = tool;
            state.isSelecting = false;
        },

        setToolOption<K extends keyof ToolOptions>(key: K, value: ToolOptions[K]) {
            state.toolOptions = { ...state.toolOptions, [key]: value };
        },

        setToolOptions(options: Partial<ToolOptions>) {
            state.toolOptions = { ...state.toolOptions, ...options };
        },

        setForegroundColor(color: string) {
            state.foregroundColor = color;
        },

        setBackgroundColor(color: string) {
            state.backgroundColor = color;
        },

        swapColors() {
            const temp = state.foregroundColor;
            state.foregroundColor = state.backgroundColor;
            state.backgroundColor = temp;
        },

        resetColors() {
            state.foregroundColor = '#000000';
            state.backgroundColor = '#FFFFFF';
        },

        /** Canvas clipping lives here, not in the tools, since many tools draw past the edge. */
        setSelection(selection: SelectionData | null) {
            state.selection = fitSelection(selection, state.canvasWidth, state.canvasHeight);
        },

        /** Creates no revision: the document is unchanged, and the caller records the history entry. */
        setQuickMask(on: boolean) {
            state.quickMask = on;
        },

        /** A region marked before the document was resized, rotated or flipped counts as unset. */
        getSamplingArea(): OffscreenCanvas | null {
            const area = state.samplingArea;
            if (!area || samplingGeometryId !== state.geometryId) return null;
            if (area.width !== state.canvasWidth || area.height !== state.canvasHeight) {
                return null;
            }
            return area;
        },

        ensureSamplingArea(): OffscreenCanvas {
            const existing = this.getSamplingArea();
            if (existing) return existing;
            const area = new OffscreenCanvas(state.canvasWidth, state.canvasHeight);
            state.samplingArea = area;
            samplingGeometryId = state.geometryId;
            return area;
        },

        /** The region is outside history; undo cannot bring back a cleared one. */
        clearSamplingArea() {
            if (this.getSamplingArea()) detachSaved();
            state.samplingArea = null;
        },

        clearSelection() {
            state.selection = null;
            state.isSelecting = false;
        },

        /** The selection went into the command's result; clearing it is part of the command's own entry. */
        consumeSelection() {
            state.selection = null;
            state.isSelecting = false;
            state.quickMask = false;
        },

        /** Stored selections (channels) live outside history. */
        saveSelection(name: string, mask: SelectionMask) {
            state.savedSelections = [
                ...state.savedSelections,
                { id: crypto.randomUUID(), name, mask }
            ];
            detachSaved();
        },

        removeSavedSelection(id: string) {
            state.savedSelections = state.savedSelections.filter((item) => item.id !== id);
            detachSaved();
        },

        renameSavedSelection(id: string, name: string) {
            const target = state.savedSelections.find((item) => item.id === id);
            if (!target || target.name === name) return;
            state.savedSelections = state.savedSelections.map((item) =>
                item.id === id ? { ...item, name } : item
            );
            detachSaved();
        },

        setChannelVisibility(visibility: ChannelVisibility) {
            state.channelVisibility = visibility;
        },

        setSavedSelections(saved: SavedSelection[]) {
            state.savedSelections = saved;
        },

        addPath(nodes: PathNode[], closed: boolean) {
            const path: VectorPath = {
                id: crypto.randomUUID(),
                name: get(t)('designer.paths.pathN', { values: { n: state.paths.length + 1 } }),
                nodes,
                closed
            };
            state.paths = [...state.paths, path];
            state.activePathId = path.id;
            touch();
        },

        /** The path is replaced by a new object because history entries hold references to the old ones. */
        updatePath(pathId: string, nodes: PathNode[]) {
            state.paths = state.paths.map((path) =>
                path.id === pathId ? { ...path, nodes } : path
            );
            touch();
        },

        setActivePath(pathId: string | null) {
            state.activePathId = pathId;
        },

        removePath(pathId: string) {
            state.paths = state.paths.filter((path) => path.id !== pathId);
            if (state.activePathId === pathId) state.activePathId = state.paths[0]?.id ?? null;
            touch();
        },

        setPaths(paths: VectorPath[]) {
            state.paths = paths;
            state.activePathId = paths[0]?.id ?? null;
        },

        setSelecting(isSelecting: boolean) {
            state.isSelecting = isSelecting;
        },

        setCursor(point: Point | null) {
            state.cursor = point;
        },

        setToolMeasure(measure: ToolMeasure | null) {
            const current = state.toolMeasure;
            if (
                current === measure ||
                (current &&
                    measure &&
                    current.width === measure.width &&
                    current.height === measure.height &&
                    current.angle === measure.angle)
            ) {
                return;
            }
            state.toolMeasure = measure;
        },

        startDrawing() {
            state.isDrawing = true;
        },

        /** The end of a gesture is not an edit yet; the history entry that closes it creates the revision. */
        endDrawing() {
            state.isDrawing = false;
        },

        setCanvasSize(width: number, height: number) {
            state.canvasWidth = width;
            state.canvasHeight = height;
        },

        setZoom(zoom: number) {
            state.zoom = clampZoom(zoom);
        },

        zoomIn() {
            state.zoom = clampZoom(state.zoom * 1.25);
        },

        zoomOut() {
            state.zoom = clampZoom(state.zoom / 1.25);
        },

        /** A document pixel maps to a Windows point, not a CSS pixel. */
        resetZoom() {
            state.zoom = clampZoom(actualPixel());
            state.panX = -state.canvasWidth / 2;
            state.panY = -state.canvasHeight / 2;
        },

        setPan(x: number, y: number) {
            state.panX = x;
            state.panY = y;
        },

        /**
         * `anchor` stays at its screen position. A zoom drag passes the view at press time as
         * `from`, so rounding error does not accumulate with each move.
         */
        zoomAt(anchor: Point, zoom: number, from: ViewState = viewOf(state)) {
            state.zoom = clampZoom(zoom);
            const pan = panForZoomAt(from, anchor, state.zoom);
            state.panX = pan.panX;
            state.panY = pan.panY;
        },

        setRotation(degrees: number) {
            state.rotation = normalizeRotation(degrees);
        },

        /**
         * Flip about the window center: the pan is unchanged and the point under the center stays
         * put. The tool rotation compensates a document angle, which mirrors on screen.
         */
        toggleViewMirror() {
            state.viewMirrored = !state.viewMirrored;
            if (state.toolRotation !== 0) state.toolRotation = -state.toolRotation;
        },

        toggleWrapAround() {
            state.wrapAround = !state.wrapAround;
        },

        /** The view as the document appears on screen: the user's rotation plus the tool's rotation. */
        view(): ViewState {
            return viewOf(state);
        },

        /** Tool view rotation about document point `anchor`, which stays at its screen position. */
        setToolRotation(degrees: number, anchor: Point) {
            const pan = panForRotationAt(
                viewOf(state),
                anchor,
                normalizeRotation(state.rotation + degrees)
            );
            state.toolRotation = degrees;
            state.panX = pan.panX;
            state.panY = pan.panY;
        },

        /** Every entry creates a revision except the first, which describes the document as opened. */
        pushHistory(entry: Omit<HistoryEntry, 'id' | 'timestamp'>) {
            if (state.history.length > 0) touch();
            const top = state.history[state.historyIndex];
            const isLatest =
                state.historyIndex > 0 && state.historyIndex === state.history.length - 1;
            const merged = top ? mergedEntry(top, entry, isLatest) : null;
            if (top && merged) {
                releaseEntry(top);
                entryRevisions.delete(top);
                state.history = state.history.slice(0, -1);
                state.historyIndex -= 1;
            }
            if (state.historyIndex < state.history.length - 1) {
                for (const dropped of state.history.slice(state.historyIndex + 1)) {
                    releaseEntry(dropped);
                }
                state.history = state.history.slice(0, state.historyIndex + 1);
            }

            const recorded = merged ?? entry;
            const newEntry: HistoryEntry = {
                ...recorded,
                id: crypto.randomUUID(),
                timestamp: Date.now(),
                memoryBytes: entryBytes(recorded)
            };
            retainEntry(newEntry);
            entryRevisions.set(newEntry, revision);

            state.history = [...state.history, newEntry];
            state.historyIndex = state.history.length - 1;
            enforceHistoryLimits();
        },

        /** Buffers shared with entries or other snapshots are not counted twice in memory. */
        addHistorySnapshot(snapshot: HistorySnapshot) {
            snapshotBuffers(snapshot, retain);
            state.historySnapshots = [...state.historySnapshots, snapshot];
            enforceHistoryLimits();
        },

        removeHistorySnapshot(snapshotId: string) {
            const snapshot = state.historySnapshots.find((s) => s.id === snapshotId);
            if (!snapshot) return;
            snapshotBuffers(snapshot, release);
            state.historySnapshots = state.historySnapshots.filter((s) => s !== snapshot);
            refreshHistoryMemory();
            const source = state.historySource;
            if (source?.kind === 'snapshot' && source.snapshotId === snapshotId) {
                state.historySource = null;
            }
        },

        renameHistorySnapshot(snapshotId: string, name: string) {
            state.historySnapshots = state.historySnapshots.map((s) =>
                s.id === snapshotId ? { ...s, name } : s
            );
        },

        setHistorySource(source: HistorySource | null) {
            state.historySource = source;
        },

        /** [`CanvasApi`] moves the pixels; the document returns to the entry's revision. */
        goToHistory(index: number) {
            const entry = state.history[index];
            if (!entry) return;
            state.historyIndex = index;
            const at = entryRevisions.get(entry);
            if (at === undefined) touch();
            else revision = at;
        },

        get canUndo() {
            return state.historyIndex > 0;
        },

        get canRedo() {
            return state.historyIndex < state.history.length - 1;
        },

        /**
         * `null` when the document is already busy. The release callback is single-use, so a
         * stale caller cannot clear the busy state of a running operation.
         */
        beginProcessing(): (() => void) | null {
            if (state.isProcessing) return null;
            state.isProcessing = true;
            let released = false;
            return () => {
                if (released) return;
                released = true;
                state.isProcessing = false;
                state.processingJob = null;
            };
        },

        /** Progress bar and cancel on the busy overlay; cleared together with the busy state. */
        setProcessingJob(job: ProcessingJob | null) {
            if (state.isProcessing) state.processingJob = job;
        },

        /** `at` is captured before writing, so an edit during the write leaves the document unsaved. */
        markSaved(at: number) {
            savedRevision = at;
        },

        setImagePath(path: string) {
            state.imagePath = path;
        },

        /** `revision` is the file's version when its pixels were read or written, `null` if absent. */
        setFileRevision(path: string, revision: FileRevision | null) {
            documentFile = { path, revision };
        },

        get documentSource(): { path: string; revision: FileRevision | null } | null {
            const path = state.imagePath;
            if (path === null) return null;
            const known = documentFile && samePath(documentFile.path, path) ? documentFile : null;
            return { path, revision: known?.revision ?? null };
        },

        /**
         * What Save may replace at `path`: only the version this document read or wrote.
         * Others, unknown ones included, are asked about.
         */
        saveOver(path: string): ExistingDestination {
            const known = [documentFile, projectFile].find(
                (file) => file !== null && samePath(file.path, path)
            );
            return known?.revision ? { replace: known.revision } : 'refuse';
        },

        /** `revision` as in [`setFileRevision`], for the project file. */
        setProjectFile(path: string, revision: FileRevision | null) {
            state.projectPath = path;
            projectFile = { path, revision };
        },

        /** Equal keys mean equal project content, including what history does not describe. */
        get contentKey(): string {
            return `${revision}.${detachedEdits}`;
        },

        /** An edit outside history; afterwards no entry matches the saved file. */
        markUnsaved() {
            detachSaved();
        },

        /**
         * Cancelling restores the previous value, then calls the rollback. The revision is
         * restored too if the current history entry is unchanged.
         */
        beginPreview(): () => void {
            const base = revision;
            const entry = state.history[state.historyIndex];
            return () => {
                if (state.history[state.historyIndex] !== entry) return;
                revision = base;
            };
        },

        setStampSource(point: Point) {
            state.toolOptions = { ...state.toolOptions, stampSource: point };
        },

        clearStampSource() {
            state.toolOptions = { ...state.toolOptions, stampSource: null };
        },

        /** `base` is drawn straight onto the canvas; reading pixels at 24 MP would cost 96 MB and UI stalls. */
        initLayers(width: number, height: number, base?: CanvasImageSource, bgName?: string) {
            const bgCanvas = new OffscreenCanvas(width, height);
            if (base) context2d(bgCanvas).drawImage(base, 0, 0, width, height);

            const bgLayer = newLayer({
                name: bgName ?? 'Background',
                kind: 'raster',
                canvas: bgCanvas
            });

            state.layers = [bgLayer];
            state.layerGroups = [];
            state.activeLayerId = bgLayer.id;
            state.selectedLayerIds = [bgLayer.id];
            state.layerCounter = 1;
        },

        /**
         * History is dropped because entries are diffs against their neighbors. The pixels did not
         * come from any version of `origin.imagePath`, so Save over it is asked about.
         */
        installDocument(document: ProjectDocument, origin: DocumentOrigin) {
            clearHistory();
            touch();
            savedRevision = origin.saved ? revision : null;
            documentFile = null;
            projectFile = null;
            state.imagePath = origin.imagePath;
            state.projectPath = origin.projectPath;
            state.active = true;
            state.canvasWidth = document.canvasWidth;
            state.canvasHeight = document.canvasHeight;
            state.layers = groupedOrder(document.layers, document.layerGroups);
            state.layerGroups = document.layerGroups;
            state.activeLayerId = document.activeLayerId;
            state.selectedLayerIds = document.activeLayerId ? [document.activeLayerId] : [];
            state.layerCounter = document.layerCounter;
            state.guides = document.guides;
            state.assistants = document.assistants;
            state.globalLight = document.globalLight;
            state.selection = document.selection;
            state.quickMask = false;
            state.samplingArea = document.samplingArea;
            state.geometryId = crypto.randomUUID();
            samplingGeometryId = state.geometryId;
            state.savedSelections = document.savedSelections;
            state.channelVisibility = ALL_CHANNELS_VISIBLE;
            state.paths = document.paths;
            state.activePathId = document.paths[0]?.id ?? null;
            state.foregroundColor = document.foregroundColor;
            state.backgroundColor = document.backgroundColor;
            state.isDrawing = false;
            state.isSelecting = false;
        },

        /** A counter rather than the list length, which would repeat names after a layer is deleted. */
        nextLayerIndex(): number {
            state.layerCounter += 1;
            return state.layerCounter;
        },

        setGroupVisibility(groupId: string, visible: boolean) {
            state.layerGroups = state.layerGroups.map((group) =>
                group.id === groupId ? { ...group, visible } : group
            );
            touch();
        },

        setGroupOpacity(groupId: string, opacity: number) {
            state.layerGroups = state.layerGroups.map((group) =>
                group.id === groupId
                    ? { ...group, opacity: Math.max(0, Math.min(100, opacity)) }
                    : group
            );
            touch();
        },

        setGroupBlendMode(groupId: string, blendMode: GroupBlendMode) {
            state.layerGroups = state.layerGroups.map((group) =>
                group.id === groupId ? { ...group, blendMode } : group
            );
            touch();
        },

        /** Throws without a drawing context, before the empty layer enters the document. */
        addLayer(name?: string) {
            const w = state.canvasWidth;
            const h = state.canvasHeight;
            const { canvas } = context2d(new OffscreenCanvas(w, h));

            this.insertLayer(
                newLayer({
                    name: name ?? `Layer ${state.layers.length + 1}`,
                    kind: 'raster',
                    canvas
                })
            );
        },

        /** The layer joins the active layer's group; outside it, it would split the group's contents. */
        insertLayer(layer: Layer) {
            const activeIdx = state.layers.findIndex((l) => l.id === state.activeLayerId);
            const insertIdx = activeIdx >= 0 ? activeIdx + 1 : state.layers.length;
            const groupId = state.layers[activeIdx]?.groupId ?? null;
            state.layers = [
                ...state.layers.slice(0, insertIdx),
                { ...layer, groupId },
                ...state.layers.slice(insertIdx)
            ];
            state.activeLayerId = layer.id;
            state.selectedLayerIds = [layer.id];
            touch();
        },

        addVectorLayer(
            name: string,
            content:
                | { kind: 'text'; text: TextLayerData }
                | { kind: 'shape'; shape: ShapeLayerData }
                | { kind: 'smart'; smart: SmartObjectData }
        ) {
            this.insertLayer(
                newLayer({
                    name,
                    kind: content.kind,
                    text: content.kind === 'text' ? content.text : null,
                    shape: content.kind === 'shape' ? content.shape : null,
                    smart: content.kind === 'smart' ? content.smart : null
                })
            );
        },

        /** `layer` takes the place of the topmost of `layerIds` and joins its group. */
        replaceLayers(layerIds: readonly string[], layer: Layer) {
            const removed = new Set(layerIds);
            const top = state.layers.findLast((l) => removed.has(l.id));
            if (!top) return;
            const next: Layer[] = [];
            for (const item of state.layers) {
                if (item.id === top.id) next.push({ ...layer, groupId: top.groupId });
                else if (!removed.has(item.id)) next.push(item);
            }
            const retarget = layerIds.length === 1 ? { from: top.id, to: layer.id } : undefined;
            state.layers = groupedOrder(settleClones(next, retarget), state.layerGroups);
            state.activeLayerId = layer.id;
            state.selectedLayerIds = [layer.id];
            touch();
        },

        setLayerSmart(layerId: string, smart: SmartObjectData) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && l.kind === 'smart' ? { ...l, smart } : l
            );
            touch();
        },

        /** Only a raster layer has a colorize mask; its hints are the layer's pixels. */
        setLayerColorize(layerId: string, colorize: ColorizeMask | null) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && l.kind === 'raster' ? { ...l, colorize } : l
            );
            touch();
        },

        setLayerText(layerId: string, text: TextLayerData) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && l.kind === 'text' ? { ...l, text } : l
            );
            touch();
        },

        setLayerShape(layerId: string, shape: ShapeLayerData) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && l.kind === 'shape' ? { ...l, shape } : l
            );
            touch();
        },

        setLayerVector(layerId: string, content: VectorParams) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && isVectorLayer(l)
                    ? {
                          ...l,
                          text: l.text && content.text,
                          shape: l.shape && content.shape,
                          smart: l.smart && content.smart,
                          clone: l.clone && content.clone
                      }
                    : l
            );
            touch();
        },

        /** `rendered` is document-sized pixels; the store does not compute smart filters. */
        rasterizeLayer(layerId: string, rendered?: OffscreenCanvas) {
            const layer = state.layers.find((l) => l.id === layerId);
            if (!layer || !isVectorLayer(layer)) return;
            const canvas =
                rendered ?? rasterizeVector(layer, state.canvasWidth, state.canvasHeight);
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, kind: 'raster', canvas, ...NO_VECTOR } : l
            );
            touch();
        },

        removeLayer(layerId: string) {
            if (state.layers.length <= 1) return;
            const idx = state.layers.findIndex((l) => l.id === layerId);
            if (idx === -1) return;
            state.layers = settleClones(state.layers.filter((l) => l.id !== layerId));
            state.selectedLayerIds = state.selectedLayerIds.filter((id) => id !== layerId);
            if (state.activeLayerId === layerId) {
                state.activeLayerId =
                    state.layers[Math.min(idx, state.layers.length - 1)]?.id ?? null;
            }
            if (state.selectedLayerIds.length === 0 && state.activeLayerId) {
                state.selectedLayerIds = [state.activeLayerId];
            }
            touch();
        },

        duplicateLayer(layerId: string, copySuffix?: string) {
            const src = state.layers.find((l) => l.id === layerId);
            if (!src) return;

            let canvas: OffscreenCanvas | null = null;
            if (src.canvas) {
                canvas = new OffscreenCanvas(src.canvas.width, src.canvas.height);
                context2d(canvas).drawImage(src.canvas, 0, 0);
            }

            let mask: OffscreenCanvas | null = null;
            if (src.mask) {
                mask = new OffscreenCanvas(src.mask.width, src.mask.height);
                context2d(mask).drawImage(src.mask, 0, 0);
            }

            const dup: Layer = {
                ...src,
                id: crypto.randomUUID(),
                name: `${src.name} ${copySuffix ?? 'copy'}`,
                canvas,
                mask,
                linkId: null
            };

            const idx = state.layers.findIndex((l) => l.id === layerId);
            state.layers = [...state.layers.slice(0, idx + 1), dup, ...state.layers.slice(idx + 1)];
            state.activeLayerId = dup.id;
            state.selectedLayerIds = [dup.id];
            touch();
        },

        setActiveLayer(layerId: string) {
            state.activeLayerId = layerId;
            state.selectedLayerIds = [layerId];
        },

        /**
         * Runs `edit` with `layerId` active, then returns to the current layer unless `edit` chose
         * another one. The layer selection is untouched.
         */
        withActiveLayer(layerId: string | null, edit: () => void) {
            const current = state.activeLayerId;
            state.activeLayerId = layerId;
            try {
                edit();
            } finally {
                const chosen = state.activeLayerId !== layerId;
                if (!chosen) state.activeLayerId = current;
            }
        },

        /** Tools draw into the active layer; layer commands act on the selected layers. */
        toggleLayerSelection(layerId: string) {
            const selected = state.selectedLayerIds;
            if (selected.includes(layerId)) {
                if (selected.length === 1) return;
                state.selectedLayerIds = selected.filter((id) => id !== layerId);
                if (state.activeLayerId === layerId) {
                    state.activeLayerId = state.selectedLayerIds[0] ?? null;
                }
                return;
            }
            state.selectedLayerIds = [...selected, layerId];
            state.activeLayerId = layerId;
        },

        selectLayerRange(layerId: string) {
            const order = state.layers.map((layer) => layer.id);
            const from = order.indexOf(state.activeLayerId ?? layerId);
            const to = order.indexOf(layerId);
            if (from === -1 || to === -1) return;
            const [start, end] = from <= to ? [from, to] : [to, from];
            state.selectedLayerIds = order.slice(start, end + 1);
            state.activeLayerId = layerId;
        },

        /** Layers a command applies to: the selected ones, otherwise the active one. */
        selectedLayers(): Layer[] {
            const selected = new Set(state.selectedLayerIds);
            const picked = state.layers.filter((layer) => selected.has(layer.id));
            if (picked.length > 0) return picked;
            const active = state.layers.find((layer) => layer.id === state.activeLayerId);
            return active ? [active] : [];
        },

        setLayerVisibility(layerId: string, visible: boolean) {
            state.layers = state.layers.map((l) => (l.id === layerId ? { ...l, visible } : l));
            touch();
        },

        setLayerOpacity(layerId: string, opacity: number) {
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, opacity: Math.max(0, Math.min(100, opacity)) } : l
            );
            touch();
        },

        setLayerBlendMode(layerId: string, blendMode: BlendMode) {
            state.layers = state.layers.map((l) => (l.id === layerId ? { ...l, blendMode } : l));
            touch();
        },

        setLayerName(layerId: string, name: string) {
            state.layers = state.layers.map((l) => (l.id === layerId ? { ...l, name } : l));
            touch();
        },

        setLayerLockTransparency(layerId: string, lockTransparency: boolean) {
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, lockTransparency } : l
            );
            touch();
        },

        setLayerLockPosition(layerId: string, lockPosition: boolean) {
            state.layers = state.layers.map((l) => (l.id === layerId ? { ...l, lockPosition } : l));
            touch();
        },

        /** Existing links of these layers merge into one so a layer is never in two. */
        linkLayers(layerIds: string[]) {
            if (layerIds.length < 2) return;
            const joined = new Set(
                state.layers.filter((l) => layerIds.includes(l.id) && l.linkId).map((l) => l.linkId)
            );
            const linkId = crypto.randomUUID();
            state.layers = state.layers.map((l) =>
                layerIds.includes(l.id) || (l.linkId && joined.has(l.linkId)) ? { ...l, linkId } : l
            );
            touch();
        },

        /** A link of a single layer dissolves. */
        unlinkLayers(layerIds: string[]) {
            const layers = state.layers.map((l) =>
                layerIds.includes(l.id) ? { ...l, linkId: null } : l
            );
            state.layers = layers.map((l) =>
                l.linkId && !layers.some((other) => other.id !== l.id && other.linkId === l.linkId)
                    ? { ...l, linkId: null }
                    : l
            );
            touch();
        },

        linkedLayers(layerId: string): Layer[] {
            const linkId = state.layers.find((l) => l.id === layerId)?.linkId;
            if (!linkId) return [];
            return state.layers.filter((l) => l.id !== layerId && l.linkId === linkId);
        },

        /** Another layer is edited only through this, not in place; history takes the old canvas as the "before" side. */
        replaceLayerCanvas(layerId: string, canvas: OffscreenCanvas) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && l.kind === 'raster' ? { ...l, canvas } : l
            );
            touch();
        },

        setLayerLocked(layerId: string, locked: boolean) {
            state.layers = state.layers.map((l) => (l.id === layerId ? { ...l, locked } : l));
            touch();
        },

        /** @returns whether the layer moved. */
        moveLayer(layerId: string, direction: 'up' | 'down'): boolean {
            const next = steppedOrder(state.layers, state.layerGroups, layerId, direction);
            if (!next) return false;
            state.layers = groupedOrder(next, state.layerGroups);
            touch();
            return true;
        },

        /**
         * `null` when the layer can merge down. `group`: the merge would move pixels across a
         * group boundary, changing their opacity and blend mode.
         */
        mergeDownBlocker(layerId: string): 'none' | 'locked' | 'group' | null {
            const idx = state.layers.findIndex((l) => l.id === layerId);
            const lower = state.layers[idx - 1];
            if (idx <= 0 || !lower || lower.kind === 'adjustment') return 'none';
            if (lower.locked) return 'locked';
            if (lower.groupId !== state.layers[idx].groupId) return 'group';
            return null;
        },

        /**
         * `merged` is flattened by the caller with the on-screen compositing, including the
         * lower layer's effects and mask. The old canvas is the "before" side of the entry.
         */
        mergeLayerDown(layerId: string, merged: OffscreenCanvas) {
            if (this.mergeDownBlocker(layerId) !== null) return;
            const idx = state.layers.findIndex((l) => l.id === layerId);
            const lower = state.layers[idx - 1];

            state.layers = settleClones(
                state.layers
                    .filter((l) => l.id !== layerId)
                    .map((l) =>
                        l.id === lower.id
                            ? {
                                  ...l,
                                  kind: 'raster',
                                  canvas: merged,
                                  mask: null,
                                  maskEnabled: false,
                                  maskVisible: false,
                                  ...MASK_DEFAULTS,
                                  style: null,
                                  colorize: null,
                                  ...NO_VECTOR
                              }
                            : l
                    )
            );
            state.activeLayerId = lower.id;
            state.selectedLayerIds = [lower.id];
            touch();
        },

        /**
         * Opacities and blend modes are already baked into `merged`. If the group's effects
         * are baked too, `groupId` removes the layer from the group so they are not applied twice.
         */
        mergeLayers(
            targetId: string,
            layerIds: readonly string[],
            merged: OffscreenCanvas,
            groupId: string | null
        ) {
            const removed = new Set(layerIds.filter((id) => id !== targetId));
            const merging = state.layers
                .filter((l) => !removed.has(l.id))
                .map((l): Layer =>
                    l.id === targetId
                        ? {
                              ...l,
                              kind: 'raster',
                              canvas: merged,
                              mask: null,
                              maskEnabled: false,
                              maskVisible: false,
                              style: null,
                              opacity: 100,
                              blendMode: 'normal',
                              clipped: false,
                              adjustment: null,
                              colorize: null,
                              groupId,
                              ...NO_VECTOR
                          }
                        : l
                );
            const layers = settleClones(merging);
            state.layerGroups = groupsInUse(layers, state.layerGroups);
            state.layers = groupedOrder(layers, state.layerGroups);
            state.activeLayerId = targetId;
            state.selectedLayerIds = [targetId];
            touch();
        },

        /**
         * Moves the layer to the edge of its stack level without leaving its group.
         * @returns whether the layer moved.
         */
        moveLayerToEdge(layerId: string, direction: 'up' | 'down'): boolean {
            const next = edgeOrder(state.layers, state.layerGroups, layerId, direction);
            if (!next) return false;
            state.layers = groupedOrder(next, state.layerGroups);
            touch();
            return true;
        },

        /** Alt+`[`/`]` in Photoshop; with `extend` the neighbor is added to the selection. */
        selectNeighbourLayer(direction: 'up' | 'down', extend: boolean) {
            const index = state.layers.findIndex((l) => l.id === state.activeLayerId);
            const neighbour = state.layers[index + (direction === 'up' ? 1 : -1)];
            if (index === -1 || !neighbour) return;
            state.activeLayerId = neighbour.id;
            if (!extend) {
                state.selectedLayerIds = [neighbour.id];
            } else if (!state.selectedLayerIds.includes(neighbour.id)) {
                state.selectedLayerIds = [...state.selectedLayerIds, neighbour.id];
            }
        },

        /** Takes a matrix so a vector layer can apply it to its parameters and stay vector. */
        transformLayers(width: number, height: number, matrix: Affine, smooth = true) {
            const rebuilt = surfaceRebuilder(width, height, affineDraw(matrix, smooth));
            state.layers = state.layers.map((layer) => {
                const vector = isVectorLayer(layer)
                    ? documentTransformedVector(layer, matrix)
                    : null;
                return {
                    ...layer,
                    ...vector,
                    ...(vector && { smart: rebuilt.smart(vector.smart) }),
                    canvas: rebuilt.own(layer.canvas),
                    mask: rebuilt.own(layer.mask),
                    ...rebuilt.colorize(layer)
                };
            });
            state.canvasWidth = width;
            state.canvasHeight = height;
            state.geometryId = crypto.randomUUID();
            touch();
        },

        /** Vector layers are rasterized; the caller must confirm this. */
        warpLayers(
            width: number,
            height: number,
            draw: (target: OffscreenCanvasRenderingContext2D, source: OffscreenCanvas) => void,
            rendered: (layer: Layer, width: number, height: number) => OffscreenCanvas | null = (
                layer,
                docWidth,
                docHeight
            ) => rasterizeVector(layer, docWidth, docHeight)
        ) {
            const oldWidth = state.canvasWidth;
            const oldHeight = state.canvasHeight;
            const rebuilt = surfaceRebuilder(width, height, draw);
            state.layers = state.layers.map((layer) =>
                isVectorLayer(layer)
                    ? {
                          ...layer,
                          kind: 'raster',
                          ...NO_VECTOR,
                          canvas: rebuilt.own(rendered(layer, oldWidth, oldHeight)),
                          mask: rebuilt.own(layer.mask)
                      }
                    : {
                          ...layer,
                          canvas: rebuilt.own(layer.canvas),
                          mask: rebuilt.own(layer.mask),
                          ...rebuilt.colorize(layer)
                      }
            );
            state.canvasWidth = width;
            state.canvasHeight = height;
            state.geometryId = crypto.randomUUID();
            touch();
        },

        /** `surfaces` of `null` means the layer did not exist on this side of the entry and is removed. */
        setLayerPixels(layerId: string, surfaces: LayerSurfaces | null, metadata: LayerMetadata) {
            if (!surfaces) {
                state.layers = state.layers.filter((l) => l.id !== layerId);
                state.selectedLayerIds = state.selectedLayerIds.filter((id) => id !== layerId);
                if (state.activeLayerId === layerId) {
                    state.activeLayerId = state.layers[0]?.id ?? null;
                }
                return;
            }

            const surface = (data: ImageData | null): OffscreenCanvas | null => {
                if (!data) return null;
                const canvas = new OffscreenCanvas(data.width, data.height);
                context2d(canvas).putImageData(data, 0, 0);
                return canvas;
            };

            const canvas = surface(surfaces.image);
            const mask = surface(surfaces.mask);
            const existing = state.layers.find((l) => l.id === layerId);

            if (existing) {
                state.layers = state.layers.map((l) =>
                    l.id === layerId ? { ...l, ...metadata, canvas, mask } : l
                );
                return;
            }

            state.layers = [
                ...state.layers,
                {
                    id: layerId,
                    ...metadata,
                    canvas,
                    mask,
                    maskVisible: false
                }
            ];
        },

        /** Pixels are already distributed to layers by now; the entry diff describes them. */
        applyHistorySnapshot(entry: HistoryEntry) {
            const project = entry.projectSnapshot;
            const byId = new Map(state.layers.map((layer) => [layer.id, layer]));

            const ordered: Layer[] = [];
            for (const id of project.layerOrder) {
                const layer = byId.get(id);
                if (!layer) continue;
                const metadata = entry.layerSnapshots[id]?.metadata;
                ordered.push(metadata ? { ...layer, ...metadata } : layer);
            }

            state.layers = ordered;
            state.canvasWidth = project.canvasWidth;
            state.canvasHeight = project.canvasHeight;
            state.geometryId = project.geometryId;
            state.paths = project.paths ?? [];
            if (!state.paths.some((path) => path.id === state.activePathId)) {
                state.activePathId = state.paths[0]?.id ?? null;
            }
            const collapsed = new Map(state.layerGroups.map((g) => [g.id, g.collapsed]));
            state.layerGroups = project.layerGroups.map((group) => ({
                ...group,
                collapsed: collapsed.get(group.id) ?? group.collapsed
            }));
            state.guides = project.guides.map((guide) => ({ ...guide }));
            state.assistants = project.assistants;
            state.globalLight = project.globalLight;
            state.activeLayerId = ordered.some((l) => l.id === project.activeLayerId)
                ? project.activeLayerId
                : (ordered[0]?.id ?? null);
            state.selectedLayerIds = state.activeLayerId ? [state.activeLayerId] : [];
            refreshHistoryMemory();
        },

        /**
         * Not a document edit, but history navigation resets it; playback restores it via
         * [`restoreTravelView`].
         */
        travelView(): TravelView {
            return {
                activeLayerId: state.activeLayerId,
                selectedLayerIds: [...state.selectedLayerIds],
                activePathId: state.activePathId,
                shownMasks: state.layers.filter((l) => l.maskVisible).map((l) => l.id),
                collapsedGroups: state.layerGroups.filter((g) => g.collapsed).map((g) => g.id)
            };
        },

        restoreTravelView(view: TravelView) {
            const ids = new Set(state.layers.map((layer) => layer.id));
            if (view.activeLayerId && ids.has(view.activeLayerId)) {
                state.activeLayerId = view.activeLayerId;
            }
            state.selectedLayerIds = view.selectedLayerIds.filter((id) => ids.has(id));
            if (view.activePathId === null || state.paths.some((p) => p.id === view.activePathId)) {
                state.activePathId = view.activePathId;
            }
            const shown = new Set(view.shownMasks);
            state.layers = state.layers.map((layer) =>
                layer.maskVisible === shown.has(layer.id)
                    ? layer
                    : { ...layer, maskVisible: shown.has(layer.id) }
            );
            const collapsed = new Set(view.collapsedGroups);
            state.layerGroups = state.layerGroups.map((group) =>
                group.collapsed === collapsed.has(group.id)
                    ? group
                    : { ...group, collapsed: collapsed.has(group.id) }
            );
        },

        /**
         * The mask comes from the selection. The caller clears it ([`consumeSelection`]) because
         * one effect can add several layers under one selection.
         */
        addAdjustmentLayer(adjustment: Correction, name: string) {
            const mask = state.selection ? newLayerMask() : null;
            this.insertLayer(
                newLayer({
                    name,
                    kind: 'adjustment',
                    mask,
                    maskEnabled: mask !== null,
                    ...MASK_DEFAULTS,
                    adjustment
                })
            );
        },

        setLayerAdjustment(layerId: string, adjustment: Correction) {
            state.layers = state.layers.map((l) =>
                l.id === layerId && l.kind === 'adjustment' ? { ...l, adjustment } : l
            );
            touch();
        },

        setLayerStyle(layerId: string, style: LayerStyle | null) {
            state.layers = state.layers.map((l) => (l.id === layerId ? { ...l, style } : l));
            touch();
        },

        toggleLayerClipped(layerId: string) {
            const index = state.layers.findIndex((l) => l.id === layerId);
            if (index <= 0) return;
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, clipped: !l.clipped } : l
            );
            touch();
        },

        /** Without `ready` the mask comes from the selection, or reveals the whole layer. */
        addLayerMask(layerId: string, ready?: OffscreenCanvas) {
            const layer = state.layers.find((l) => l.id === layerId);
            if (!layer) return;
            const mask = ready ?? newLayerMask();
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, mask, maskEnabled: true, ...MASK_DEFAULTS } : l
            );
            state.maskTargetLayerId = layerId;
            touch();
        },

        /** Mask density and feather are layer properties, not mask pixels. */
        setLayerMaskProperties(
            layerId: string,
            properties: { density?: number; feather?: number }
        ) {
            state.layers = state.layers.map((l) => {
                if (l.id !== layerId) return l;
                return {
                    ...l,
                    ...normalizeMaskProperties(
                        properties.density ?? l.maskDensity,
                        properties.feather ?? l.maskFeather
                    )
                };
            });
            touch();
        },

        /** For a layer without pixels, such as an adjustment layer, the mask is always the target. */
        targetsMask(layer: Layer | null): boolean {
            if (!layer?.mask) return false;
            return !layer.canvas || state.maskTargetLayerId === layer.id;
        },

        setMaskTarget(layerId: string, mask: boolean) {
            state.maskTargetLayerId = mask ? layerId : null;
        },

        removeLayerMask(layerId: string) {
            state.layers = state.layers.map((l) =>
                l.id === layerId
                    ? { ...l, mask: null, maskEnabled: false, maskVisible: false, ...MASK_DEFAULTS }
                    : l
            );
            touch();
        },

        toggleLayerMask(layerId: string) {
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, maskEnabled: !l.maskEnabled } : l
            );
            touch();
        },

        toggleMaskVisible(layerId: string) {
            state.layers = state.layers.map((l) =>
                l.id === layerId ? { ...l, maskVisible: !l.maskVisible } : l
            );
        },

        getActiveLayer(): Layer | null {
            return state.layers.find((l) => l.id === state.activeLayerId) ?? null;
        },

        /** Pass-through blending, as in Photoshop: layers look the same as before grouping. */
        addLayerGroup(name?: string): LayerGroup {
            const group: LayerGroup = {
                id: crypto.randomUUID(),
                name: name ?? `Group ${state.layerGroups.length + 1}`,
                visible: true,
                collapsed: false,
                opacity: 100,
                blendMode: 'pass-through',
                parentId: null
            };
            state.layerGroups = [...state.layerGroups, group];
            touch();
            return group;
        },

        reorderLayers(order: Layer[]) {
            state.layers = groupedOrder(order, state.layerGroups);
            touch();
        },

        /** Layers and nested groups move up one level. */
        removeLayerGroup(groupId: string) {
            const group = state.layerGroups.find((g) => g.id === groupId);
            const parentId = group?.parentId ?? null;
            state.layers = state.layers.map((l) =>
                l.groupId === groupId ? { ...l, groupId: parentId } : l
            );
            state.layerGroups = state.layerGroups
                .filter((g) => g.id !== groupId)
                .map((g) => (g.parentId === groupId ? { ...g, parentId } : g));
            touch();
        },

        setGroupName(groupId: string, name: string) {
            state.layerGroups = state.layerGroups.map((g) =>
                g.id === groupId ? { ...g, name } : g
            );
            touch();
        },

        /** Cycles are rejected; they would send the tree walk during flattening into a loop. */
        setGroupParent(groupId: string, parentId: string | null) {
            if (groupId === parentId) return;
            const byId = new Map(state.layerGroups.map((g) => [g.id, g]));
            for (let at = parentId; at; at = byId.get(at)?.parentId ?? null) {
                if (at === groupId) return;
            }
            state.layerGroups = state.layerGroups.map((g) =>
                g.id === groupId ? { ...g, parentId } : g
            );
            state.layers = groupedOrder(state.layers, state.layerGroups);
            touch();
        },

        /** A layer moves to the group's contents; a scattered group moves to the top layer. */
        assignLayerToGroup(layerId: string, groupId: string | null) {
            state.layers = groupedOrder(
                state.layers.map((l) => (l.id === layerId ? { ...l, groupId } : l)),
                state.layerGroups
            );
            touch();
        },

        toggleGroupCollapsed(groupId: string) {
            state.layerGroups = state.layerGroups.map((g) =>
                g.id === groupId ? { ...g, collapsed: !g.collapsed } : g
            );
        },

        addRecentColor(color: string) {
            const normalized = color.toUpperCase();
            const filtered = state.recentColors.filter((c) => c !== normalized);
            state.recentColors = [normalized, ...filtered].slice(0, 16);
        },

        addGuide(orientation: 'horizontal' | 'vertical', position: number) {
            const guide: Guide = {
                id: crypto.randomUUID(),
                orientation,
                position
            };
            state.guides = [...state.guides, guide];
            touch();
        },

        setGlobalLight(light: GlobalLight) {
            if (sameGlobalLight(light, state.globalLight)) return;
            state.globalLight = { ...light };
            touch();
        },

        setGuides(guides: Guide[]) {
            state.guides = guides;
            touch();
        },

        removeGuide(guideId: string) {
            state.guides = state.guides.filter((g) => g.id !== guideId);
            touch();
        },

        /** A gesture like a brush stroke: the entry that closes it creates the revision. */
        updateGuidePosition(guideId: string, position: number) {
            state.guides = state.guides.map((g) => (g.id === guideId ? { ...g, position } : g));
        },

        clearGuides() {
            state.guides = [];
            touch();
        },

        toggleGuidesVisible() {
            state.guidesVisible = !state.guidesVisible;
        },

        setAssistants(assistants: Assistant[]) {
            state.assistants = assistants;
            touch();
        },

        /** A gesture without a revision; the guide is replaced by a new object because history entries reference the old ones. */
        reshapeAssistant(assistantId: string, points: Point[]) {
            state.assistants = state.assistants.map((item) =>
                item.id === assistantId ? { ...item, points } : item
            );
        },

        toggleAssistantsVisible() {
            state.assistantsVisible = !state.assistantsVisible;
        },

        toggleRulersVisible() {
            state.rulersVisible = !state.rulersVisible;
        }
    };
}

export const designerStore = createDesignerStore();

linkDesignerDocument({
    hasUnsavedChanges: () => designerStore.state.hasUnsavedChanges,
    deactivate: () => designerStore.deactivate()
});
