import type {
    Affine,
    Layer,
    PixelRect,
    SharedSurface,
    SmartFilter,
    SmartObjectData
} from '#lib/types/designer.js';
import {
    applyCorrection,
    isFill,
    isFilter,
    isNeutralCorrection,
    normalizeCorrection,
    placeCorrection,
    type Correction,
    type StoredCorrection
} from './corrections';
import { filterReach, type FilterFrame } from './filters';
import type { DocumentSize } from './fills';
import { atOrigin, drawPlaced, type PlacedPixels } from './placedPixels';
import { blendModeToComposite, isBlendMode } from './blendCatalog';
import { isCorrectionBlend } from './customBlend';
import { alphaBounds } from './layerBounds';
import { layerPixels, multiplyAffine, translation } from './vectorLayers';

/**
 * Smart objects: a source at its own resolution, a matrix into the document and smart filters on
 * top. Filters run on the raster after the matrix in document pixels, so a blur looks the same
 * on a scaled-down object.
 */

const surfaces = new WeakMap<OffscreenCanvas, SharedSurface>();

/**
 * One surface per canvas: layers linked to one file share the canvas read from it, and a project
 * stores a surface once per id.
 */
export function sharedSurface(canvas: OffscreenCanvas): SharedSurface {
    let surface = surfaces.get(canvas);
    if (!surface) {
        surface = { id: crypto.randomUUID(), canvas };
        surfaces.set(canvas, surface);
    }
    return surface;
}

export function newSmartObject(source: OffscreenCanvas, transform: Affine): SmartObjectData {
    return {
        source: sharedSurface(source),
        transform,
        filters: [],
        filtersVisible: true,
        filterMask: null,
        filterMaskEnabled: true
    };
}

/** Swaps the source, keeping matrix, filters and link; the offset centers it on the old one. */
export function withSmartSource(smart: SmartObjectData, source: OffscreenCanvas): SmartObjectData {
    const previous = smart.source.canvas;
    const recenter = translation(
        (previous.width - source.width) / 2,
        (previous.height - source.height) / 2
    );
    return {
        ...smart,
        source: sharedSurface(source),
        transform: multiplyAffine(smart.transform, recenter)
    };
}

export function sourceCanvas(
    image: CanvasImageSource,
    width: number,
    height: number
): OffscreenCanvas {
    const source = new OffscreenCanvas(width, height);
    source.getContext('2d')?.drawImage(image, 0, 0, width, height);
    return source;
}

/** Fills are not valid smart filters: they replace the object's pixels rather than adjust them. */
export function isSmartFilterCorrection(correction: Correction): boolean {
    return !isFill(correction);
}

export function newSmartFilter(correction: Correction): SmartFilter {
    return {
        id: crypto.randomUUID(),
        correction,
        visible: true,
        opacity: 100,
        blendMode: 'normal'
    };
}

/** Object whose filters are suspended during a move or transform; a 24 MP blur takes seconds. */
let suspendedLayerId: string | null = null;

export function suspendSmartFilters(layerId: string | null): void {
    suspendedLayerId = layerId;
}

export function smartFiltersSuspended(layerId: string): boolean {
    return suspendedLayerId === layerId;
}

/** Filters currently in effect, bottom to top. */
export function activeSmartFilters(layer: Layer): SmartFilter[] {
    const smart = layer.smart;
    if (!smart?.filtersVisible || layer.id === suspendedLayerId) return [];
    return smart.filters.filter(
        (filter) => filter.visible && filter.opacity > 0 && !isNeutralCorrection(filter.correction)
    );
}

/** Document pixels the layer's filters read beyond a pixel; reaches add up. */
export function smartFilterReach(layer: Layer, scale = 1): number {
    let reach = 0;
    for (const filter of activeSmartFilters(layer)) {
        if (isFilter(filter.correction)) reach += filterReach(filter.correction, scale);
    }
    return reach;
}

/** Where smart filters write their result and what they know about the target. */
export interface SmartFilterTarget {
    /** Target-sized buffer cleared over `area`; 0 result, 1 current filter, 2 coverage weight. */
    scratch(index: 0 | 1 | 2): OffscreenCanvasRenderingContext2D | null;
    area: PixelRect;
    /** Target position in the document, which filters use to anchor grids and noise. */
    frame: FilterFrame;
    document: DocumentSize;
    /** Filter mask in target pixels; `null` means filters apply everywhere. */
    mask: CanvasImageSource | null;
}

/**
 * Pixels after the filters; each runs on the result below with its own mode and opacity, and the
 * mask blends in the unfiltered pixels. Only `area` is computed, padded by [`smartFilterReach`].
 */
export function applySmartFilters(
    pixels: PlacedPixels,
    filters: readonly SmartFilter[],
    target: SmartFilterTarget
): PlacedPixels | null {
    if (filters.length === 0) return pixels;
    const result = target.scratch(0);
    if (!result) return null;
    drawPlaced(result, pixels);

    const { area, frame } = target;
    const areaFrame: FilterFrame = {
        x: frame.x + area.x / frame.scale,
        y: frame.y + area.y / frame.scale,
        scale: frame.scale
    };
    for (const filter of filters) {
        const patch = target.scratch(1);
        if (!patch) return null;
        const image = result.getImageData(area.x, area.y, area.width, area.height);
        applyCorrection(image, filter.correction, areaFrame, target.document);
        patch.putImageData(image, area.x, area.y);
        placeCorrection(
            result,
            patch,
            [],
            filter.opacity / 100,
            filter.blendMode === 'dissolve'
                ? { area, origin: frame }
                : blendModeToComposite(filter.blendMode),
            () => target.scratch(2)
        );
    }

    if (!target.mask) return atOrigin(result.canvas);
    const base = target.scratch(1);
    if (!base) return null;
    drawPlaced(base, pixels);
    placeCorrection(base, result, [target.mask], 1, 'source-over', () => target.scratch(2));
    return atOrigin(base.canvas);
}

export function smartFilterMask(layer: Layer): OffscreenCanvas | null {
    const smart = layer.smart;
    return smart?.filterMaskEnabled && smart.filterMask ? smart.filterMask.canvas : null;
}

/** Layer pixels with smart filters on a new document-sized canvas; others give a raster copy. */
export function renderedLayerCanvas(
    layer: Layer,
    width: number,
    height: number
): OffscreenCanvas | null {
    const pixels = filteredSmartContent(layer, width, height) ?? layerPixels(layer, width, height);
    if (!pixels) return null;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) drawPlaced(ctx, pixels);
    return canvas;
}

interface FilteredContent {
    smart: SmartObjectData;
    documentWidth: number;
    documentHeight: number;
    placed: PlacedPixels<OffscreenCanvas>;
}

/**
 * Filtered objects at document resolution by layer id, since full composites run on any metadata
 * edit. Keyed by the description's reference.
 */
const filteredContents = new Map<string, FilteredContent>();

export function pruneSmartContents(layers: readonly Layer[]): void {
    if (filteredContents.size === 0) return;
    const alive = new Map(layers.map((layer) => [layer.id, layer.smart]));
    for (const [id, cached] of filteredContents) {
        if (alive.get(id) !== cached.smart) filteredContents.delete(id);
    }
}

/**
 * Filtered object over the raster bounds expanded by the filter window, beyond which filters
 * write nothing; `null` without filters.
 */
export function filteredSmartContent(
    layer: Layer,
    width: number,
    height: number
): PlacedPixels<OffscreenCanvas> | null {
    const filters = activeSmartFilters(layer);
    const smart = layer.smart;
    if (!smart || filters.length === 0) return null;
    const cached = filteredContents.get(layer.id);
    if (
        cached?.smart === smart &&
        cached.documentWidth === width &&
        cached.documentHeight === height
    ) {
        return cached.placed;
    }

    const pixels = layerPixels(layer, width, height);
    if (!pixels) return null;
    const reach = smartFilterReach(layer);
    const left = Math.max(0, pixels.x - reach);
    const top = Math.max(0, pixels.y - reach);
    const right = Math.min(width, pixels.x + pixels.image.width + reach);
    const bottom = Math.min(height, pixels.y + pixels.image.height + reach);
    if (right <= left || bottom <= top) return null;
    const rect = { x: left, y: top, width: right - left, height: bottom - top };

    const scratches: OffscreenCanvas[] = [];
    const mask = smartFilterMask(layer);
    const filtered = applySmartFilters(
        { ...pixels, x: pixels.x - left, y: pixels.y - top },
        filters,
        {
            scratch: (index) => {
                scratches[index] ??= new OffscreenCanvas(rect.width, rect.height);
                const ctx = scratches[index].getContext('2d', { willReadFrequently: true });
                ctx?.clearRect(0, 0, rect.width, rect.height);
                return ctx;
            },
            area: { x: 0, y: 0, width: rect.width, height: rect.height },
            frame: { x: left, y: top, scale: 1 },
            document: { width, height },
            mask: mask && cropCanvas(mask, rect)
        }
    );
    if (!filtered || !(filtered.image instanceof OffscreenCanvas)) return null;
    const placed = { image: filtered.image, x: left, y: top };
    filteredContents.set(layer.id, {
        smart,
        documentWidth: width,
        documentHeight: height,
        placed
    });
    return placed;
}

/** Whole-pixel bounds of the opaque part; `null` if the canvas is empty. */
export function opaqueBounds(canvas: OffscreenCanvas): PixelRect | null {
    const { width, height } = canvas;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || width === 0 || height === 0) return null;
    const data = ctx.getImageData(0, 0, width, height).data;
    return alphaBounds(data, { x: 0, y: 0, width, height });
}

export function cropCanvas(canvas: CanvasImageSource, rect: PixelRect): OffscreenCanvas {
    const piece = new OffscreenCanvas(rect.width, rect.height);
    piece.getContext('2d')?.drawImage(canvas, -rect.x, -rect.y);
    return piece;
}

/** Each filter is a pass over every object pixel on every composite. */
export const MAX_SMART_FILTERS = 32;

export interface StoredSmartFilter {
    id: string;
    correction: StoredCorrection;
    visible: boolean;
    opacity: number;
    blendMode: string;
}

/** Project description of a smart object; source and mask are file names in the container. */
export interface StoredSmartObject {
    source: string;
    transform: Affine;
    filters: StoredSmartFilter[];
    filtersVisible: boolean;
    filterMask?: string;
    filterMaskEnabled: boolean;
    link?: StoredSmartLink;
}

/** File link in a project; the relative path is tried first so moved folders keep links. */
export interface StoredSmartLink {
    path: string;
    relativePath?: string;
}

/**
 * Clamps a stored filter: unknown and per-pixel blend modes (except dissolve) become normal.
 * Fills and corrections without a kind are dropped as they cannot run as filters.
 */
export function normalizeSmartFilter(stored: StoredSmartFilter): SmartFilter | null {
    if (typeof stored.correction?.kind !== 'string') return null;
    const correction = normalizeCorrection(stored.correction);
    if (!isSmartFilterCorrection(correction)) return null;
    const blendMode =
        isBlendMode(stored.blendMode) && isCorrectionBlend(stored.blendMode)
            ? stored.blendMode
            : 'normal';
    const opacity = Number.isFinite(stored.opacity) ? stored.opacity : 100;
    return {
        id: typeof stored.id === 'string' && stored.id ? stored.id : crypto.randomUUID(),
        correction,
        visible: stored.visible !== false,
        opacity: Math.max(0, Math.min(100, opacity)),
        blendMode
    };
}

export function normalizeSmartFilters(stored: readonly StoredSmartFilter[]): SmartFilter[] {
    const filters: SmartFilter[] = [];
    for (const item of stored.slice(0, MAX_SMART_FILTERS)) {
        const filter = normalizeSmartFilter(item);
        if (filter) filters.push(filter);
    }
    return filters;
}
