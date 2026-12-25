import { designerStore } from '#lib/stores/designer.svelte.js';
import type {
    GlobalLight,
    HistoryActionOptions,
    HistoryEntry,
    HistorySnapshot,
    HistorySource,
    HistorySourcePixels,
    Layer,
    LayerGroup,
    LayerMetadata,
    LayerPixels,
    LayerSnapshot,
    LayerSurfaces,
    PixelRect,
    ProjectSnapshot,
    SelectionData,
    SnapshotLayer,
    TilePatch
} from '#lib/types/designer.js';
import { sameSelection } from '../selection';
import {
    addRect,
    isWorthTiling,
    putTilePatches,
    readTilePatches,
    tileGrid,
    type TileGrid
} from './tiles';
import type { CompositeDamage } from '../canvasCompositor';
import { unionRect } from '../pixelRect';
import { bumpLayerPixels, layerPixelRevision } from '../pixelRevisions';
import { maskDensity, maskFeather } from '../maskProperties';

export type Surface = 'image' | 'mask';

export interface HistoryOps {
    markDirty(rect: PixelRect, surface?: Surface): void;
    /** Drops the open step without recording it. */
    discardStep(): void;
    saveHistoryState(action: string, options?: HistoryActionOptions): void;
    /** Records a selection-only step, compared with the current step's selection. */
    commitSelection(selection: SelectionData | null, action: string, merge?: string): void;
    applyTransition(from: number, to: number): void;
    /** Resets the mirror to the active layer; called when it changes. */
    syncMirror(): void;
    /** Starts a new document. */
    reset(): void;
    /** Snapshot of the document; unchanged layer pixels share the previous snapshot's buffers. */
    captureSnapshot(name: string): HistorySnapshot;
    /** Restores a snapshot as a new, undoable history step. */
    restoreSnapshot(snapshot: HistorySnapshot): void;
    /** Pixels of layer `layerId` in state `source`, for the history brush. */
    sourcePixels(source: HistorySource | null, layerId: string): HistorySourcePixels;
}

export interface HistoryOpsDeps {
    docSize(): { width: number; height: number };
    resizeDoc(width: number, height: number): void;
    /** Recomposites after layer pixels change: only `damage` if given, everything otherwise. */
    composite(damage?: CompositeDamage): void;
    /** Discards an unfinished stroke. */
    clearOverlay(): void;
}

/** Context of a read-mostly canvas, which keeps it in process memory. */
function readableContext(canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D | null {
    return canvas.getContext('2d', { willReadFrequently: true });
}

function fullFrame(canvas: OffscreenCanvas | null): ImageData | null {
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
    return canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height) ?? null;
}

function surfacesOf(image: OffscreenCanvas | null, mask: OffscreenCanvas | null): LayerSurfaces {
    return { image: fullFrame(image), mask: fullFrame(mask) };
}

function canvasOf(data: ImageData): OffscreenCanvas {
    const canvas = new OffscreenCanvas(data.width, data.height);
    readableContext(canvas)?.putImageData(data, 0, 0);
    return canvas;
}

/** Current document structure, stored whole by every step and snapshot. */
function currentProject(width: number, height: number): ProjectSnapshot {
    const state = designerStore.state;
    return {
        layerOrder: state.layers.map((l) => l.id),
        activeLayerId: state.activeLayerId || '',
        canvasWidth: width,
        canvasHeight: height,
        geometryId: state.geometryId,
        paths: state.paths,
        layerGroups: state.layerGroups.map((group) => ({ ...group })),
        guides: state.guides.map((guide) => ({ ...guide })),
        assistants: state.assistants,
        globalLight: state.globalLight
    };
}

function metadataOf(layer: Layer): LayerMetadata {
    return {
        kind: layer.kind,
        name: layer.name,
        visible: layer.visible,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        locked: layer.locked,
        lockTransparency: layer.lockTransparency ?? false,
        lockPosition: layer.lockPosition ?? false,
        linkId: layer.linkId ?? null,
        maskEnabled: layer.maskEnabled,
        maskDensity: maskDensity(layer),
        maskFeather: maskFeather(layer),
        clipped: layer.clipped,
        adjustment: layer.adjustment,
        text: layer.text,
        shape: layer.shape,
        smart: layer.smart,
        clone: layer.clone ?? null,
        colorize: layer.colorize ?? null,
        style: layer.style,
        groupId: layer.groupId
    };
}

/** Everything in the structure that affects compositing; names and locks are excluded. */
function signatureOf(
    order: readonly string[],
    metadata: (layerId: string) => LayerMetadata | undefined,
    groups: readonly LayerGroup[],
    width: number,
    height: number,
    light: GlobalLight
): string {
    return JSON.stringify({
        order,
        width,
        height,
        light,
        layers: order.map((id) => {
            const fields = metadata(id);
            return (
                fields && {
                    ...fields,
                    name: undefined,
                    locked: undefined,
                    lockTransparency: undefined,
                    lockPosition: undefined,
                    linkId: undefined,
                    smart: fields.smart && {
                        ...fields.smart,
                        source: fields.smart.source.id,
                        filterMask: fields.smart.filterMask?.id ?? null
                    },
                    colorize: fields.colorize && {
                        ...fields.colorize,
                        result: fields.colorize.result?.id ?? null
                    }
                }
            );
        }),
        groups: groups.map((group) => [
            group.id,
            group.visible,
            group.opacity,
            group.blendMode,
            group.parentId
        ])
    });
}

function entrySignature(entry: HistoryEntry): string {
    const project = entry.projectSnapshot;
    return signatureOf(
        project.layerOrder,
        (id) => entry.layerSnapshots[id]?.metadata,
        project.layerGroups,
        project.canvasWidth,
        project.canvasHeight,
        project.globalLight
    );
}

/** Whether `entry` changes the composite relative to `previous`. */
export function changesComposite(previous: HistoryEntry, entry: HistoryEntry): boolean {
    return (
        Object.values(entry.layerSnapshots).some(
            (snapshot) => snapshot.pixels.kind !== 'unchanged'
        ) || entrySignature(previous) !== entrySignature(entry)
    );
}

/** Damage of a transition over `entries`: `null` if nothing changed, `undefined` if full. */
function tileDamage(entries: readonly HistoryEntry[]): CompositeDamage | null | undefined {
    let rect: PixelRect | null = null;
    const layerIds = new Set<string>();
    for (const entry of entries) {
        for (const snapshot of Object.values(entry.layerSnapshots)) {
            const pixels = snapshot.pixels;
            if (pixels.kind === 'unchanged') continue;
            if (pixels.kind !== 'tiles') return undefined;
            for (const patch of [...pixels.image, ...pixels.mask]) {
                rect = unionRect(rect, {
                    x: patch.x,
                    y: patch.y,
                    width: patch.before.width,
                    height: patch.before.height
                });
                layerIds.add(snapshot.layerId);
            }
        }
    }
    return rect ? { rect, layerIds: [...layerIds] } : null;
}

/** Layer as it was when the current edit began. */
interface PreEditLayer {
    canvas: OffscreenCanvas | null;
    mask: OffscreenCanvas | null;
    metadata: LayerMetadata;
}

export function createHistoryOps(deps: HistoryOpsDeps): HistoryOps {
    /** Copy of the active layer at the previous step; the `before` source for in-place edits. */
    let mirrorLayerId: string | null = null;
    let mirrorImage: OffscreenCanvas | null = null;
    let mirrorMask: OffscreenCanvas | null = null;

    /** Layers at the start of an edit by canvas reference; a rebuilt layer keeps its old canvas. */
    let preEdit = new Map<string, PreEditLayer>();

    const dirty: Record<Surface, Set<number>> = { image: new Set(), mask: new Set() };
    /** The first mark of a step arrives before the edit and refreshes a stale mirror. */
    let stepOpen = false;

    function copyOf(
        into: OffscreenCanvas | null,
        source: OffscreenCanvas | null
    ): OffscreenCanvas | null {
        if (!source || source.width === 0 || source.height === 0) return null;
        let target = into;
        if (!target || target.width !== source.width || target.height !== source.height) {
            target = new OffscreenCanvas(source.width, source.height);
        }
        const ctx = readableContext(target);
        if (!ctx) return null;
        ctx.clearRect(0, 0, target.width, target.height);
        ctx.drawImage(source, 0, 0);
        return target;
    }

    function syncMirror(): void {
        const layer = designerStore.getActiveLayer();
        mirrorLayerId = layer?.id ?? null;
        mirrorImage = copyOf(mirrorImage, layer?.canvas ?? null);
        mirrorMask = copyOf(mirrorMask, layer?.mask ?? null);
    }

    function mirrorIsStale(): boolean {
        const layer = designerStore.getActiveLayer();
        if (!layer?.canvas) return mirrorLayerId !== null;
        return (
            layer.id !== mirrorLayerId ||
            !mirrorImage ||
            mirrorImage.width !== layer.canvas.width ||
            mirrorImage.height !== layer.canvas.height ||
            !!layer.mask !== !!mirrorMask
        );
    }

    function armPreEdit(): void {
        preEdit = new Map();
        for (const layer of designerStore.state.layers) {
            preEdit.set(layer.id, {
                canvas: layer.canvas,
                mask: layer.mask,
                metadata: metadataOf(layer)
            });
        }
    }

    function markDirty(rect: PixelRect, surface: Surface = 'image'): void {
        const { width, height } = deps.docSize();
        if (width === 0 || height === 0) return;
        if (!stepOpen) {
            if (mirrorIsStale()) syncMirror();
            stepOpen = true;
        }
        addRect(dirty[surface], rect, tileGrid(width, height));
    }

    /**
     * Pixels before the step: the mirror for the active layer, else the pre-edit canvas. A layer
     * without its own pixels has only a mask in the mirror.
     */
    function beforeOf(layer: Layer): {
        image: OffscreenCanvas | null;
        mask: OffscreenCanvas | null;
    } | null {
        if (layer.id === mirrorLayerId && (mirrorImage || mirrorMask)) {
            return { image: mirrorImage, mask: mirrorMask };
        }
        const shot = preEdit.get(layer.id);
        return shot ? { image: shot.canvas, mask: shot.mask } : null;
    }

    function tiledPixels(
        layer: Layer,
        grid: TileGrid,
        width: number,
        height: number
    ): LayerPixels | null {
        if (!stepOpen || layer.id !== mirrorLayerId || !mirrorImage || !layer.canvas) return null;
        if (!isWorthTiling(dirty.image.size + dirty.mask.size, grid)) return null;

        const mirrorCtx = readableContext(mirrorImage);
        const layerCtx = layer.canvas.getContext('2d');
        if (!mirrorCtx || !layerCtx) return null;

        const image = readTilePatches(mirrorCtx, layerCtx, dirty.image, grid, width, height);

        let mask: TilePatch[] = [];
        const maskMirrorCtx = mirrorMask ? readableContext(mirrorMask) : null;
        const maskCtx = layer.mask?.getContext('2d');
        if (dirty.mask.size > 0 && maskMirrorCtx && maskCtx) {
            mask = readTilePatches(maskMirrorCtx, maskCtx, dirty.mask, grid, width, height);
        }

        putTilePatches(mirrorCtx, image, 'after');
        if (maskMirrorCtx) putTilePatches(maskMirrorCtx, mask, 'after');

        return { kind: 'tiles', image, mask };
    }

    /** Reuses the previous step's full frame as `before`, so history keeps one copy. */
    function beforeSurfaces(layerId: string, previous: HistoryEntry | undefined) {
        const pixels = previous?.layerSnapshots[layerId]?.pixels;
        return pixels?.kind === 'full' ? pixels.after : undefined;
    }

    function fullPixels(
        layer: Layer,
        isNew: boolean,
        previous: HistoryEntry | undefined
    ): LayerPixels {
        const before = isNew ? null : beforeOf(layer);
        return {
            kind: 'full',
            before:
                before &&
                (beforeSurfaces(layer.id, previous) ?? surfacesOf(before.image, before.mask)),
            after: surfacesOf(layer.canvas, layer.mask)
        };
    }

    function pixelsFor(
        layer: Layer,
        rewritten: Set<string>,
        grid: TileGrid,
        width: number,
        height: number,
        previous: HistoryEntry | undefined
    ): LayerPixels {
        const shot = preEdit.get(layer.id);
        const isNew = !shot;
        const rebuilt = !!shot && shot.canvas !== layer.canvas;

        if (!isNew && !rebuilt) {
            if (!rewritten.has(layer.id)) return { kind: 'unchanged' };
            // Tiles describe edits within the same surfaces, not a mask added, removed or replaced.
            const tiles = shot.mask === layer.mask ? tiledPixels(layer, grid, width, height) : null;
            if (tiles) return tiles;
        }
        return fullPixels(layer, isNew, previous);
    }

    function closeStep(): void {
        dirty.image.clear();
        dirty.mask.clear();
        stepOpen = false;
    }

    function saveHistoryState(action: string, options?: HistoryActionOptions): void {
        const { width, height } = deps.docSize();
        const layers = designerStore.state.layers;
        const activeId = designerStore.state.activeLayerId;
        // An empty `layerIds` means no pixels changed; omitted means the active layer changed.
        const rewritten = new Set(options?.layerIds ?? (activeId ? [activeId] : []));
        const grid = tileGrid(width, height);
        const previous = designerStore.state.history[designerStore.state.historyIndex];

        // The first step is never undone or redone, so it needs no pixels.
        const isBase = designerStore.state.history.length === 0;

        const snapshots: Record<string, LayerSnapshot> = {};
        for (const layer of layers) {
            snapshots[layer.id] = {
                layerId: layer.id,
                metadata: metadataOf(layer),
                pixels: isBase
                    ? { kind: 'unchanged' }
                    : pixelsFor(layer, rewritten, grid, width, height, previous)
            };
        }

        if (!isBase) {
            for (const [id, shot] of preEdit) {
                if (snapshots[id]) continue;
                snapshots[id] = {
                    layerId: id,
                    metadata: previous?.layerSnapshots[id]?.metadata ?? shot.metadata,
                    pixels: {
                        kind: 'full',
                        before: beforeSurfaces(id, previous) ?? surfacesOf(shot.canvas, shot.mask),
                        after: null
                    }
                };
            }
        }

        for (const snapshot of Object.values(snapshots)) {
            if (snapshot.pixels.kind !== 'unchanged') bumpLayerPixels(snapshot.layerId);
        }

        designerStore.pushHistory({
            action: { key: action, values: options?.values },
            layerSnapshots: snapshots,
            projectSnapshot: currentProject(width, height),
            selection: designerStore.state.selection,
            quickMask: designerStore.state.quickMask,
            mergeKey: options?.merge
        });

        closeStep();
        // After a full snapshot the mirror still holds the pre-edit state.
        const activePixels = activeId ? snapshots[activeId]?.pixels.kind : undefined;
        if (mirrorIsStale() || activePixels === 'full' || activePixels === undefined) {
            syncMirror();
        }
        armPreEdit();
    }

    function commitSelection(
        selection: SelectionData | null,
        action: string,
        merge?: string
    ): void {
        designerStore.setSelection(selection);
        const recorded = designerStore.state.history[designerStore.state.historyIndex];
        if (!recorded) return;
        if (sameSelection(recorded.selection ?? null, designerStore.state.selection)) return;
        saveHistoryState(action, { layerIds: [], merge });
    }

    function compositingSignature(): string {
        const { layers, layerGroups } = designerStore.state;
        const byId = new Map(layers.map((layer) => [layer.id, layer]));
        const { width, height } = deps.docSize();
        return signatureOf(
            layers.map((layer) => layer.id),
            (id) => {
                const layer = byId.get(id);
                return layer && metadataOf(layer);
            },
            layerGroups,
            width,
            height,
            designerStore.state.globalLight
        );
    }

    function applySide(entry: HistoryEntry, side: 'before' | 'after'): void {
        for (const snapshot of Object.values(entry.layerSnapshots)) {
            const pixels = snapshot.pixels;
            if (pixels.kind === 'unchanged') continue;
            bumpLayerPixels(snapshot.layerId);

            if (pixels.kind === 'tiles') {
                const layer = designerStore.state.layers.find((l) => l.id === snapshot.layerId);
                const layerCtx = layer?.canvas?.getContext('2d');
                if (layerCtx) putTilePatches(layerCtx, pixels.image, side);
                const maskCtx = layer?.mask?.getContext('2d');
                if (maskCtx) putTilePatches(maskCtx, pixels.mask, side);
                continue;
            }

            designerStore.setLayerPixels(snapshot.layerId, pixels[side], snapshot.metadata);
        }
    }

    function resizeTo(entry: HistoryEntry | undefined): void {
        if (!entry) return;
        const { canvasWidth, canvasHeight } = entry.projectSnapshot;
        const size = deps.docSize();
        if (canvasWidth !== size.width || canvasHeight !== size.height) {
            deps.resizeDoc(canvasWidth, canvasHeight);
        }
    }

    function applyTransition(from: number, to: number): void {
        const history = designerStore.state.history;
        const target = history[to];
        if (!target || from === to) return;

        deps.clearOverlay();

        const sameStructure = compositingSignature() === entrySignature(target);
        const traversed: HistoryEntry[] = [];
        if (to < from) {
            for (let i = Math.min(from, history.length - 1); i > to; i--) {
                resizeTo(history[i - 1]);
                applySide(history[i], 'before');
                traversed.push(history[i]);
            }
        } else {
            for (let i = Math.max(from, -1) + 1; i <= to; i++) {
                resizeTo(history[i]);
                applySide(history[i], 'after');
                traversed.push(history[i]);
            }
        }

        designerStore.applyHistorySnapshot(target);
        designerStore.setSelection(target.selection ?? null);
        designerStore.setQuickMask(target.quickMask ?? false);

        closeStep();
        syncMirror();
        armPreEdit();

        const damage = sameStructure ? tileDamage(traversed) : undefined;
        if (damage === null) return;
        deps.composite(damage);
    }

    function captureSnapshot(name: string): HistorySnapshot {
        const { width, height } = deps.docSize();
        const unchanged = new Map<string, SnapshotLayer>();
        for (const snapshot of designerStore.state.historySnapshots) {
            for (const [id, saved] of Object.entries(snapshot.layers)) {
                if (saved.revision === layerPixelRevision(id)) unchanged.set(id, saved);
            }
        }

        const layers: Record<string, SnapshotLayer> = {};
        for (const layer of designerStore.state.layers) {
            layers[layer.id] = {
                metadata: metadataOf(layer),
                surfaces: unchanged.get(layer.id)?.surfaces ?? surfacesOf(layer.canvas, layer.mask),
                revision: layerPixelRevision(layer.id)
            };
        }
        return {
            id: crypto.randomUUID(),
            name,
            timestamp: Date.now(),
            layers,
            projectSnapshot: currentProject(width, height),
            selection: designerStore.state.selection
        };
    }

    function restoreSnapshot(snapshot: HistorySnapshot): void {
        const previous = designerStore.state.history[designerStore.state.historyIndex];
        const current = new Map(designerStore.state.layers.map((layer) => [layer.id, layer]));
        const before = (layer: Layer) =>
            beforeSurfaces(layer.id, previous) ?? surfacesOf(layer.canvas, layer.mask);

        const snapshots: Record<string, LayerSnapshot> = {};
        for (const [id, saved] of Object.entries(snapshot.layers)) {
            const layer = current.get(id);
            snapshots[id] = {
                layerId: id,
                metadata: saved.metadata,
                pixels:
                    layer && layerPixelRevision(id) === saved.revision
                        ? { kind: 'unchanged' }
                        : {
                              kind: 'full',
                              before: layer ? before(layer) : null,
                              after: saved.surfaces
                          }
            };
        }
        for (const layer of current.values()) {
            if (snapshots[layer.id]) continue;
            snapshots[layer.id] = {
                layerId: layer.id,
                metadata: metadataOf(layer),
                pixels: { kind: 'full', before: before(layer), after: null }
            };
        }

        designerStore.pushHistory({
            action: { key: 'snapshotRestore', values: { name: snapshot.name } },
            layerSnapshots: snapshots,
            projectSnapshot: snapshot.projectSnapshot,
            selection: snapshot.selection
        });
        const index = designerStore.state.historyIndex;
        applyTransition(index - 1, index);
    }

    /** Rebuilds a layer's pixels at a history step on a copy; the document is untouched. */
    function sourcePixels(source: HistorySource | null, layerId: string): HistorySourcePixels {
        const { width, height } = deps.docSize();
        const sameSize = (project: ProjectSnapshot) =>
            project.canvasWidth === width && project.canvasHeight === height;

        if (source?.kind === 'snapshot') {
            const snapshot = designerStore.state.historySnapshots.find(
                (item) => item.id === source.snapshotId
            );
            if (!snapshot) return { kind: 'missing' };
            if (!sameSize(snapshot.projectSnapshot)) return { kind: 'size' };
            const image = snapshot.layers[layerId]?.surfaces.image;
            return image ? { kind: 'ready', image: canvasOf(image) } : { kind: 'missing' };
        }

        const history = designerStore.state.history;
        const target = source ? history.findIndex((entry) => entry.id === source.entryId) : 0;
        const entry = history[target];
        if (!entry) return { kind: 'missing' };
        if (!sameSize(entry.projectSnapshot)) return { kind: 'size' };
        if (!entry.projectSnapshot.layerOrder.includes(layerId)) return { kind: 'missing' };

        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        let work = copyOf(null, layer?.canvas ?? null);
        const step = (at: HistoryEntry, side: 'before' | 'after') => {
            const pixels = at.layerSnapshots[layerId]?.pixels;
            if (!pixels || pixels.kind === 'unchanged') return;
            if (pixels.kind === 'tiles') {
                const ctx = work && readableContext(work);
                if (ctx) putTilePatches(ctx, pixels.image, side);
                return;
            }
            const image = pixels[side]?.image;
            work = image ? canvasOf(image) : null;
        };
        const current = designerStore.state.historyIndex;
        for (let i = current; i > target; i--) step(history[i], 'before');
        for (let i = current + 1; i <= target; i++) step(history[i], 'after');
        return work ? { kind: 'ready', image: work } : { kind: 'missing' };
    }

    return {
        markDirty,
        discardStep: closeStep,
        saveHistoryState,
        commitSelection,
        applyTransition,
        syncMirror,
        captureSnapshot,
        restoreSnapshot,
        sourcePixels,
        reset() {
            closeStep();
            mirrorLayerId = null;
            mirrorImage = null;
            mirrorMask = null;
            preEdit = new Map();
        }
    };
}
