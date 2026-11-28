export interface CachedThumbnail {
    data: string;
}

interface CacheEntry extends CachedThumbnail {
    path: string;
}

const thumbnailCache = new Map<string, CacheEntry>();
const MAX_THUMBNAIL_CACHE_SIZE = 600;

/** Sized keys per path, in cache order: least recently used first. */
const sizedKeys = new Map<string, Set<string>>();

function storeEntry(key: string, entry: CacheEntry) {
    thumbnailCache.set(key, entry);
    if (key === entry.path) return;
    let keys = sizedKeys.get(entry.path);
    if (!keys) {
        keys = new Set();
        sizedKeys.set(entry.path, keys);
    }
    keys.delete(key);
    keys.add(key);
}

function dropEntry(key: string, entry: CacheEntry) {
    thumbnailCache.delete(key);
    const keys = sizedKeys.get(entry.path);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) sizedKeys.delete(entry.path);
}

/** A blob URL is revoked only after every owner (cache, grid, strip) released it. */
const blobRefs = new Map<string, number>();

export function retainThumbUrl(url: string) {
    if (!url.startsWith('blob:')) return;
    blobRefs.set(url, (blobRefs.get(url) ?? 0) + 1);
}

export function releaseThumbUrl(url: string) {
    if (!url.startsWith('blob:')) return;
    const refs = blobRefs.get(url);
    if (refs === undefined) {
        console.warn('releaseThumbUrl: unbalanced call', url);
        return;
    }
    if (refs <= 1) {
        blobRefs.delete(url);
        URL.revokeObjectURL(url);
    } else {
        blobRefs.set(url, refs - 1);
    }
}

/**
 * Revokes a URL owned only by the caller. `generateThumbnail` returns blob URLs outside
 * the cache, so a URL missing from the ref counter is expected here.
 */
export function discardThumbUrl(url: string | null | undefined) {
    if (!url || !url.startsWith('blob:')) return;
    if (blobRefs.has(url)) {
        releaseThumbUrl(url);
        return;
    }
    URL.revokeObjectURL(url);
}

/** `size` is the whole thumbnail box (`512x1536`), not a single side. */
function makeCacheKey(path: string, size?: number | string): string {
    return size ? `${path}::${size}` : path;
}

/** Takes over one reference to `data`: the creation ref from `createObjectURL`. */
export function addToThumbnailCache(path: string, data: string, size?: number | string) {
    const key = makeCacheKey(path, size);
    const existing = thumbnailCache.get(key);
    if (existing) {
        if (existing.data === data) return;
        releaseThumbUrl(existing.data);
        dropEntry(key, existing);
    }
    if (thumbnailCache.size >= MAX_THUMBNAIL_CACHE_SIZE) {
        const oldest = thumbnailCache.entries().next().value;
        if (oldest) {
            const [oldestKey, evicted] = oldest;
            releaseThumbUrl(evicted.data);
            dropEntry(oldestKey, evicted);
        }
    }
    if (data.startsWith('blob:')) retainThumbUrl(data);
    storeEntry(key, { data, path });
}

export function getThumbnailFromCache(
    path: string,
    size?: number | string
): CachedThumbnail | undefined {
    const key = makeCacheKey(path, size);
    const cached = thumbnailCache.get(key);
    if (cached) {
        thumbnailCache.delete(key);
        storeEntry(key, cached);
    }
    return cached;
}

/**
 * A thumbnail of any size, for an instant preview; an entry without a size wins.
 * Does not touch LRU order.
 */
export function getAnyThumbnailFromCache(path: string): CachedThumbnail | undefined {
    const direct = thumbnailCache.get(path);
    if (direct) return direct;
    const oldest = sizedKeys.get(path)?.values().next().value;
    return oldest === undefined ? undefined : thumbnailCache.get(oldest);
}

export function removeFromThumbnailCache(path: string) {
    const keys = [path, ...(sizedKeys.get(path) ?? [])];
    for (const key of keys) {
        const entry = thumbnailCache.get(key);
        if (!entry) continue;
        releaseThumbUrl(entry.data);
        dropEntry(key, entry);
    }
}

export function clearThumbnailCache() {
    for (const value of thumbnailCache.values()) {
        releaseThumbUrl(value.data);
    }
    thumbnailCache.clear();
    sizedKeys.clear();
}
