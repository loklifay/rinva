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
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;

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
export function canvasToMask(canvas: OffscreenCanvas): SelectionMask | null {
    const { width, height } = canvas;
    const pixels = canvas
        .getContext('2d', { willReadFrequently: true })
        ?.getImageData(0, 0, width, height).data;
    if (!pixels) return null;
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

function scratch(
    width: number,
    height: number
): {
    canvas: OffscreenCanvas;
    ctx: OffscreenCanvasRenderingContext2D;
} | null {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    return ctx ? { canvas, ctx } : null;
}

function wholeCanvas(width: number, height: number): SelectionBounds {
    return { x: 0, y: 0, width, height };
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

    const layer = scratch(area.width, area.height);
    if (!layer) return;
    layer.ctx.translate(-area.x, -area.y);
    draw(layer.ctx);
    layer.ctx.globalCompositeOperation = 'destination-in';
    layer.ctx.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
    target.drawImage(layer.canvas, area.x, area.y);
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

    target.save();
    target.globalCompositeOperation = 'destination-out';
    if (selectionHasShape(sel)) {
        const { path, rule } = selectionPath(sel, width, height);
        target.fillStyle = '#000000';
        target.fill(path, rule);
    } else {
        target.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
    }
    target.restore();
}

/**
 * Replaces the selection with `source` (placed at `area`, which must cover it), blending feathered
 * edges as `α·new + (1−α)·old`; `lighter` because erasing already scaled the layer by `1−α`.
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

    const layer = scratch(area.width, area.height);
    if (!layer) return;
    layer.ctx.translate(-area.x, -area.y);
    drawThroughSelection(
        layer.ctx,
        sel,
        width,
        height,
        (ctx) => ctx.drawImage(source, area.x, area.y),
        area
    );

    eraseSelection(target, sel, width, height);
    target.save();
    target.globalCompositeOperation = 'lighter';
    target.drawImage(layer.canvas, area.x, area.y);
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

    const full = scratch(width, height);
    if (!full) return null;
    drawPlaced(full.ctx, source);

    if (sel) {
        full.ctx.globalCompositeOperation = 'destination-in';
        if (selectionHasShape(sel)) {
            const { path, rule } = selectionPath(sel, width, height);
            full.ctx.fillStyle = '#000000';
            full.ctx.fill(path, rule);
        } else {
            full.ctx.drawImage(selectionAlphaCanvas(sel, width, height), 0, 0);
        }
    }

    const cropped = scratch(bounds.width, bounds.height);
    if (!cropped) return null;
    cropped.ctx.drawImage(full.canvas, -bounds.x, -bounds.y);
    return { canvas: cropped.canvas, bounds };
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
    const backup = scratch(bounds.width, bounds.height);
    if (!backup) return null;
    backup.ctx.drawImage(source, -bounds.x, -bounds.y);

    eraseSelection(target, sel, width, height);
    return {
        ...extracted,
        restore(into) {
            into.clearRect(bounds.x, bounds.y, bounds.width, bounds.height);
            into.drawImage(backup.canvas, bounds.x, bounds.y);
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
    const ctx = out.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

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
