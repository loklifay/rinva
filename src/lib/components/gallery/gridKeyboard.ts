export type FocusKey = 'ArrowRight' | 'ArrowLeft' | 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';

const FOCUS_KEYS: ReadonlySet<string> = new Set<FocusKey>([
    'ArrowRight',
    'ArrowLeft',
    'ArrowDown',
    'ArrowUp',
    'Home',
    'End'
]);

export function isFocusKey(key: string): key is FocusKey {
    return FOCUS_KEYS.has(key);
}

/**
 * Tile index after a key press; `null` means nothing to move. The first press focuses the first
 * tile. Edges do not wrap.
 */
export function nextFocus(
    key: FocusKey,
    focused: number,
    count: number,
    columns: number
): number | null {
    if (count <= 0) return null;
    const columnCount = Math.max(1, Math.floor(columns) || 1);
    const last = count - 1;

    if (focused < 0) return 0;

    switch (key) {
        case 'ArrowRight':
            return Math.min(focused + 1, last);
        case 'ArrowLeft':
            return Math.max(focused - 1, 0);
        case 'ArrowDown':
            return Math.min(focused + columnCount, last);
        case 'ArrowUp':
            return Math.max(focused - columnCount, 0);
        case 'Home':
            return 0;
        case 'End':
            return last;
    }
}

/**
 * Scroll position that brings the tile fully into the viewport; `null` if it is already visible.
 */
export function scrollToShow(
    item: { y: number; height: number },
    viewTop: number,
    viewHeight: number,
    gap: number
): number | null {
    const itemBottom = item.y + item.height;
    const viewBottom = viewTop + viewHeight;

    if (item.y < viewTop) return Math.max(0, item.y - gap);
    if (itemBottom > viewBottom) return Math.max(0, itemBottom - viewHeight + gap);
    return null;
}
