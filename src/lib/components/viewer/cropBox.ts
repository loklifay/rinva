import type { Size } from './fit';

/** Crop box in pixels of the shown frame. */
export interface CropBox extends Size {
    x: number;
    y: number;
}

export type CropHandle = 'nw' | 'n' | 'ne' | 'w' | 'e' | 'sw' | 's' | 'se';

/** Shortest side a resize leaves, unless the frame itself is smaller. */
export const MIN_CROP_SIDE = 10;

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(Math.min(min, max), value));
}

/**
 * Resizes `box` to about `wanted` by the edges named in `handle`, inside the frame and no smaller
 * than {@link MIN_CROP_SIDE}. With `ratio` (width over height) a side handle also sets the other
 * side.
 */
export function resizeCropBox(
    box: CropBox,
    handle: CropHandle,
    wanted: Size,
    ratio: number | null,
    frame: Size
): CropBox {
    const right = box.x + box.width;
    const bottom = box.y + box.height;
    const fromRight = handle.includes('w');
    const fromBottom = handle.includes('n');
    const maxWidth = fromRight ? right : frame.width - box.x;
    const maxHeight = fromBottom ? bottom : frame.height - box.y;

    let width: number;
    let height: number;
    if (ratio === null) {
        width = clamp(wanted.width, MIN_CROP_SIDE, maxWidth);
        height = clamp(wanted.height, MIN_CROP_SIDE, maxHeight);
    } else {
        const byHeight = wanted.height * ratio;
        const target =
            handle === 'e' || handle === 'w'
                ? wanted.width
                : handle === 'n' || handle === 's'
                  ? byHeight
                  : Math.min(wanted.width, byHeight);
        width = clamp(
            target,
            Math.max(MIN_CROP_SIDE, MIN_CROP_SIDE * ratio),
            Math.min(maxWidth, maxHeight * ratio)
        );
        height = width / ratio;
    }

    return {
        x: fromRight ? right - width : box.x,
        y: fromBottom ? bottom - height : box.y,
        width,
        height
    };
}
