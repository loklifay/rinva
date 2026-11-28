import type { PixelRect, Point } from '#lib/types/designer.js';
import type { ScreenView } from './screenLayers';
import { docMatrix, visibleDocRect } from './viewTransform';

/** Backdrop of the copies, the same as under the document itself. */
export interface TileBackground {
    fill: string | CanvasPattern;
    opacity: number;
}

/**
 * Tiles the flattened frame under the canvas; the document's own spot is cut out so a
 * translucent backdrop is not drawn twice.
 */
export function drawWrapTiles(
    ctx: CanvasRenderingContext2D,
    source: CanvasImageSource,
    view: ScreenView,
    width: number,
    height: number,
    background: TileBackground | null,
    smooth: boolean
): void {
    const visible = visibleDocRect(
        view.frame,
        0,
        0,
        ctx.canvas.width / view.dpr,
        ctx.canvas.height / view.dpr
    );
    ctx.save();
    ctx.setTransform(...docMatrix(view.frame, view.dpr));
    ctx.beginPath();
    ctx.rect(visible.x, visible.y, visible.width, visible.height);
    ctx.rect(0, 0, width, height);
    ctx.clip('evenodd');
    ctx.imageSmoothingEnabled = smooth;
    if (background) {
        ctx.globalAlpha = background.opacity;
        ctx.fillStyle = background.fill;
        ctx.fillRect(visible.x, visible.y, visible.width, visible.height);
        ctx.globalAlpha = 1;
    }
    const pattern = ctx.createPattern(source, 'repeat');
    if (pattern) {
        ctx.fillStyle = pattern;
        ctx.fillRect(visible.x, visible.y, visible.width, visible.height);
    }
    ctx.restore();
}

/** Checker backdrop with `size / 2` cells, matching the CSS checkerboard under the document. */
export function checkerPattern(
    ctx: CanvasRenderingContext2D,
    size: number,
    color1: string,
    color2: string
): CanvasPattern | null {
    const side = Math.max(2, Math.round(size));
    const tile = new OffscreenCanvas(side, side);
    const tileCtx = tile.getContext('2d');
    if (!tileCtx) return null;
    const half = side / 2;
    tileCtx.fillStyle = color2;
    tileCtx.fillRect(0, 0, side, side);
    tileCtx.fillStyle = color1;
    tileCtx.fillRect(0, 0, half, half);
    tileCtx.fillRect(half, half, half, half);
    return ctx.createPattern(tile, 'repeat');
}

/** Whole-document shifts at which the rectangle touches the document; each copy gets a dab. */
export function wrapShifts(rect: PixelRect, width: number, height: number): Point[] {
    if (width <= 0 || height <= 0) return [{ x: 0, y: 0 }];
    const shifts: Point[] = [];
    for (const row of periods(rect.y, rect.height, height)) {
        for (const column of periods(rect.x, rect.width, width)) {
            shifts.push({ x: column * width, y: row * height });
        }
    }
    return shifts;
}

/** Shifts `k` for which `[start, start + size) + k · period` touches `[0, period)`. */
function periods(start: number, size: number, period: number): number[] {
    const first = Math.floor(-(start + size) / period) + 1;
    const last = Math.ceil((period - start) / period) - 1;
    const result: number[] = [];
    for (let k = first; k <= last; k++) result.push(k);
    return result;
}
