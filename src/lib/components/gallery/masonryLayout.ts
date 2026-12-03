import type { ImageEntry } from '#lib/types/index.js';
import type { ImageSize } from './dimensionRegistry';

export interface LayoutItem {
    image: ImageEntry;
    index: number;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Item of a collapsed group: keeps its `items` index but is not placed in a column. */
    hidden: boolean;
}

/** Full-width group header that starts a new row. */
export interface LayoutHeader {
    key: string;
    /** Index of the group's first item. */
    index: number;
    y: number;
    height: number;
    collapsed: boolean;
}

export interface Layout {
    items: LayoutItem[];
    /** Items of each column in ascending y. */
    columnItems: LayoutItem[][];
    headers: LayoutHeader[];
    totalHeight: number;
}

export interface LayoutParams {
    columns: number;
    columnWidth: number;
    gap: number;
    /**
     * Group key per item; empty means no grouping. Supplied by the store, which orders files by
     * the same key.
     */
    groupKeys?: readonly string[];
    /** Header height; 0 disables headers. */
    headerHeight?: number;
    /** Collapsed groups keep only their header. Ignored without headers. */
    collapsed?: ReadonlySet<string>;
}

/** Column heights are snapshotted every this many items; a recompute resumes from a snapshot. */
const CHECKPOINT_STEP = 512;

const NO_COLLAPSED: ReadonlySet<string> = new Set();

interface LayoutCache extends LayoutParams {
    collapsed: ReadonlySet<string>;
    images: ImageEntry[];
    sizes: ReadonlyMap<string, ImageSize>;
    /** Size-only updates seen for `images`. The second one pays for `positions`. */
    sizeUpdates: number;
    /** First index of each path in `images`, built lazily. */
    positions: Map<string, number> | null;
    items: LayoutItem[];
    columnItems: LayoutItem[][];
    headers: LayoutHeader[];
    /** Dimensions each item was computed from, compared by reference. */
    usedSizes: Array<ImageSize | undefined>;
    /** Group each item was computed in. */
    usedGroupKeys: Array<string | undefined>;
    checkpoints: number[][];
    result: Layout;
}

/**
 * First position where `before` stops holding; `before` must be true on a prefix and false on the
 * rest.
 */
function partitionPoint<T>(sorted: readonly T[], before: (item: T) => boolean): number {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (before(sorted[mid])) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * First item whose group is collapsed in one set and expanded in the other. The prefix comparison
 * cannot see collapsing, since files and their groups are unchanged.
 */
function firstToggled(
    headers: readonly LayoutHeader[],
    before: ReadonlySet<string>,
    after: ReadonlySet<string>
): number {
    if (before === after) return Infinity;
    const header = headers.find((header) => before.has(header.key) !== after.has(header.key));
    return header?.index ?? Infinity;
}

/** First item that differs from the cached input, found by comparing every item. */
function firstDifference(
    cache: LayoutCache,
    images: ImageEntry[],
    sizes: ReadonlyMap<string, ImageSize>,
    groupKeys: readonly string[] | undefined
): number {
    const common = Math.min(cache.items.length, images.length);
    let index = 0;
    while (
        index < common &&
        cache.items[index].image === images[index] &&
        cache.usedSizes[index] === sizes.get(images[index].path) &&
        cache.usedGroupKeys[index] === groupKeys?.[index]
    ) {
        index++;
    }
    return index;
}

/** First item among `changed`. `images` must be the cached list. */
function firstChanged(
    cache: LayoutCache,
    images: ImageEntry[],
    changed: ReadonlySet<string>
): number {
    let positions = cache.positions;
    if (positions === null) {
        positions = new Map();
        for (let index = 0; index < images.length; index++) {
            if (!positions.has(images[index].path)) positions.set(images[index].path, index);
        }
        cache.positions = positions;
    }
    let first = images.length;
    for (const path of changed) {
        const index = positions.get(path);
        if (index !== undefined && index < first) first = index;
    }
    return first;
}

/**
 * Incremental masonry layout. An item's position depends only on earlier items, so changing item
 * k recomputes only the tail `[k, N)`. Each instance caches for a single grid.
 */
export function createMasonryLayout() {
    let cache: LayoutCache | null = null;

    return {
        /**
         * `changed` lists the paths whose `sizes` entry may differ from the previous
         * call. `null` or omitted compares the whole cached prefix.
         */
        compute(
            images: ImageEntry[],
            sizes: ReadonlyMap<string, ImageSize>,
            params: LayoutParams,
            changed: ReadonlySet<string> | null = null
        ): Layout {
            const { columns, columnWidth, gap, groupKeys, headerHeight = 0 } = params;
            const grouped = headerHeight > 0 && !!groupKeys;
            const collapsed = grouped ? (params.collapsed ?? NO_COLLAPSED) : NO_COLLAPSED;

            if (images.length === 0 || columns === 0) {
                cache = null;
                return { items: [], columnItems: [], headers: [], totalHeight: 0 };
            }

            const reusable =
                cache &&
                cache.columns === columns &&
                cache.columnWidth === columnWidth &&
                cache.gap === gap &&
                (cache.headerHeight ?? 0) === headerHeight
                    ? cache
                    : null;

            let dirtyFrom = 0;
            if (reusable) {
                // Lists are replaced, never mutated, so the same array means the same files.
                const sizesOnly =
                    changed !== null &&
                    images === reusable.images &&
                    sizes === reusable.sizes &&
                    groupKeys === reusable.groupKeys;
                if (sizesOnly) reusable.sizeUpdates++;
                // While a list is replaced every frame, an index built on the first update
                // would serve only that update and cost more than the comparison.
                dirtyFrom =
                    sizesOnly && reusable.sizeUpdates > 1
                        ? firstChanged(reusable, images, changed)
                        : firstDifference(reusable, images, sizes, groupKeys);
                dirtyFrom = Math.min(
                    dirtyFrom,
                    firstToggled(reusable.headers, reusable.collapsed, collapsed)
                );
                if (dirtyFrom === images.length && reusable.items.length === images.length) {
                    return reusable.result;
                }
            }

            const resumeAt = reusable
                ? Math.floor(dirtyFrom / CHECKPOINT_STEP) * CHECKPOINT_STEP
                : 0;
            const items = reusable ? reusable.items : [];
            const usedSizes = reusable ? reusable.usedSizes : [];
            const usedGroupKeys = reusable ? reusable.usedGroupKeys : [];
            const headers = reusable ? reusable.headers : [];
            const checkpoints = reusable ? reusable.checkpoints : [];
            const columnItems: LayoutItem[][] = reusable
                ? reusable.columnItems
                : Array.from({ length: columns }, () => []);

            // Read before truncation: this snapshot holds the column heights right before resumeAt.
            const checkpointIndex = resumeAt / CHECKPOINT_STEP;
            const columnHeights: number[] =
                checkpoints[checkpointIndex]?.slice() ?? new Array(columns).fill(0);

            items.length = resumeAt;
            usedSizes.length = resumeAt;
            usedGroupKeys.length = resumeAt;
            checkpoints.length = checkpointIndex;
            while (headers.length > 0 && headers[headers.length - 1].index >= resumeAt) {
                headers.pop();
            }
            for (const column of columnItems) {
                column.length = partitionPoint(column, (item) => item.index < resumeAt);
            }

            let hidingGroup = grouped && resumeAt > 0 && collapsed.has(groupKeys[resumeAt - 1]);

            for (let i = resumeAt; i < images.length; i++) {
                if (i % CHECKPOINT_STEP === 0) {
                    checkpoints[i / CHECKPOINT_STEP] = columnHeights.slice();
                }

                // The header goes below the tallest column so it never cuts the previous group.
                if (grouped && (i === 0 || groupKeys[i] !== groupKeys[i - 1])) {
                    const top = Math.max(...columnHeights);
                    hidingGroup = collapsed.has(groupKeys[i]);
                    headers.push({
                        key: groupKeys[i],
                        index: i,
                        y: top,
                        height: headerHeight,
                        collapsed: hidingGroup
                    });
                    columnHeights.fill(top + headerHeight);
                }

                const image = images[i];
                const dims = sizes.get(image.path);

                if (hidingGroup) {
                    items.push({
                        image,
                        index: i,
                        x: 0,
                        y: columnHeights[0],
                        width: columnWidth,
                        height: 0,
                        hidden: true
                    });
                    usedSizes.push(dims);
                    usedGroupKeys.push(groupKeys?.[i]);
                    continue;
                }
                const height = dims
                    ? Math.round(columnWidth / (dims.width / dims.height))
                    : columnWidth;

                let shortestColumn = 0;
                let minHeight = columnHeights[0];
                for (let j = 1; j < columns; j++) {
                    if (columnHeights[j] < minHeight) {
                        minHeight = columnHeights[j];
                        shortestColumn = j;
                    }
                }

                const item: LayoutItem = {
                    image,
                    index: i,
                    x: shortestColumn * (columnWidth + gap),
                    y: columnHeights[shortestColumn],
                    width: columnWidth,
                    height,
                    hidden: false
                };

                items.push(item);
                usedSizes.push(dims);
                usedGroupKeys.push(groupKeys?.[i]);
                columnItems[shortestColumn].push(item);
                columnHeights[shortestColumn] += height + gap;
            }

            const result: Layout = {
                items,
                columnItems,
                headers,
                totalHeight: Math.max(...columnHeights)
            };
            const sameList = reusable?.images === images;
            cache = {
                ...result,
                images,
                sizes,
                sizeUpdates: sameList && reusable ? reusable.sizeUpdates : 0,
                positions: sameList && reusable ? reusable.positions : null,
                columns,
                columnWidth,
                gap,
                groupKeys,
                headerHeight,
                collapsed,
                usedSizes,
                usedGroupKeys,
                checkpoints,
                result
            };
            return result;
        },

        reset() {
            cache = null;
        }
    };
}

/**
 * Derived from the next header rather than stored, so items appended to the last group do not
 * invalidate existing headers.
 */
export function groupSize(layout: Layout, header: LayoutHeader): number {
    const next = partitionPoint(layout.headers, (other) => other.index <= header.index);
    return (layout.headers[next]?.index ?? layout.items.length) - header.index;
}

export interface ShownOrder {
    paths: readonly string[];
    /** Layout index of each shown tile; `null` when all are shown and indices match. */
    indices: readonly number[] | null;
}

/**
 * Tiles outside collapsed groups in list order; arrow keys and Shift ranges walk this order.
 */
export function shownOrder(
    paths: readonly string[],
    groupKeys: readonly string[] | undefined,
    collapsed: ReadonlySet<string>
): ShownOrder {
    if (!groupKeys || collapsed.size === 0) return { paths, indices: null };

    const shownPaths: string[] = [];
    const indices: number[] = [];
    let hiding = false;
    for (let i = 0; i < paths.length; i++) {
        if (i === 0 || groupKeys[i] !== groupKeys[i - 1]) hiding = collapsed.has(groupKeys[i]);
        if (hiding) continue;
        shownPaths.push(paths[i]);
        indices.push(i);
    }
    return { paths: shownPaths, indices };
}

/** Position of a layout item among the shown ones; `-1` if its group is collapsed. */
export function shownPosition(order: ShownOrder, index: number): number {
    if (order.indices === null) return index;
    const position = partitionPoint(order.indices, (shown) => shown < index);
    return order.indices[position] === index ? position : -1;
}

/** Headers never overlap, so both edges are ascending and found by binary search. */
export function headersInRange(layout: Layout, top: number, bottom: number): LayoutHeader[] {
    const { headers } = layout;
    const start = partitionPoint(headers, (header) => header.y + header.height <= top);
    const end = partitionPoint(headers, (header) => header.y < bottom);
    return headers.slice(start, end);
}

/**
 * Items intersecting the vertical range in ascending y, which is also DOM order and thumbnail
 * load priority. Only the item before the first in-range one can cross the top edge.
 */
export function visibleInRange(layout: Layout, top: number, bottom: number): LayoutItem[] {
    const out: LayoutItem[] = [];

    for (const column of layout.columnItems) {
        let start = partitionPoint(column, (item) => item.y < top);
        if (start > 0 && column[start - 1].y + column[start - 1].height > top) {
            start--;
        }
        for (let i = start; i < column.length && column[i].y < bottom; i++) {
            out.push(column[i]);
        }
    }

    out.sort((a, b) => a.y - b.y);
    return out;
}
