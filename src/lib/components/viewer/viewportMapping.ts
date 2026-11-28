import { fittedSize } from './fit';
import type { FitMode } from '#lib/types/index.js';

/** Frame position on screen; size is computed by [`fittedSize`] for the fit mode. */
export interface ViewportGeometry {
    imageWidth: number;
    imageHeight: number;
    containerWidth: number;
    containerHeight: number;
    containerLeft: number;
    containerTop: number;
    fitMode: FitMode;
    zoom: number;
    panX: number;
    panY: number;
}

/**
 * Transforms applied to the frame over the file. The inverse mapping must follow the backend's
 * `transform_image_sync` order: rotation, then horizontal flip, then vertical flip.
 */
export interface ImageTransform {
    rotation: number;
    flipHorizontal: boolean;
    flipVertical: boolean;
}

export interface Point {
    x: number;
    y: number;
}

export interface DisplayedRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

/**
 * Frame rectangle in window coordinates. Pan is added after centering; with `cover` the
 * rectangle describes pixels, not the CSS box.
 */
export function displayedRect(v: ViewportGeometry): DisplayedRect | null {
    const fit = fittedSize(
        v.fitMode,
        { width: v.imageWidth, height: v.imageHeight },
        { width: v.containerWidth, height: v.containerHeight }
    );
    const width = fit.width * v.zoom;
    const height = fit.height * v.zoom;
    if (!(width > 0) || !(height > 0)) return null;

    return {
        left: v.containerLeft + (v.containerWidth - width) / 2 + v.panX,
        top: v.containerTop + (v.containerHeight - height) / 2 + v.panY,
        width,
        height
    };
}

/** Window point in fractional frame coordinates; also computed outside the frame. */
export function screenToImage(v: ViewportGeometry, clientX: number, clientY: number): Point | null {
    const rect = displayedRect(v);
    if (!rect) return null;

    return {
        x: ((clientX - rect.left) / rect.width) * v.imageWidth,
        y: ((clientY - rect.top) / rect.height) * v.imageHeight
    };
}

/** Window point as a whole frame pixel; `null` if the cursor is outside the frame. */
export function screenToImagePixel(
    v: ViewportGeometry,
    clientX: number,
    clientY: number
): Point | null {
    const point = screenToImage(v, clientX, clientY);
    if (!point) return null;

    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    if (x < 0 || y < 0 || x >= v.imageWidth || y >= v.imageHeight) return null;

    return { x, y };
}

/** Frame pixel in window coordinates. */
export function imageToScreen(v: ViewportGeometry, x: number, y: number): Point | null {
    const rect = displayedRect(v);
    if (!rect) return null;

    return {
        x: rect.left + (x / v.imageWidth) * rect.width,
        y: rect.top + (y / v.imageHeight) * rect.height
    };
}

/**
 * Maps a displayed-frame pixel to a source-file pixel, since the eyedropper reads the color from
 * the file. `width` and `height` are the displayed frame's dimensions, already rotated.
 */
export function displayedToSource(
    transform: ImageTransform,
    width: number,
    height: number,
    point: Point
): Point {
    let { x, y } = point;

    if (transform.flipVertical) y = height - 1 - y;
    if (transform.flipHorizontal) x = width - 1 - x;

    switch (((transform.rotation % 360) + 360) % 360) {
        case 90:
            return { x: y, y: width - 1 - x };
        case 180:
            return { x: width - 1 - x, y: height - 1 - y };
        case 270:
            return { x: height - 1 - y, y: x };
        default:
            return { x, y };
    }
}
