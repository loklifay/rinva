import { designerStore } from '#lib/stores/designer.svelte.js';
import type { CloneLayerData, Layer, PixelRect } from '#lib/types/designer.js';
import type { CompositeDamage } from './canvasCompositor';
import { idOf } from './compositePlan';
import { canvasAlphaBounds, layerBounds } from './layerBounds';
import { layerPixelRevision } from './pixelRevisions';
import { newLayer } from './newLayer';
import { intersectRect, unionRect } from './pixelRect';
import { filteredSmartContent, smartFiltersSuspended } from './smartObjects';
import {
    IDENTITY,
    applyAffine,
    layerPixels,
    provideCloneSource,
    type CloneSourceContent
} from './vectorLayers';

/**
 * Clone layers show the source's pixels, before its mask and style, under their own matrix, like
 * Krita's Clone Layer. A source is never a clone: a clone of a clone references the original
 * source with multiplied matrices.
 */

export function isCloneSource(layer: Layer | null | undefined): boolean {
    return (
        layer?.kind === 'raster' ||
        layer?.kind === 'text' ||
        layer?.kind === 'shape' ||
        layer?.kind === 'smart'
    );
}

/** Whether a layer can be cloned: a source layer or another clone. */
export function canCloneLayer(layer: Layer | null | undefined): boolean {
    return isCloneSource(layer) || layer?.kind === 'clone';
}

function layerById(layerId: string): Layer | undefined {
    return designerStore.state.layers.find((layer) => layer.id === layerId);
}

/** The clone's source in the document; `null` when it is missing or not a valid source. */
export function cloneSourceLayer(clone: CloneLayerData): Layer | null {
    const source = layerById(clone.sourceId);
    return source && isCloneSource(source) ? source : null;
}

/** Everything the source pixels depend on besides the revision: references and filter state. */
function sourcePrint(source: Layer): string {
    return [
        source.id,
        layerPixelRevision(source.id),
        idOf(source.canvas),
        idOf(source.text),
        idOf(source.shape),
        idOf(source.smart),
        idOf(source.colorize),
        Number(smartFiltersSuspended(source.id))
    ].join(':');
}

/** Bounds of colorized pixels, whose canvas is redrawn in place, by the canvas with the hints. */
const colorizedBounds = new WeakMap<OffscreenCanvas, { print: string; bounds: PixelRect | null }>();

/** A colorize result covers more than the hints, which are all the layer's own canvas holds. */
function sourceBounds(source: Layer, pixels: CloneSourceContent['pixels']): PixelRect | null {
    if (!source.canvas || !source.colorize?.result || !pixels) return layerBounds(source);
    const print = sourcePrint(source);
    const cached = colorizedBounds.get(source.canvas);
    if (cached?.print === print) return cached.bounds;
    const bounds = canvasAlphaBounds(pixels.image, pixels.x, pixels.y);
    colorizedBounds.set(source.canvas, { print, bounds });
    return bounds;
}

provideCloneSource((clone): CloneSourceContent | null => {
    const source = cloneSourceLayer(clone);
    if (!source) return null;
    const { canvasWidth: width, canvasHeight: height } = designerStore.state;
    // Lazy: most callers compare only the key, on every frame.
    return {
        get pixels() {
            return (
                filteredSmartContent(source, width, height) ?? layerPixels(source, width, height)
            );
        },
        get bounds() {
            return sourceBounds(source, this.pixels);
        },
        key: [sourcePrint(source), width, height]
    };
});

/**
 * Pixel revision of a layer, including the source's pixels for a clone: a source edit does not
 * bump the clone's own revision, but caches comparing revisions must still see it.
 */
export function contentRevision(layerId: string): string {
    const own = layerPixelRevision(layerId);
    const clone = layerById(layerId)?.clone;
    const source = clone && cloneSourceLayer(clone);
    return source ? `${own}<${sourcePrint(source)}` : own;
}

/** Margin for edge smoothing; a fractional matrix draws the edge outside the rectangle. */
const EDGE_PADDING = 2;

/** Document rectangle where the clone draws `rect` of its source. */
function clonedRect(clone: CloneLayerData, rect: PixelRect): PixelRect {
    const corners = [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x + rect.width, y: rect.y + rect.height },
        { x: rect.x, y: rect.y + rect.height }
    ].map((corner) => applyAffine(clone.transform, corner));
    const left = Math.floor(Math.min(...corners.map((point) => point.x))) - EDGE_PADDING;
    const top = Math.floor(Math.min(...corners.map((point) => point.y))) - EDGE_PADDING;
    const right = Math.ceil(Math.max(...corners.map((point) => point.x))) + EDGE_PADDING;
    const bottom = Math.ceil(Math.max(...corners.map((point) => point.y))) + EDGE_PADDING;
    return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * The area touched by an edit plus where it shows in clones, which draw it elsewhere.
 */
export function withCloneDamage(
    damage: CompositeDamage,
    layers: readonly Layer[],
    width: number,
    height: number
): CompositeDamage {
    const damaged = new Set(damage.layerIds);
    const document = { x: 0, y: 0, width, height };
    let rect = damage.rect;
    const layerIds = [...damage.layerIds];
    for (const layer of layers) {
        if (!layer.clone || !damaged.has(layer.clone.sourceId)) continue;
        const cloned = intersectRect(clonedRect(layer.clone, damage.rect), document);
        if (cloned) rect = unionRect(rect, cloned);
        if (!damaged.has(layer.id)) layerIds.push(layer.id);
    }
    return layerIds.length === damage.layerIds.length ? damage : { rect, layerIds };
}

/**
 * New clone of a layer: above it, in its group, with its own empty mask and style. A clone of a
 * clone references that clone's source and inherits its matrix.
 */
export function newCloneLayer(layer: Layer, name: string): Layer | null {
    if (!canCloneLayer(layer)) return null;
    const clone: CloneLayerData = layer.clone
        ? { ...layer.clone }
        : { sourceId: layer.id, transform: IDENTITY };
    return newLayer({ name, kind: 'clone', groupId: layer.groupId, clone });
}
