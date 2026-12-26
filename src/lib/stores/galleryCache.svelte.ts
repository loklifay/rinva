import { SvelteMap } from 'svelte/reactivity';
import { createDimensionRegistry } from '#lib/components/gallery/dimensionRegistry.js';
import { createMasonryLayout } from '#lib/components/gallery/masonryLayout.js';
import {
    releaseThumbUrl,
    retainThumbUrl,
    type CachedThumbnail
} from '#lib/services/thumbnail-cache.js';
import type { GroupBy } from '#lib/types/index.js';

const NO_GROUPS: ReadonlySet<string> = new Set();

/** When a tile failed and how many times in a row; the retry pause grows with it. */
export interface ThumbFailure {
    at: number;
    attempts: number;
}

/**
 * Gallery view state that survives leaving the gallery; reset when the folder changes.
 */
class GalleryCache {
    #directory: string | null = null;
    #scrollTop = $state(0);
    #dimensionsVersion = $state(0);
    #staleVersion = $state(0);
    /**
     * Collapsed groups are kept per grouping mode because keys of different modes are not
     * comparable (the empty key means both "other names" and "unknown type").
     */
    readonly #collapsedGroups = new SvelteMap<GroupBy, ReadonlySet<string>>();

    readonly dimensions = createDimensionRegistry();
    readonly masonry = createMasonryLayout();

    readonly thumbnails = new SvelteMap<string, CachedThumbnail>();
    /** Size a tile was delivered for; not reactive, so it does not redraw the tile. */
    readonly #sizeOf = new Map<string, number>();
    readonly failed = new SvelteMap<string, ThumbFailure>();

    get directory(): string | null {
        return this.#directory;
    }

    get scrollTop(): number {
        return this.#scrollTop;
    }

    set scrollTop(value: number) {
        this.#scrollTop = value;
    }

    /**
     * Signals that the dimension registry grew. The map itself is not reactive: copying up to
     * 50,000 entries every 100 ms flush would cost more than the layout.
     */
    get dimensionsVersion(): number {
        return this.#dimensionsVersion;
    }

    bumpDimensions(): void {
        this.#dimensionsVersion++;
    }

    collapsedGroups(groupBy: GroupBy): ReadonlySet<string> {
        return this.#collapsedGroups.get(groupBy) ?? NO_GROUPS;
    }

    /** Always stores a new set so the layout detects the change by reference. */
    setGroupsCollapsed(groupBy: GroupBy, keys: readonly string[], collapsed: boolean): void {
        const current = [...this.collapsedGroups(groupBy)];
        this.#collapsedGroups.set(
            groupBy,
            new Set(
                collapsed ? [...current, ...keys] : current.filter((key) => !keys.includes(key))
            )
        );
    }

    /** `true` when the folder changed and the cache was reset, so thumbnail requests should be cancelled. */
    useDirectory(directory: string | null): boolean {
        if (directory === this.#directory) return false;
        this.#directory = directory;
        this.clear();
        return true;
    }

    clear(): void {
        for (const entry of this.thumbnails.values()) releaseThumbUrl(entry.data);
        this.thumbnails.clear();
        this.#sizeOf.clear();
        this.failed.clear();
        this.dimensions.clear();
        this.masonry.reset();
        this.#collapsedGroups.clear();
        this.#scrollTop = 0;
        this.#dimensionsVersion++;
    }

    /** Signals that some previews are outdated; the grid re-requests the visible ones. */
    get staleVersion(): number {
        return this.#staleVersion;
    }

    /**
     * Keeps the old image on the tile until the new one arrives, avoiding a placeholder
     * flash. Clearing only the size mark makes the scheduler request the preview again.
     */
    markStale(path: string): void {
        const known = this.#sizeOf.delete(path);
        const failed = this.failed.delete(path);
        const measured = this.dimensions.invalidate(path);
        if (known || failed || measured) this.#staleVersion++;
    }

    /** The same URL at a new size only updates the size mark; the blob is already retained. */
    deliver(path: string, url: string, size: number): void {
        this.#sizeOf.set(path, size);
        const previous = this.thumbnails.get(path);
        if (previous?.data === url) return;
        if (previous) releaseThumbUrl(previous.data);
        retainThumbUrl(url);
        this.thumbnails.set(path, { data: url });
    }

    isDelivered(path: string, size: number): boolean {
        return this.thumbnails.has(path) && this.#sizeOf.get(path) === size;
    }

    #dropThumbnail(path: string): void {
        const entry = this.thumbnails.get(path);
        if (entry) releaseThumbUrl(entry.data);
        this.thumbnails.delete(path);
        this.#sizeOf.delete(path);
    }

    forget(path: string): void {
        this.markStale(path);
        this.#dropThumbnail(path);
    }

    /** Evicts the earliest delivered thumbnails, skipping `keep`. */
    capThumbnails(keep: ReadonlySet<string>, limit: number): void {
        if (this.thumbnails.size <= limit) return;
        for (const path of this.thumbnails.keys()) {
            if (this.thumbnails.size <= limit) break;
            if (!keep.has(path)) this.#dropThumbnail(path);
        }
    }
}

export const galleryCache = new GalleryCache();
