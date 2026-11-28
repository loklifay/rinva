import type { LayerPixels, PixelRect, TilePatch } from '#lib/types/designer.js';

/** Tile side in pixels; halving it quadruples the tile count at equal cost per canvas read. */
export const TILE_SIZE = 256;

/** Fraction of the grid above which tiles stop paying off and one full snapshot is cheaper. */
const FULL_FRAME_RATIO = 0.4;

export interface TileGrid {
    columns: number;
    rows: number;
    count: number;
}

export function tileGrid(width: number, height: number): TileGrid {
    const columns = Math.max(1, Math.ceil(width / TILE_SIZE));
    const rows = Math.max(1, Math.ceil(height / TILE_SIZE));
    return { columns, rows, count: columns * rows };
}

/** Adds the indices of tiles covering the rectangle. */
export function addRect(into: Set<number>, rect: PixelRect, grid: TileGrid): void {
    const left = Math.max(0, Math.floor(rect.x / TILE_SIZE));
    const top = Math.max(0, Math.floor(rect.y / TILE_SIZE));
    const right = Math.min(grid.columns - 1, Math.floor((rect.x + rect.width - 1) / TILE_SIZE));
    const bottom = Math.min(grid.rows - 1, Math.floor((rect.y + rect.height - 1) / TILE_SIZE));
    for (let row = top; row <= bottom; row++) {
        for (let column = left; column <= right; column++) {
            into.add(row * grid.columns + column);
        }
    }
}

export function tileRect(index: number, grid: TileGrid, width: number, height: number): PixelRect {
    const column = index % grid.columns;
    const row = Math.floor(index / grid.columns);
    const x = column * TILE_SIZE;
    const y = row * TILE_SIZE;
    return {
        x,
        y,
        width: Math.min(TILE_SIZE, width - x),
        height: Math.min(TILE_SIZE, height - y)
    };
}

export function isWorthTiling(tiles: number, grid: TileGrid): boolean {
    return tiles > 0 && tiles < grid.count * FULL_FRAME_RATIO;
}

type Readable2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Reads a before/after pair per tile; `before` comes from the mirror copy. */
export function readTilePatches(
    before: Readable2D,
    after: Readable2D,
    indices: Iterable<number>,
    grid: TileGrid,
    width: number,
    height: number
): TilePatch[] {
    const patches: TilePatch[] = [];
    for (const index of indices) {
        const rect = tileRect(index, grid, width, height);
        if (rect.width <= 0 || rect.height <= 0) continue;
        patches.push({
            x: rect.x,
            y: rect.y,
            before: before.getImageData(rect.x, rect.y, rect.width, rect.height),
            after: after.getImageData(rect.x, rect.y, rect.width, rect.height)
        });
    }
    return patches;
}

export function putTilePatches(
    target: Readable2D,
    patches: TilePatch[],
    side: 'before' | 'after'
): void {
    for (const patch of patches) {
        target.putImageData(side === 'before' ? patch.before : patch.after, patch.x, patch.y);
    }
}

function mergeTilePatches(older: TilePatch[], newer: TilePatch[]): TilePatch[] {
    const merged = new Map(older.map((patch) => [`${patch.x},${patch.y}`, patch]));
    for (const patch of newer) {
        const key = `${patch.x},${patch.y}`;
        const first = merged.get(key);
        merged.set(key, first ? { ...patch, before: first.before } : patch);
    }
    return [...merged.values()];
}

/**
 * Merges the pixels of two adjacent steps of one layer: `before` from the older, `after` from the
 * newer. `null` when tiles and a full frame cannot be combined.
 */
export function mergeLayerPixels(older: LayerPixels, newer: LayerPixels): LayerPixels | null {
    if (older.kind === 'unchanged') return newer;
    if (newer.kind === 'unchanged') return older;
    if (older.kind === 'tiles' && newer.kind === 'tiles') {
        return {
            kind: 'tiles',
            image: mergeTilePatches(older.image, newer.image),
            mask: mergeTilePatches(older.mask, newer.mask)
        };
    }
    if (older.kind === 'full' && newer.kind === 'full') {
        return { kind: 'full', before: older.before, after: newer.after };
    }
    return null;
}
