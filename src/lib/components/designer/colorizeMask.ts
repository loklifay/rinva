import type { ColorizeMask, Layer, PixelRect } from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';

/** Matches the backend's gap-closing limit. */
export const COLORIZE_GAP_MAX = 32;

export function newColorizeMask(): ColorizeMask {
    return { result: null, showHints: true, gap: 4, transparent: null, colors: [] };
}

interface Shown {
    mask: ColorizeMask;
    visible: OffscreenCanvas | null;
    canvas: OffscreenCanvas;
}

/** Keyed by the hints canvas, so a rebuilt document (new canvas) gets a fresh entry. */
const shown = new WeakMap<OffscreenCanvas, Shown>();

/** The result with the transparent color erased. Applied at display time, so undo restores it. */
function visibleResult(mask: ColorizeMask): OffscreenCanvas | null {
    const result = mask.result?.canvas ?? null;
    if (!result || !mask.transparent) return result;
    const { width, height } = result;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return result;
    ctx.drawImage(result, 0, 0);
    const image = ctx.getImageData(0, 0, width, height);
    const { r, g, b } = hexToRgb(mask.transparent);
    const data = image.data;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i] === r && data[i + 1] === g && data[i + 2] === b) data.fill(0, i, i + 4);
    }
    ctx.putImageData(image, 0, 0);
    return canvas;
}

/**
 * Pixels the composite shows for a colorize layer: the hints until a result exists, then the
 * result with hints on top when visible. `area` is the region to redraw; `null` redraws all.
 */
export function colorizedPixels<T extends CanvasImageSource>(
    layer: Layer,
    hints: T,
    width: number,
    height: number,
    area: PixelRect | null
): T | OffscreenCanvas {
    const mask = layer.colorize;
    if (!mask?.result || !layer.canvas) return hints;
    let entry = shown.get(layer.canvas);
    let rect = area ?? { x: 0, y: 0, width, height };
    if (
        !entry ||
        entry.mask !== mask ||
        entry.canvas.width !== width ||
        entry.canvas.height !== height
    ) {
        entry = { mask, visible: visibleResult(mask), canvas: new OffscreenCanvas(width, height) };
        shown.set(layer.canvas, entry);
        rect = { x: 0, y: 0, width, height };
    }
    const ctx = entry.canvas.getContext('2d');
    if (!ctx) return hints;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.clip();
    ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
    if (entry.visible) ctx.drawImage(entry.visible, 0, 0);
    if (mask.showHints) ctx.drawImage(hints, 0, 0);
    ctx.restore();
    return entry.canvas;
}

/** The result as "Apply" bakes it: no hints, no transparent color. */
export function bakedColorize(mask: ColorizeMask): OffscreenCanvas | null {
    const visible = visibleResult(mask);
    if (!visible || visible !== mask.result?.canvas) return visible;
    const copy = new OffscreenCanvas(visible.width, visible.height);
    copy.getContext('2d')?.drawImage(visible, 0, 0);
    return copy;
}

/** Project form of the mask: the colorized result is a separate file. */
export interface StoredColorizeMask extends Omit<ColorizeMask, 'result'> {
    /** File name of the result; absent until "Update" has run. */
    result?: string;
}

/** Clamps a stored mask description to valid ranges. */
export function normalizeColorizeMask(
    stored: StoredColorizeMask,
    result: ColorizeMask['result']
): ColorizeMask {
    const colors = stored.colors.filter((color) => /^#[0-9a-f]{6}$/i.test(color));
    const gap = Math.round(Math.min(COLORIZE_GAP_MAX, Math.max(0, stored.gap)));
    return {
        result,
        showHints: stored.showHints,
        gap: Number.isFinite(gap) ? gap : newColorizeMask().gap,
        transparent:
            stored.transparent && colors.includes(stored.transparent) ? stored.transparent : null,
        colors
    };
}
