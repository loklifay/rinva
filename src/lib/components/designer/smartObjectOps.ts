import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Layer, SmartFilter, SmartObjectData } from '#lib/types/designer.js';
import { context2d } from './canvas2d';
import { compositeLayerSubset } from './canvasCompositor';
import type { Correction } from './corrections';
import type { HistoryPush } from './layerOps.svelte';
import { selectionAlphaCanvas } from './selection';
import {
    MAX_SMART_FILTERS,
    cropCanvas,
    newSmartFilter,
    newSmartObject,
    opaqueBounds,
    renderedLayerCanvas,
    sharedSurface,
    sourceCanvas,
    withSmartSource
} from './smartObjects';
import { translation } from './vectorLayers';

/** Smart object commands; every edit replaces the whole immutable description held by history. */

function smartLayer(layerId: string): (Layer & { smart: SmartObjectData }) | null {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    return layer?.kind === 'smart' && layer.smart
        ? (layer as Layer & { smart: SmartObjectData })
        : null;
}

/** A single layer converts only if it has pixels; nesting would just rasterize its filters. */
export function canConvertToSmartObject(layers: readonly Layer[]): boolean {
    if (layers.length > 1) return true;
    const [layer] = layers;
    return (
        layer?.kind === 'raster' ||
        layer?.kind === 'text' ||
        layer?.kind === 'shape' ||
        layer?.kind === 'clone'
    );
}

/**
 * A single layer keeps its mask, style, opacity, blend mode and clipping outside; several are
 * flattened into one source at the top layer's place. Returns whether anything was converted.
 */
export function convertToSmartObject(layers: readonly Layer[], history: HistoryPush): boolean {
    if (!canConvertToSmartObject(layers)) return false;
    const { canvasWidth: width, canvasHeight: height } = designerStore.state;
    const single = layers.length === 1 ? layers[0] : null;
    const flat = single
        ? (single.canvas ?? renderedLayerCanvas(single, width, height))
        : compositeLayerSubset(layers, width, height);
    const bounds = flat && opaqueBounds(flat);
    if (!flat || !bounds) return false;

    const smart = newSmartObject(cropCanvas(flat, bounds), translation(bounds.x, bounds.y));
    const top = layers.at(-1);
    if (!top) return false;
    const base: Layer = single ?? {
        ...top,
        opacity: 100,
        blendMode: 'normal',
        mask: null,
        maskEnabled: false,
        clipped: false,
        style: null,
        adjustment: null
    };
    designerStore.replaceLayers(
        layers.map((layer) => layer.id),
        {
            ...base,
            id: crypto.randomUUID(),
            kind: 'smart',
            canvas: null,
            maskVisible: false,
            adjustment: null,
            text: null,
            shape: null,
            smart,
            clone: null
        }
    );
    history('smartConvert', { layerIds: [] });
    return true;
}

/** Centers the new source on the old one and breaks the file link, which would restore the old. */
export function replaceSmartContents(
    layerId: string,
    image: CanvasImageSource,
    imageWidth: number,
    imageHeight: number,
    history: HistoryPush
): void {
    const layer = smartLayer(layerId);
    if (!layer || imageWidth <= 0 || imageHeight <= 0) return;
    const source = sourceCanvas(image, imageWidth, imageHeight);
    designerStore.setLayerSmart(layerId, { ...withSmartSource(layer.smart, source), link: null });
    history('smartReplace', { layerIds: [] });
}

/** A smart filter not yet recorded in history because its dialog is open. */
export interface PendingSmartFilter {
    layerId: string;
    filterId: string;
    commit(history: HistoryPush): void;
    /** Removes the filter and restores the modified flag. */
    cancel(): void;
}

/**
 * Adds a filter at the top; the history step is written on confirm. Without a filter mask the
 * selection becomes it; an existing mask is shared by all filters and ignores the selection.
 */
export function beginSmartFilter(
    layerId: string,
    correction: Correction
): PendingSmartFilter | null {
    const layer = smartLayer(layerId);
    if (!layer || layer.smart.filters.length >= MAX_SMART_FILTERS) return null;
    const before = layer.smart;
    const { selection, quickMask } = designerStore.state;
    const masks = !before.filterMask && selection !== null;
    const revert = designerStore.beginPreview();
    const filter = newSmartFilter(correction);
    designerStore.setLayerSmart(layerId, {
        ...before,
        filters: [...before.filters, filter],
        ...(masks ? { filterMask: sharedSurface(newFilterMask()), filterMaskEnabled: true } : {})
    });
    if (masks) designerStore.consumeSelection();
    return {
        layerId,
        filterId: filter.id,
        commit(history) {
            history('smartFilterAdd', { layerIds: [] });
        },
        cancel() {
            designerStore.setLayerSmart(layerId, before);
            designerStore.setSelection(selection);
            designerStore.setQuickMask(quickMask);
            revert();
        }
    };
}

export function smartFilterOf(layerId: string, filterId: string): SmartFilter | null {
    return smartLayer(layerId)?.smart.filters.find((filter) => filter.id === filterId) ?? null;
}

/** Edits filter fields without a history step, for the dialog's live preview. */
export function patchSmartFilter(
    layerId: string,
    filterId: string,
    patch: Partial<Omit<SmartFilter, 'id'>>
): void {
    const layer = smartLayer(layerId);
    if (!layer) return;
    designerStore.setLayerSmart(layerId, {
        ...layer.smart,
        filters: layer.smart.filters.map((filter) =>
            filter.id === filterId ? { ...filter, ...patch } : filter
        )
    });
}

export function toggleSmartFilterVisible(
    layerId: string,
    filterId: string,
    history: HistoryPush
): void {
    const filter = smartFilterOf(layerId, filterId);
    if (!filter) return;
    patchSmartFilter(layerId, filterId, { visible: !filter.visible });
    history('smartFilterVisibility', { layerIds: [] });
}

/** Toggles the whole smart filter list. */
export function toggleSmartFiltersVisible(layerId: string, history: HistoryPush): void {
    const layer = smartLayer(layerId);
    if (!layer) return;
    designerStore.setLayerSmart(layerId, {
        ...layer.smart,
        filtersVisible: !layer.smart.filtersVisible
    });
    history('smartFilterVisibility', { layerIds: [] });
}

export function removeSmartFilter(layerId: string, filterId: string, history: HistoryPush): void {
    const layer = smartLayer(layerId);
    if (!layer) return;
    designerStore.setLayerSmart(layerId, {
        ...layer.smart,
        filters: layer.smart.filters.filter((filter) => filter.id !== filterId)
    });
    history('smartFilterDelete', { layerIds: [] });
}

/** Moves the filter to `index` in the bottom-to-top list. */
export function moveSmartFilter(
    layerId: string,
    filterId: string,
    index: number,
    history: HistoryPush
): void {
    const layer = smartLayer(layerId);
    if (!layer) return;
    const filters = [...layer.smart.filters];
    const from = filters.findIndex((filter) => filter.id === filterId);
    const to = Math.max(0, Math.min(filters.length - 1, index));
    if (from < 0 || from === to) return;
    const [moved] = filters.splice(from, 1);
    filters.splice(to, 0, moved);
    designerStore.setLayerSmart(layerId, { ...layer.smart, filters });
    history('smartFilterOrder', { layerIds: [] });
}

function filterMaskCanvas(
    paint: (ctx: OffscreenCanvasRenderingContext2D) => void
): OffscreenCanvas {
    const { canvasWidth: width, canvasHeight: height } = designerStore.state;
    const canvas = new OffscreenCanvas(width, height);
    paint(context2d(canvas));
    return canvas;
}

/** Adds or removes the filter mask; a new one takes the selection's shape, else reveals all. */
export function toggleSmartFilterMask(layerId: string, history: HistoryPush): void {
    const layer = smartLayer(layerId);
    if (!layer) return;
    if (layer.smart.filterMask) {
        designerStore.setLayerSmart(layerId, { ...layer.smart, filterMask: null });
        history('smartFilterMask', { layerIds: [] });
        return;
    }
    designerStore.setLayerSmart(layerId, {
        ...layer.smart,
        filterMask: sharedSurface(newFilterMask()),
        filterMaskEnabled: true
    });
    designerStore.consumeSelection();
    history('smartFilterMask', { layerIds: [] });
}

function newFilterMask(): OffscreenCanvas {
    const { selection, canvasWidth, canvasHeight } = designerStore.state;
    return filterMaskCanvas((ctx) => {
        if (selection) {
            ctx.drawImage(selectionAlphaCanvas(selection, canvasWidth, canvasHeight), 0, 0);
            return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvasWidth, canvasHeight);
    });
}

export function invertSmartFilterMask(layerId: string, history: HistoryPush): void {
    const layer = smartLayer(layerId);
    const previous = layer?.smart.filterMask;
    if (!layer || !previous) return;
    const mask = filterMaskCanvas((ctx) => {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, previous.canvas.width, previous.canvas.height);
        ctx.globalCompositeOperation = 'destination-out';
        ctx.drawImage(previous.canvas, 0, 0);
    });
    designerStore.setLayerSmart(layerId, { ...layer.smart, filterMask: sharedSurface(mask) });
    history('smartFilterMask', { layerIds: [] });
}

export function toggleSmartFilterMaskEnabled(layerId: string, history: HistoryPush): void {
    const layer = smartLayer(layerId);
    if (!layer?.smart.filterMask) return;
    designerStore.setLayerSmart(layerId, {
        ...layer.smart,
        filterMaskEnabled: !layer.smart.filterMaskEnabled
    });
    history('smartFilterMask', { layerIds: [] });
}
