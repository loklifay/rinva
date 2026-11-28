import type { Layer, LayerGroup, PixelRect } from '#lib/types/designer.js';
import { layerPixelRevision } from './pixelRevisions';
import { isVectorLayer, vectorBounds } from './vectorLayers';

type ReadableSource = OffscreenCanvas | HTMLCanvasElement;

/** Bounding box of the opaque part of `data`, placed at `rect` in the document. */
export function alphaBounds(data: Uint8ClampedArray, rect: PixelRect): PixelRect | null {
    let left = rect.width;
    let top = rect.height;
    let right = -1;
    let bottom = -1;
    for (let row = 0; row < rect.height; row++) {
        const start = row * rect.width;
        for (let column = 0; column < rect.width; column++) {
            if (data[(start + column) * 4 + 3] === 0) continue;
            if (column < left) left = column;
            if (column > right) right = column;
            if (row < top) top = row;
            bottom = row;
        }
    }
    if (right < 0) return null;
    return { x: rect.x + left, y: rect.y + top, width: right - left + 1, height: bottom - top + 1 };
}

/** Bounding box of the opaque pixels of a canvas placed at (`x`, `y`) in the document. */
export function canvasAlphaBounds(source: ReadableSource, x = 0, y = 0): PixelRect | null {
    if (source.width === 0 || source.height === 0) return null;
    const ctx = source.getContext('2d') as
        CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) return null;
    const data = ctx.getImageData(0, 0, source.width, source.height).data;
    return alphaBounds(data, { x, y, width: source.width, height: source.height });
}

/**
 * Raster-layer bounds cached by pixel revision. Keyed by canvas, not layer ID: a layer given a new
 * canvas may not bump its revision, and entries of deleted layers go with their canvas.
 */
const rasterBounds = new WeakMap<
    OffscreenCanvas,
    { layerId: string; revision: string; bounds: PixelRect | null }
>();

/**
 * Content bounds of a layer in the document: opaque pixels for a raster, the frame for a vector
 * (its raster is clipped by the document). `null` if there are no opaque pixels.
 */
export function layerBounds(layer: Layer): PixelRect | null {
    if (isVectorLayer(layer)) return vectorBounds(layer);
    const canvas = layer.canvas;
    if (!canvas) return null;
    const revision = layerPixelRevision(layer.id);
    const cached = rasterBounds.get(canvas);
    if (cached && cached.layerId === layer.id && cached.revision === revision) return cached.bounds;
    const bounds = canvasAlphaBounds(canvas);
    rasterBounds.set(canvas, { layerId: layer.id, revision, bounds });
    return bounds;
}

/** Whether the layer is visible given every group containing it. */
export function isLayerShown(layer: Layer, groups: readonly LayerGroup[]): boolean {
    if (!layer.visible) return false;
    const seen = new Set<string>();
    let groupId = layer.groupId;
    while (groupId && !seen.has(groupId)) {
        seen.add(groupId);
        const group = groups.find((item) => item.id === groupId);
        if (!group) return true;
        if (!group.visible) return false;
        groupId = group.parentId;
    }
    return true;
}
