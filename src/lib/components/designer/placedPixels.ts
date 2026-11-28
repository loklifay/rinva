type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Pixels and their document place: rasters span it from (0, 0), vector rasters their bounds. */
export interface PlacedPixels<Image extends CanvasImageSource = CanvasImageSource> {
    image: Image;
    x: number;
    y: number;
}

export function atOrigin<Image extends CanvasImageSource>(image: Image): PlacedPixels<Image> {
    return { image, x: 0, y: 0 };
}

export function drawPlaced(ctx: Context2D, placed: PlacedPixels): void {
    ctx.drawImage(placed.image, placed.x, placed.y);
}
