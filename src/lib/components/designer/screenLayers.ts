import { docMatrix, type ViewFrame } from './viewTransform';

/**
 * Overlay canvases sized to the canvas window × DPR. Tools draw in document coordinates; the
 * document-to-device matrix makes a `1 / zoom` width exactly one screen pixel at any rotation.
 */
export interface ScreenView {
    /** View with its center in CSS pixels relative to the canvas window. */
    frame: ViewFrame;
    dpr: number;
}

/** Assigning `width` clears a canvas even to the same value, so it is assigned only on change. */
export function fitScreenLayer(
    canvas: HTMLCanvasElement,
    cssWidth: number,
    cssHeight: number,
    dpr: number
): void {
    const width = Math.max(1, Math.round(cssWidth * dpr));
    const height = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
}

export function applyDocTransform(ctx: CanvasRenderingContext2D, view: ScreenView): void {
    ctx.setTransform(...docMatrix(view.frame, view.dpr));
}

/** Overlay label in document coordinates; mirroring flips glyphs, so they are flipped back. */
export function fillChromeText(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number
): void {
    const { a, b, c, d } = ctx.getTransform();
    if (a * d - b * c >= 0) {
        ctx.fillText(text, x, y);
        return;
    }
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(-1, 1);
    ctx.fillText(text, 0, 0);
    ctx.restore();
}

/** Clears in device space; document-space `clearRect` would miss handles beyond the frame edge. */
export function clearScreenLayer(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
}

/** Device pixel center; a line on a boundary between two pixels blurs across both. */
export function crispLine(cssPosition: number, dpr: number): number {
    return Math.round(cssPosition * dpr) + 0.5;
}
