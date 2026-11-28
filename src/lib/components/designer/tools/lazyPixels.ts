import { TILE_SIZE, tileGrid, tileRect, type TileGrid } from '../history/tiles';

type Readable2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Layer pixels for the duration of a stroke, read in tiles on demand. Each tile is read once
 * because the layer does not change meanwhile.
 */
export class LazyPixels {
    readonly width: number;
    readonly height: number;
    private readonly source: Readable2D;
    private readonly tiles: (Uint8ClampedArray | undefined)[] = [];
    private readonly grid: TileGrid;
    private readonly blank: boolean;

    constructor(source: Readable2D, width: number, height: number, blank = false) {
        this.source = source;
        this.width = width;
        this.height = height;
        this.grid = tileGrid(width, height);
        this.blank = blank;
    }

    /** Transparent surface of the same size; tiles start empty and the layer is not read. */
    static blank(like: Readable2D, width: number, height: number): LazyPixels {
        return new LazyPixels(like, width, height, true);
    }

    /** Pixels of the rectangle; transparent beyond the layer edge. */
    read(x: number, y: number, width: number, height: number): ImageData {
        const image = this.source.createImageData(width, height);
        this.transfer(image, x, y, 'read');
        return image;
    }

    write(image: ImageData, x: number, y: number): void {
        this.transfer(image, x, y, 'write');
    }

    private tile(index: number): Uint8ClampedArray {
        let data = this.tiles[index];
        if (!data) {
            const rect = tileRect(index, this.grid, this.width, this.height);
            data = this.blank
                ? new Uint8ClampedArray(rect.width * rect.height * 4)
                : this.source.getImageData(rect.x, rect.y, rect.width, rect.height).data;
            this.tiles[index] = data;
        }
        return data;
    }

    private transfer(image: ImageData, x: number, y: number, direction: 'read' | 'write'): void {
        const left = Math.max(0, x);
        const top = Math.max(0, y);
        const right = Math.min(this.width, x + image.width);
        const bottom = Math.min(this.height, y + image.height);

        for (let row = top; row < bottom; row++) {
            const tileRow = Math.floor(row / TILE_SIZE);
            for (let column = left; column < right;) {
                const tileColumn = Math.floor(column / TILE_SIZE);
                const tile = this.tile(tileRow * this.grid.columns + tileColumn);
                const tileX = tileColumn * TILE_SIZE;
                const tileWidth = Math.min(TILE_SIZE, this.width - tileX);
                const end = Math.min(right, tileX + tileWidth);

                const tileOffset = ((row - tileRow * TILE_SIZE) * tileWidth + column - tileX) * 4;
                const imageOffset = ((row - y) * image.width + column - x) * 4;
                const length = (end - column) * 4;
                if (direction === 'read') {
                    image.data.set(tile.subarray(tileOffset, tileOffset + length), imageOffset);
                } else {
                    tile.set(image.data.subarray(imageOffset, imageOffset + length), tileOffset);
                }
                column = end;
            }
        }
    }
}
