import type { BackendError } from '#lib/errors.js';

/** The browser refused a 2D context, usually for lack of memory. Shaped for `errorText`. */
export class CanvasContextError extends Error implements BackendError {
    readonly code = 'canvas.context';
    readonly params = {};
    readonly detail: string;

    constructor(width: number, height: number) {
        super(`No 2D context for a ${width}×${height} canvas`);
        this.name = 'CanvasContextError';
        this.detail = this.message;
    }
}

/** Throws without a 2D context, so a surface that was never drawn reaches no document or file. */
export function context2d(
    canvas: OffscreenCanvas,
    settings?: CanvasRenderingContext2DSettings
): OffscreenCanvasRenderingContext2D;
export function context2d(
    canvas: HTMLCanvasElement,
    settings?: CanvasRenderingContext2DSettings
): CanvasRenderingContext2D;
export function context2d(
    canvas: OffscreenCanvas | HTMLCanvasElement,
    settings?: CanvasRenderingContext2DSettings
): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D {
    const context = canvas.getContext('2d', settings) as
        OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!context) throw new CanvasContextError(canvas.width, canvas.height);
    return context;
}
