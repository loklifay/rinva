/** Thumbnail side in CSS pixels. */
export const THUMBNAIL_SIZE = 36;

export interface ThumbnailParams {
    source: OffscreenCanvas | null;
    /** Pixel revision of the drawn source; changes per history step, not per stroke frame. */
    version: string;
    /** Masks are drawn over black: white is visible, transparent is hidden. */
    kind: 'image' | 'mask';
    /** Thumbnail frame is the `width × height` document with the source at (`x`, `y`). */
    frame?: { x: number; y: number; width: number; height: number };
}

export function fitInto(
    width: number,
    height: number,
    size: number
): { x: number; y: number; width: number; height: number } {
    if (width <= 0 || height <= 0) return { x: 0, y: 0, width: 0, height: 0 };
    const scale = Math.min(size / width, size / height);
    const fittedWidth = width * scale;
    const fittedHeight = height * scale;
    return {
        x: (size - fittedWidth) / 2,
        y: (size - fittedHeight) / 2,
        width: fittedWidth,
        height: fittedHeight
    };
}

function paint(node: HTMLCanvasElement, params: ThumbnailParams): void {
    const ratio = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
    const side = Math.max(1, Math.round(THUMBNAIL_SIZE * ratio));
    if (node.width !== side) node.width = side;
    if (node.height !== side) node.height = side;
    const ctx = node.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, side, side);
    const { source } = params;
    if (!source) return;
    const frame = params.frame ?? { x: 0, y: 0, width: source.width, height: source.height };
    const rect = fitInto(frame.width, frame.height, side);
    if (rect.width <= 0) return;
    if (params.kind === 'mask') {
        ctx.fillStyle = '#000000';
        ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
    const scale = rect.width / frame.width;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
        source,
        rect.x + frame.x * scale,
        rect.y + frame.y * scale,
        source.width * scale,
        source.height * scale
    );
}

/** Draws a layer or mask thumbnail; redraws only when the version, source or kind changes. */
export function layerThumbnail(node: HTMLCanvasElement, params: ThumbnailParams) {
    let drawn: ThumbnailParams | null = null;

    function update(next: ThumbnailParams): void {
        if (
            drawn &&
            drawn.source === next.source &&
            drawn.version === next.version &&
            drawn.kind === next.kind
        ) {
            return;
        }
        drawn = { ...next };
        paint(node, next);
    }

    update(params);
    return { update };
}
