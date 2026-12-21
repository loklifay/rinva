import type { FitMode } from '#lib/types/index.js';
import { actualPixel } from '#lib/stores/uiScale.svelte.js';

export interface Size {
    width: number;
    height: number;
}

/**
 * Cycle order of the fit button. `cover` is last because it crops the frame and is needed least.
 */
export const FIT_MODES: readonly FitMode[] = ['contain', 'width', 'height', 'actual', 'cover'];

/** Keys are spelled out because the unused i18n key check cannot see concatenated ones. */
export const FIT_MODE_LABEL_KEYS: Record<FitMode, string> = {
    contain: 'view.fitContain',
    width: 'view.fitWidth',
    height: 'view.fitHeight',
    actual: 'view.fitActual',
    cover: 'view.fitCover'
};

export function nextFitMode(current: FitMode): FitMode {
    const at = FIT_MODES.indexOf(current);
    return FIT_MODES[(at + 1) % FIT_MODES.length];
}

/**
 * Frame size at zoom 1; the single fitting formula. The CSS rules in `ImageCanvas` are derived
 * from it.
 *
 * `contain` does not enlarge a frame smaller than the container; `width` and `height` do.
 * `pixel` is the number of CSS pixels one frame pixel covers at actual size.
 */
export function fittedSize(
    mode: FitMode,
    image: Size,
    container: Size,
    pixel: number = actualPixel()
): Size {
    const { width: iw, height: ih } = image;
    const { width: cw, height: ch } = container;
    if (iw <= 0 || ih <= 0 || cw <= 0 || ch <= 0) return { width: 0, height: 0 };

    const scale = fitScale(mode, image, container, pixel);
    return { width: iw * scale, height: ih * scale };
}

/** Zoom at which a frame shown `fitted` at zoom 1 is at actual size, 1 while sizes are unknown. */
export function actualSizeZoom(image: Size, fitted: Size, pixel: number = actualPixel()): number {
    if (image.width <= 0 || fitted.width <= 0) return 1;
    return (image.width * pixel) / fitted.width;
}

/**
 * Screen points per frame pixel above which smoothing is disabled, since at that magnification
 * the pixels themselves are being inspected.
 */
export const PIXELATED_SCALE = 3;

export function isPixelated(scale: number): boolean {
    return scale > PIXELATED_SCALE;
}

/** Screen points per frame pixel at the given zoom; 0 while dimensions are unknown. */
export function screenScale(mode: FitMode, image: Size, container: Size, zoom: number): number {
    const fitted = fittedSize(mode, image, container);
    return image.width > 0 ? (fitted.width / image.width) * zoom : 0;
}

function fitScale(mode: FitMode, image: Size, container: Size, pixel: number): number {
    const { width: iw, height: ih } = image;
    const { width: cw, height: ch } = container;

    switch (mode) {
        case 'contain':
            return Math.min(pixel, cw / iw, ch / ih);
        case 'cover':
            return Math.max(cw / iw, ch / ih);
        case 'width':
            return cw / iw;
        case 'height':
            return ch / ih;
        case 'actual':
            return pixel;
    }
}
