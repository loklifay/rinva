/** Maximum frames in a comparison; beyond that a frame is smaller than a thumbnail. */
export const MAX_COMPARE = 6;

export interface CompareGrid {
    columns: number;
    rows: number;
}

/** Frames are usually wider than tall, so up to three share one row. */
export function compareGrid(count: number): CompareGrid {
    const clamped = Math.max(1, Math.min(MAX_COMPARE, Math.floor(count) || 1));
    if (clamped <= 3) return { columns: clamped, rows: 1 };
    if (clamped === 4) return { columns: 2, rows: 2 };
    return { columns: 3, rows: 2 };
}

/** Overlay and difference are defined only for a pair; the difference is `|a - b|`. */
export function supportsPairModes(count: number): boolean {
    return count === 2;
}
