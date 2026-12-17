import type {
    SelectionBounds,
    SelectionData,
    SelectionMask,
    SelectionMode
} from '#lib/types/designer.js';
import {
    combineMasks,
    createMask,
    featherReach,
    rasterizeSelection,
    selectionFromMask
} from './mask';
import { selectionHasShape, selectionPath } from './path';
import { context2d } from '../canvas2d';
import { atOrigin, drawPlaced, type PlacedPixels } from '../placedPixels';

/** Canvas operations restricted to the selection, honoring its shape and inversion. */

type AnyContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Modifier keys override the combine mode chosen in the options bar. */
export function selectionModeForKeys(
    keys: { shiftKey: boolean; altKey: boolean } | null | undefined,
    fallback: SelectionMode
): SelectionMode {
    if (keys?.shiftKey && keys.altKey) return 'intersect';
    if (keys?.shiftKey) return 'add';
    if (keys?.altKey) return 'subtract';
    return fallback;
}

/** Area the selection is guaranteed not to extend beyond. */
export function selectionBounds(
    sel: SelectionData | null,
    width: number,
    height: number
): SelectionBounds {
    if (!sel) return { x: 0, y: 0, width, height };
    if (sel.inverted) return { x: 0, y: 0, width, height };

    const b = sel.bounds;
    const spread = sel.feather > 0 ? featherReach(sel.feather) : 0;
    const x = Math.max(0, Math.floor(b.x) - spread);
    const y = Math.max(0, Math.floor(b.y) - spread);
    const right = Math.min(width, Math.ceil(b.x + b.width) + spread);
    const bottom = Math.min(height, Math.ceil(b.y + b.height) + spread);
    return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

const alphaCanvasCache = new WeakMap<
    SelectionData,
    { width: number; height: number; canvas: OffscreenCanvas }
>();

/** Selection mask as a canvas: white where selected, alpha from coverage. */
export function selectionAlphaCanvas(
    sel: SelectionData,
    width: number,
    height: number
): OffscreenCanvas {
    const cached = alphaCanvasCache.get(sel);
    if (cached && cached.width === width && cached.height === height) return cached.canvas;

    const mask = rasterizeSelection(sel, width, height);
    const canvas = maskToCanvas(mask);
    alphaCanvasCache.set(sel, { width, height, canvas });
    return canvas;
}

const maskUrlCache = new WeakMap<SelectionData, { width: number; height: number; url: string }>();

/**
 * Mask as a data URL for CSS `mask-image`; `clip-path` cannot express raster or feathered edges.
 */
export function selectionMaskDataUrl(sel: SelectionData, width: number, height: number): string {
    const cached = maskUrlCache.get(sel);
    if (cached && cached.width === width && cached.height === height) return cached.url;

    const mask = rasterizeSelection(sel, width, height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    let url = '';
    if (ctx) {
        const image = ctx.createImageData(width, height);
        const out = image.data;
        for (let i = 0; i < mask.data.length; i++) {
            out[i * 4] = 255;
            out[i * 4 + 1] = 255;
            out[i * 4 + 2] = 255;
            out[i * 4 + 3] = mask.data[i];
        }
        ctx.putImageData(image, 0, 0);
        url = canvas.toDataURL('image/png');
    }

    maskUrlCache.set(sel, { width, height, url });
    return url;
}

export function maskToCanvas(mask: SelectionMask): OffscreenCanvas {
    const canvas = new OffscreenCanvas(mask.width, mask.height);
    const ctx = context2d(canvas);

    const image = ctx.createImageData(mask.width, mask.height);
    const out = image.data;
    for (let i = 0; i < mask.data.length; i++) {
        const alpha = mask.data[i];
        out[i * 4] = 255;
        out[i * 4 + 1] = 255;
        out[i * 4 + 2] = 255;
        out[i * 4 + 3] = alpha;
    }
    ctx.putImageData(image, 0, 0);
    return canvas;
}

/** Uncached, unlike [`selectionAlphaCanvas`], because callers draw on the result. */
export function selectionLayerMask(
    sel: SelectionData,
    width: number,
    height: number
): OffscreenCanvas {
    return maskToCanvas(rasterizeSelection(sel, width, height));
}

/** Inverse of [`maskToCanvas`]: canvas alpha as a coverage mask. */
export function canvasToMask(canvas: OffscreenCanvas): SelectionMask {
    const { width, height } = canvas;
    const ctx = context2d(canvas, { willReadFrequently: true });
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const mask = createMask(width, height);
    for (let i = 0; i < mask.data.length; i++) mask.data[i] = pixels[i * 4 + 3];
    return mask;
}

/** Clips to the selection; `false` if none. Cuts feathered edges hard. */
export function clipToSelection(
    target: AnyContext,
    sel: SelectionData | null,
    width: number,
    height: number
): boolean {
    if (!sel) return false;
    const { path, rule } = selectionPath(sel, width, height);
    target.clip(path, rule);
    return true;
}

function wholeCanvas(width: number, height: number): SelectionBounds {
    return { x: 0, y: 0, width, height };
}

/** `draw` on a new canvas the size of `area`, which holds the document from `area`'s corner. */
function drawnArea(
    area: SelectionBounds,
    draw: (ctx: OffscreenCanvasRenderingContext2D) => void
): OffscreenCanvas {
    const canvas = new OffscreenCanvas(area.width, area.height);
    const ctx = context2d(canvas);
    ctx.save();
    ctx.translate(-area.x, -area.y);
    draw(ctx);
    ctx.restore();
    return canvas;
}

/** Keeps only the selected part of what is already drawn, scaled by coverage. */
function keepSelected(ctx: AnyContext, sel: SelectionData, width: number, height: number): void {
    ctx.globalCompositeOperation = 'destination-in';
    if (selectionHasShape(sel)) {
        const { path, rule } = selectionPath(sel, width, height);
        ctx.fillStyle = '#000000';
        ctx.fill(path, rule);
    } else {
        ctx.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
    }
}

/** Runs `draw` only inside the selection, feathered edges soft; `area` bounds what it touches. */
export function drawThroughSelection(
    target: AnyContext,
    sel: SelectionData | null,
    width: number,
    height: number,
    draw: (ctx: AnyContext) => void,
    area: SelectionBounds = wholeCanvas(width, height)
): void {
    if (!sel) {
        target.save();
        draw(target);
        target.restore();
        return;
    }

    if (selectionHasShape(sel)) {
        target.save();
        clipToSelection(target, sel, width, height);
        draw(target);
        target.restore();
        return;
    }

    const layer = drawnArea(area, (ctx) => {
        draw(ctx);
        keepSelected(ctx, sel, width, height);
    });
    target.drawImage(layer, area.x, area.y);
}

/** Erases pixels inside the selection, or the whole canvas without one. */
export function eraseSelection(
    target: AnyContext,
    sel: SelectionData | null,
    width: number,
    height: number
): void {
    if (!sel) {
        target.clearRect(0, 0, width, height);
        return;
    }

    const coverage = selectionHasShape(sel) ? null : selectionAlphaCanvas(sel, width, height);
    target.save();
    target.globalCompositeOperation = 'destination-out';
    if (coverage) {
        target.drawImage(coverage, 0, 0);
    } else {
        const { path, rule } = selectionPath(sel, width, height);
        target.fillStyle = '#000000';
        target.fill(path, rule);
    }
    target.restore();
}

/**
 * Replaces the selection with `source` (placed at `area`, which must cover it), blending feathered
 * edges as `α·new + (1−α)·old`; `lighter` because erasing already scaled the layer by `1−α`.
 * The replacement is ready before anything is erased.
 */
export function replaceThroughSelection(
    target: AnyContext,
    source: CanvasImageSource,
    sel: SelectionData | null,
    width: number,
    height: number,
    area: SelectionBounds = wholeCanvas(width, height)
): void {
    if (!sel) {
        target.clearRect(area.x, area.y, area.width, area.height);
        target.drawImage(source, area.x, area.y);
        return;
    }

    const layer = drawnArea(area, (ctx) => {
        const shaped = selectionHasShape(sel);
        if (shaped) clipToSelection(ctx, sel, width, height);
        ctx.drawImage(source, area.x, area.y);
        if (!shaped) keepSelected(ctx, sel, width, height);
    });

    eraseSelection(target, sel, width, height);
    target.save();
    target.globalCompositeOperation = 'lighter';
    target.drawImage(layer, area.x, area.y);
    target.restore();
}

/** Selection-sized cutout and its position; transparent outside the selection. */
export function extractSelection(
    source: PlacedPixels,
    sel: SelectionData | null,
    width: number,
    height: number
): { canvas: OffscreenCanvas; bounds: SelectionBounds } | null {
    const bounds = selectionBounds(sel, width, height);
    if (bounds.width <= 0 || bounds.height <= 0) return null;

    const canvas = drawnArea(bounds, (ctx) => {
        drawPlaced(ctx, source);
        if (sel) keepSelected(ctx, sel, width, height);
    });
    return { canvas, bounds };
}

/** Selection contents lifted from a layer for moving or transforming. */
export interface LiftedSelection {
    canvas: OffscreenCanvas;
    bounds: SelectionBounds;
    /** Restores the exact pixels the layer had before lifting. */
    restore(target: AnyContext): void;
}

/**
 * Cuts the selection out of the layer. The rectangle is backed up first because compositing the
 * cutout back would leave alpha `1−α+α²` on feathered edges.
 */
export function liftSelection(
    target: AnyContext,
    source: CanvasImageSource,
    sel: SelectionData | null,
    width: number,
    height: number
): LiftedSelection | null {
    const extracted = extractSelection(atOrigin(source), sel, width, height);
    if (!extracted) return null;
    const { bounds } = extracted;
    const backup = drawnArea(bounds, (ctx) => ctx.drawImage(source, 0, 0));

    eraseSelection(target, sel, width, height);
    return {
        ...extracted,
        restore(into) {
            into.clearRect(bounds.x, bounds.y, bounds.width, bounds.height);
            into.drawImage(backup, bounds.x, bounds.y);
        }
    };
}

/** Selection transformed with the pixels; becomes a raster mask drawn by `draw`. */
export function transformSelectionRaster(
    sel: SelectionData,
    width: number,
    height: number,
    targetWidth: number,
    targetHeight: number,
    draw: (target: OffscreenCanvasRenderingContext2D, source: OffscreenCanvas) => void
): SelectionData | null {
    const source = selectionAlphaCanvas(sel, width, height);
    const out = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = context2d(out, { willReadFrequently: true });

    draw(ctx, source);

    const data = ctx.getImageData(0, 0, targetWidth, targetHeight).data;
    const mask = createMask(targetWidth, targetHeight);
    for (let i = 0; i < mask.data.length; i++) mask.data[i] = data[i * 4 + 3];
    return selectionFromMask(mask, sel.antiAlias);
}

/** Combines a new selection with the current one; the result is always a raster mask. */
export function combineSelection(
    current: SelectionData | null,
    next: SelectionData | null,
    mode: SelectionMode,
    width: number,
    height: number
): SelectionData | null {
    if (mode === 'new' || !current) return next;
    if (!next) return mode === 'intersect' ? null : current;

    const base = rasterizeSelection(current, width, height);
    const addition = rasterizeSelection(next, width, height);
    return selectionFromMask(combineMasks(base, addition, mode), next.antiAlias);
}
