import type { PixelRect } from '#lib/types/designer.js';

/**
 * Quick mask: the selection shown as a red film. It has no storage of its own; while the mode is
 * on, its content is the document selection, so undoing a stroke undoes the selection change.
 * The film covers where coverage is below full: black paint adds it, white removes it.
 */

/** Stroke owner in the live preview, since the film has no layer. */
export const QUICK_MASK_ID = 'quick-mask';

const FILM_COLOR = '#ff0000';
const FILM_OPACITY = 0.5;

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Redraws the film in `rect` from `surface` (alpha is the selected share); none removes it. */
export function paintQuickMaskFilm(
    ctx: Context2D,
    surface: CanvasImageSource | null,
    rect: PixelRect
): void {
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.clip();
    ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
    if (surface) {
        ctx.globalAlpha = FILM_OPACITY;
        ctx.fillStyle = FILM_COLOR;
        ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'destination-out';
        ctx.drawImage(surface, 0, 0);
    }
    ctx.restore();
}

/**
 * Sets `level` on pixels whose coverage is within `tolerance` of the coverage at `(x, y)`;
 * without `contiguous`, not only those connected to the point.
 */
export function fillCoverage(
    coverage: Uint8Array,
    width: number,
    height: number,
    x: number,
    y: number,
    level: number,
    tolerance: number,
    contiguous: boolean
): Uint8Array {
    const out = Uint8Array.from(coverage);
    const px = Math.floor(x);
    const py = Math.floor(y);
    if (px < 0 || py < 0 || px >= width || py >= height) return out;
    const seed = coverage[py * width + px];
    const value = Math.round(Math.min(1, Math.max(0, level)) * 255);
    const matches = (index: number) => Math.abs(coverage[index] - seed) <= tolerance;

    if (!contiguous) {
        for (let i = 0; i < coverage.length; i++) if (matches(i)) out[i] = value;
        return out;
    }

    const visited = new Uint8Array(coverage.length);
    const stack = [py * width + px];
    visited[py * width + px] = 1;
    const visit = (next: number) => {
        if (visited[next] || !matches(next)) return;
        visited[next] = 1;
        stack.push(next);
    };
    while (stack.length > 0) {
        const index = stack.pop() ?? 0;
        out[index] = value;
        const column = index % width;
        if (column > 0) visit(index - 1);
        if (column < width - 1) visit(index + 1);
        if (index >= width) visit(index - width);
        if (index + width < coverage.length) visit(index + width);
    }
    return out;
}
