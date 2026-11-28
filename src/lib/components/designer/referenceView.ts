import type { Point } from '#lib/types/designer.js';
import type { Size } from './panelPlacement';

/** `zoom` is window pixels per image pixel; `x` and `y` place the image's top-left corner. */
export interface ReferenceView {
    zoom: number;
    x: number;
    y: number;
}

export interface ZoomLimits {
    min: number;
    max: number;
}

export const REFERENCE_ZOOM: ZoomLimits = { min: 0.02, max: 32 };

function clampZoom(zoom: number, limits: ZoomLimits = REFERENCE_ZOOM): number {
    return Math.min(limits.max, Math.max(limits.min, zoom));
}

/** Whole image centered in the window; an image smaller than the window is not enlarged. */
export function fitReference(image: Size, frame: Size): ReferenceView {
    if (image.width <= 0 || image.height <= 0 || frame.width <= 0 || frame.height <= 0) {
        return { zoom: 1, x: 0, y: 0 };
    }
    const zoom = clampZoom(Math.min(1, frame.width / image.width, frame.height / image.height));
    return {
        zoom,
        x: (frame.width - image.width * zoom) / 2,
        y: (frame.height - image.height * zoom) / 2
    };
}

/** Zooms by `factor` around window point `at`, which keeps the image point under it fixed. */
export function zoomReference(
    view: ReferenceView,
    at: Point,
    factor: number,
    limits: ZoomLimits = REFERENCE_ZOOM
): ReferenceView {
    const zoom = clampZoom(view.zoom * factor, limits);
    const ratio = zoom / view.zoom;
    return { zoom, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio };
}

/** Image pixel under a window point, or `null` if the point misses the image. */
export function referencePixelAt(view: ReferenceView, at: Point, image: Size): Point | null {
    const x = Math.floor((at.x - view.x) / view.zoom);
    const y = Math.floor((at.y - view.y) / view.zoom);
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return null;
    return { x, y };
}
