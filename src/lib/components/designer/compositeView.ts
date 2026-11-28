import type { Layer, PixelRect, SelectionData } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { CompositeSource } from './canvasCompositor';
import { selectionAlphaCanvas } from './selection';
import { layerPixels } from './vectorLayers';
import { atOrigin, type PlacedPixels } from './placedPixels';
import { smartFilterMask } from './smartObjects';

/**
 * A part of the document composited at another scale (correction previews, histograms). The
 * rectangle is aligned to whole document pixels, so at scale 1 the copy matches the document.
 */
export interface CompositeView {
    x: number;
    y: number;
    width: number;
    height: number;
    /** Copy pixels per document pixel. */
    scale: number;
    outWidth: number;
    outHeight: number;
}

function viewOf(x: number, y: number, width: number, height: number, scale: number): CompositeView {
    return {
        x,
        y,
        width,
        height,
        scale,
        outWidth: Math.max(1, Math.round(width * scale)),
        outHeight: Math.max(1, Math.round(height * scale))
    };
}

/** The whole document reduced to `maxSide` on its longer side. */
export function analysisView(docWidth: number, docHeight: number, maxSide = 1024): CompositeView {
    const scale = Math.min(1, maxSide / Math.max(1, docWidth, docHeight));
    return viewOf(0, 0, docWidth, docHeight, scale);
}

/** A `side` square around pixel (`x`, `y`) at scale 1, clipped to the document. */
export function sampleView(
    docWidth: number,
    docHeight: number,
    x: number,
    y: number,
    side: number
): CompositeView | null {
    const half = Math.floor(side / 2);
    const left = Math.max(0, x - half);
    const top = Math.max(0, y - half);
    const right = Math.min(docWidth, x - half + side);
    const bottom = Math.min(docHeight, y - half + side);
    if (right <= left || bottom <= top) return null;
    return viewOf(left, top, right - left, bottom - top, 1);
}

/**
 * The visible part of the document at screen resolution; scale is capped at 1. `margin` widens
 * the area so that a neighbor's shadow from outside the viewport is included.
 */
export function screenView(
    viewport: PixelRect,
    docWidth: number,
    docHeight: number,
    screenScale: number,
    margin = 0
): CompositeView | null {
    const left = Math.max(0, Math.floor(viewport.x - margin));
    const top = Math.max(0, Math.floor(viewport.y - margin));
    const right = Math.min(docWidth, Math.ceil(viewport.x + viewport.width + margin));
    const bottom = Math.min(docHeight, Math.ceil(viewport.y + viewport.height + margin));
    if (right <= left || bottom <= top || screenScale <= 0) return null;
    return viewOf(left, top, right - left, bottom - top, Math.min(1, screenScale));
}

/** The part of `source` under the view rectangle, scaled to the copy size. */
export function drawView(view: CompositeView, source: CanvasImageSource): OffscreenCanvas {
    const canvas = new OffscreenCanvas(view.outWidth, view.outHeight);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return canvas;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
        source,
        view.x,
        view.y,
        view.width,
        view.height,
        0,
        0,
        view.outWidth,
        view.outHeight
    );
    return canvas;
}

/**
 * Copy of placed pixels for the view, covering only the part they occupy, with the same mapping as
 * `drawView`. Pixels outside the view give an empty 1×1 copy.
 */
export function drawViewPart(
    view: CompositeView,
    source: PlacedPixels<OffscreenCanvas>
): PlacedPixels<OffscreenCanvas> {
    const scaleX = view.outWidth / view.width;
    const scaleY = view.outHeight / view.height;
    const clamp = (value: number, limit: number) => Math.max(0, Math.min(limit, value));
    let left = clamp(Math.floor((source.x - view.x) * scaleX), view.outWidth);
    let top = clamp(Math.floor((source.y - view.y) * scaleY), view.outHeight);
    let right = clamp(Math.ceil((source.x + source.image.width - view.x) * scaleX), view.outWidth);
    let bottom = clamp(
        Math.ceil((source.y + source.image.height - view.y) * scaleY),
        view.outHeight
    );
    if (right <= left || bottom <= top) [left, top, right, bottom] = [0, 0, 1, 1];

    const width = right - left;
    const height = bottom - top;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return atOrigin(canvas);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
        source.image,
        view.x + left / scaleX - source.x,
        view.y + top / scaleY - source.y,
        width / scaleX,
        height / scaleY,
        0,
        0,
        width,
        height
    );
    return { image: canvas, x: left, y: top };
}

export function readPixels(canvas: OffscreenCanvas): ImageData | null {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return ctx ? ctx.getImageData(0, 0, canvas.width, canvas.height) : null;
}

function alphaOf(canvas: OffscreenCanvas): Uint8Array | null {
    const pixels = readPixels(canvas);
    if (!pixels) return null;
    const coverage = new Uint8Array(pixels.width * pixels.height);
    for (let i = 0; i < coverage.length; i++) coverage[i] = pixels.data[i * 4 + 3];
    return coverage;
}

/** Selection coverage in copy pixels; `null` means no selection (everything covered). */
export function selectionCoverage(
    view: CompositeView,
    selection: SelectionData | null,
    docWidth: number,
    docHeight: number
): Uint8Array | null {
    if (!selection) return null;
    return alphaOf(drawView(view, selectionAlphaCanvas(selection, docWidth, docHeight)));
}

export function maskCoverage(view: CompositeView, mask: CanvasImageSource): Uint8Array | null {
    return alphaOf(drawView(view, mask));
}

/** Product of two coverages; a missing coverage means everything covered. */
export function multiplyCoverage(
    first: Uint8Array | null,
    second: Uint8Array | null
): Uint8Array | null {
    if (!first || !second) return first ?? second;
    const product = new Uint8Array(first.length);
    for (let i = 0; i < first.length; i++) product[i] = Math.round((first[i] * second[i]) / 255);
    return product;
}

/**
 * Composite source from cached layer copies; valid because layers do not change while the modal
 * correction dialog is open. `override` substitutes a layer's pixels, e.g. for a preview.
 */
export function createViewSource(
    view: CompositeView,
    override?: (layer: Layer) => CanvasImageSource | null | undefined
): CompositeSource {
    const pixelCopies = new WeakMap<OffscreenCanvas, PlacedPixels<OffscreenCanvas>>();
    const maskCopies = new WeakMap<OffscreenCanvas, OffscreenCanvas>();
    return {
        scale: view.scale,
        x: view.x,
        y: view.y,
        canvas: (layer) => {
            const own = override?.(layer);
            if (own) return atOrigin(own);
            const pixels = layerPixels(
                layer,
                designerStore.state.canvasWidth,
                designerStore.state.canvasHeight
            );
            if (!pixels) return null;
            let scaled = pixelCopies.get(pixels.image);
            if (!scaled) {
                scaled = drawViewPart(view, pixels);
                pixelCopies.set(pixels.image, scaled);
            }
            return scaled;
        },
        mask: (layer) => (layer.mask ? scaledMask(layer.mask) : null),
        filterMask: (layer) => {
            const mask = smartFilterMask(layer);
            return mask && scaledMask(mask);
        }
    };

    function scaledMask(mask: OffscreenCanvas): OffscreenCanvas {
        let scaled = maskCopies.get(mask);
        if (!scaled) {
            scaled = drawView(view, mask);
            maskCopies.set(mask, scaled);
        }
        return scaled;
    }
}
