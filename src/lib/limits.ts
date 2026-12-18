/** Largest image side; matches the backend's `MAX_IMAGE_DIMENSIONS`. */
export const MAX_IMAGE_SIDE = 16384;

/** Matches the backend's `WEBP_MAX_SIDE`, the libwebp frame limit. */
export const MAX_WEBP_SIDE = 16383;

/** Matches the backend's `MAX_COLORIZE_PIXELS`; checked before compositing, which would allocate gigabytes. */
export const MAX_COLORIZE_PIXELS = 64 * 1024 * 1024;

/** Area needs no separate check: the squared largest side equals the canvas area limit. */
export function isImageSide(value: number): boolean {
    return Number.isInteger(value) && value >= 1 && value <= MAX_IMAGE_SIDE;
}
