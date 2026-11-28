import { fittedSize, type Size } from '../viewer/fit';

/**
 * Zoom and pan shared by all copies of a group. Pan is a fraction of the fitted frame so a zoomed
 * detail stays put across copies of different resolution. Zoom 1 fits the frame to the stage.
 */
export interface ViewState {
    zoom: number;
    panX: number;
    panY: number;
}

export interface Point {
    x: number;
    y: number;
}

export const FIT_VIEW: ViewState = { zoom: 1, panX: 0, panY: 0 };

/** A 6000 px image fitted to 1500 px shows each pixel as an 8x8 square at this zoom. */
export const MAX_ZOOM = 32;

/** Wraps around, so two copies toggle with one key. */
export function cycleIndex(index: number, delta: number, count: number): number {
    if (count <= 0) return 0;
    return (((index + delta) % count) + count) % count;
}

/** Clamps at both ends; groups do not wrap. */
export function stepIndex(index: number, delta: number, count: number): number {
    if (count <= 0) return 0;
    return Math.min(count - 1, Math.max(0, index + delta));
}

/**
 * Frame size at zoom 1. Small images are upscaled too, so a quarter-resolution copy fills the
 * original's frame and its blur is visible.
 */
export function stageFit(image: Size, stage: Size): Size {
    const byWidth = fittedSize('width', image, stage);
    return byWidth.height <= stage.height ? byWidth : fittedSize('height', image, stage);
}

/**
 * Limits pan to the frame edges; on an axis where the frame is narrower than the stage it stays
 * centered.
 */
export function clampView(view: ViewState, fitted: Size, stage: Size): ViewState {
    if (fitted.width <= 0 || fitted.height <= 0) return FIT_VIEW;
    const zoom = Math.min(MAX_ZOOM, Math.max(1, view.zoom));
    const limitX = Math.max(0, (fitted.width * zoom - stage.width) / 2) / fitted.width;
    const limitY = Math.max(0, (fitted.height * zoom - stage.height) / 2) / fitted.height;
    return { zoom, panX: clampAxis(view.panX, limitX), panY: clampAxis(view.panY, limitY) };
}

function clampAxis(value: number, limit: number): number {
    return limit === 0 ? 0 : Math.min(limit, Math.max(-limit, value));
}

/**
 * Zooms around `point` (relative to the stage center) so the detail under the cursor stays put.
 */
export function zoomAt(
    view: ViewState,
    zoom: number,
    point: Point,
    fitted: Size,
    stage: Size
): ViewState {
    if (fitted.width <= 0 || fitted.height <= 0) return FIT_VIEW;
    const next = Math.min(MAX_ZOOM, Math.max(1, zoom));
    const ratio = next / view.zoom;
    const offsetX = view.panX * fitted.width;
    const offsetY = view.panY * fitted.height;
    return clampView(
        {
            zoom: next,
            panX: (point.x - (point.x - offsetX) * ratio) / fitted.width,
            panY: (point.y - (point.y - offsetY) * ratio) / fitted.height
        },
        fitted,
        stage
    );
}

export function panBy(
    view: ViewState,
    dx: number,
    dy: number,
    fitted: Size,
    stage: Size
): ViewState {
    if (fitted.width <= 0 || fitted.height <= 0) return FIT_VIEW;
    return clampView(
        { ...view, panX: view.panX + dx / fitted.width, panY: view.panY + dy / fitted.height },
        fitted,
        stage
    );
}

/** Zoom at which one image pixel covers one screen pixel. */
export function actualZoom(image: Size, fitted: Size): number {
    if (image.width <= 0 || fitted.width <= 0) return 1;
    return image.width / fitted.width;
}

export interface FileFacts {
    width: number;
    height: number;
    size: number;
}

/**
 * `pixelRatio` is the copy's pixel count relative to the best; `null` if either size is unknown.
 */
export interface BestComparison {
    pixelRatio: number | null;
    sizeDelta: number;
}

export function compareWithBest(image: FileFacts, best: FileFacts): BestComparison {
    const pixels = image.width * image.height;
    const bestPixels = best.width * best.height;
    return {
        pixelRatio: pixels > 0 && bestPixels > 0 ? pixels / bestPixels : null,
        sizeDelta: image.size - best.size
    };
}
