import { logError, logWarning } from '#lib/services/diagnostics.js';
import type { BehaviorSettings, GroupBy, ImageEntry, SortBy, SortOrder } from '#lib/types/index.js';
import {
    listImages,
    listImagesStreaming,
    listArchiveImages,
    entriesForPaths,
    probeListingPaths,
    getDirectoryFromFile,
    getExplorerSort,
    getNaturalNameOrder,
    startWatching,
    stopWatching,
    checkDirectoryAccessible,
    isDirectory,
    type ListingEvent
} from '#lib/services/tauri/index.js';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { isArchivePath, typeNames } from '#lib/services/extensions.js';
import {
    DATE_GROUPS,
    SIZE_GROUPS,
    firstDayOfWeek,
    groupKeyOf,
    type GroupContext
} from '#lib/grouping.js';
import { clearThumbnailCache } from '#lib/services/thumbnail-cache.js';
import { invalidateThumbnails } from '#lib/services/thumbnail-loader.js';
import { matchesTypeFilter, NO_TYPE_FILTER, type TypeFilter } from '#lib/utils.js';
import { coalesceFrame } from '#lib/frameThrottle.js';
import type { Renames } from '#lib/services/own-writes.js';
import { fileNameOf, folderOf, pathKey, splitExtension, withFileName } from '#lib/paths.js';
import { captureDatesStore } from '#lib/stores/captureDates.svelte.js';
import { galleryCache } from '#lib/stores/galleryCache.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { marksStore } from '#lib/stores/marks.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { t } from '#lib/i18n/index.js';
import { get } from 'svelte/store';
import { settingsStore } from '#lib/stores/settings.svelte.js';

/**
 * An archive and the clipboard are copies in the app cache: read-only, unwatched, and
 * without an Explorer order.
 */
export type GallerySource = 'folder' | 'archive' | 'clipboard';

const NO_COLLAPSED_GROUPS: ReadonlySet<string> = new Set();

/**
 * `images` is `$state.raw` because a deep proxy would add a trap on every read during
 * sorting and layout. The array must not be mutated in place; assign a new one.
 */
class GalleryState {
    directory = $state<string | null>(null);
    images = $state.raw<ImageEntry[]>([]);
    currentIndex = $state(0);
    totalCount = $state(0);
    loading = $state(false);
    sortBy = $state<SortBy>('name');
    sortOrder = $state<SortOrder>('asc');
    groupBy = $state<GroupBy>('none');
    groupOrder = $state<SortOrder>('desc');

    /**
     * Shared by the gallery and the viewer. Filtered-out entries stay in `images` but are
     * skipped by browsing, the grid and the thumbnail strip.
     */
    typeFilter = $state<TypeFilter>(NO_TYPE_FILTER);

    source = $state<GallerySource>('folder');

    /**
     * Includes subfolders (except hidden folders and links). Opening another folder or file
     * turns it off, so a file at a drive root never walks the whole drive.
     */
    recursive = $state(false);

    /**
     * The file being opened, until its entry appears in the list. `currentImage` stays empty
     * meanwhile because `currentIndex` points into a partial listing.
     */
    pendingPath = $state<string | null>(null);
}

/**
 * A set of files dropped on the window; while set, navigation is limited to it. Any
 * ordinary folder or file open clears it.
 */
let customPaths: Set<string> | null = null;

/**
 * Unique folders of the set, with the open image's folder first. A drive root gets a
 * trailing separator because Windows treats `C:` as the drive's current directory, not its root.
 */
function foldersOf(directory: string, paths: readonly string[]): string[] {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local map of one call, no reactivity needed
    const folders = new Map([[pathKey(directory), directory]]);
    for (const path of paths) {
        const parent = folderOf(path);
        const folder = /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
        if (!folders.has(pathKey(folder))) folders.set(pathKey(folder), folder);
    }
    return [...folders.values()];
}

/**
 * The exact spelling first. A case-insensitive match counts only when it is unique: a
 * case-sensitive folder may hold both `A.jpg` and `a.jpg`. `-1` if there is no answer.
 */
function indexOfPath(images: readonly ImageEntry[], path: string): number {
    const exact = images.findIndex((image) => image.path === path);
    if (exact >= 0) return exact;

    const key = pathKey(path);
    let found = -1;
    for (let index = 0; index < images.length; index += 1) {
        if (pathKey(images[index].path) !== key) continue;
        if (found >= 0) return -1;
        found = index;
    }
    return found;
}

/** Name ranks from the backend's StrCmpLogicalW; `naturalCompare` is used until they are computed. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const nameRanks = new Map<string, number>();

/**
 * Rank requests made while one runs merge into a single retry on a fresh snapshot.
 * A stale reply is dropped: its ranks mixed with the approximation give no consistent order.
 */
let ranksRequested = false;
let ranksRunningFor: number | null = null;

function naturalCompare(a: string, b: string): number {
    const regex = /(\d+)|(\D+)/g;

    const aParts = a.toLowerCase().match(regex) || [];
    const bParts = b.toLowerCase().match(regex) || [];

    const len = Math.min(aParts.length, bParts.length);

    for (let i = 0; i < len; i++) {
        const aPart = aParts[i];
        const bPart = bParts[i];

        const aNum = parseInt(aPart, 10);
        const bNum = parseInt(bPart, 10);

        if (!isNaN(aNum) && !isNaN(bNum)) {
            if (aNum !== bNum) return aNum - bNum;
        } else {
            const cmp = aPart.localeCompare(bPart);
            if (cmp !== 0) return cmp;
        }
    }

    return aParts.length - bParts.length;
}

/** Type names from the Windows registry and their order; constant per session. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const typeNameByExtension = new Map<string, string>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const typeNameRanks = new Map<string, number>();

/** Files without a shell type name sort last. */
const UNKNOWN_TYPE_RANK = Number.MAX_SAFE_INTEGER;

function typeNameOf(extension: string): string {
    return typeNameByExtension.get(extension.toLowerCase()) ?? '';
}

function typeRankOf(entry: ImageEntry): number {
    const name = typeNameOf(entry.extension);
    return name ? (typeNameRanks.get(name) ?? UNKNOWN_TYPE_RANK) : UNKNOWN_TYPE_RANK;
}

/**
 * Date reference shared by sorting and grid group headers; refreshed on every sort.
 */
let groupNow = new Date();
let groupWeekStartDay = firstDayOfWeek();

function groupContext(): GroupContext {
    return { now: groupNow, weekStartDay: groupWeekStartDay, typeNameOf };
}

/** Group rank grows in the ascending sort direction. */
function groupRanks(images: ImageEntry[], groupBy: GroupBy): Map<string, number> {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const ranks = new Map<string, number>();
    if (groupBy === 'none') return ranks;

    const context = groupContext();

    if (groupBy === 'date') {
        // DATE_GROUPS is ordered newest first.
        DATE_GROUPS.forEach((key, index) => ranks.set(key, DATE_GROUPS.length - 1 - index));
        return ranks;
    }

    if (groupBy === 'size') {
        SIZE_GROUPS.forEach((key, index) => ranks.set(key, index));
        return ranks;
    }

    if (groupBy === 'type') {
        for (const image of images) {
            const key = groupKeyOf(image, groupBy, context);
            if (!ranks.has(key)) ranks.set(key, typeRankOf(image));
        }
        return ranks;
    }

    const keys = [...new Set(images.map((image) => groupKeyOf(image, groupBy, context)))];
    keys.sort(naturalCompare);
    keys.forEach((key, index) => ranks.set(key, index));
    return ranks;
}

function sortImages(
    images: ImageEntry[],
    sortBy: SortBy,
    sortOrder: SortOrder,
    groupBy: GroupBy = 'none',
    groupOrder: SortOrder = 'desc'
): ImageEntry[] {
    groupNow = new Date();
    groupWeekStartDay = firstDayOfWeek();
    return [...images].sort(orderingOf(images, sortBy, sortOrder, groupBy, groupOrder));
}

/** Like [`sortImages`], but an already ordered list is returned as the same array. */
function resortImages(
    images: ImageEntry[],
    sortBy: SortBy,
    sortOrder: SortOrder,
    groupBy: GroupBy,
    groupOrder: SortOrder
): ImageEntry[] {
    groupNow = new Date();
    groupWeekStartDay = firstDayOfWeek();
    const compare = orderingOf(images, sortBy, sortOrder, groupBy, groupOrder);
    for (let index = 1; index < images.length; index += 1) {
        if (compare(images[index - 1], images[index]) > 0) return [...images].sort(compare);
    }
    return images;
}

/**
 * Does not refresh the date reference, so inserts compare with the list's own sort.
 * `images` is the whole future list, used to rank groups.
 */
function orderingOf(
    images: ImageEntry[],
    sortBy: SortBy,
    sortOrder: SortOrder,
    groupBy: GroupBy,
    groupOrder: SortOrder
): (a: ImageEntry, b: ImageEntry) => number {
    const compareNames = (a: ImageEntry, b: ImageEntry): number => {
        const rankA = nameRanks.get(a.path);
        const rankB = nameRanks.get(b.path);
        return rankA !== undefined && rankB !== undefined
            ? rankA - rankB
            : naturalCompare(a.name, b.name);
    };

    const compareSort = (a: ImageEntry, b: ImageEntry): number => {
        let comparison = 0;

        switch (sortBy) {
            case 'name':
                comparison = compareNames(a, b);
                break;

            case 'date':
                comparison = a.modified - b.modified;
                break;

            case 'created':
                comparison = a.created - b.created;
                break;

            case 'taken': {
                const takenA = captureDatesStore.of(a.path) ?? null;
                const takenB = captureDatesStore.of(b.path) ?? null;
                // Undated and not yet read files go last in both directions, so the dated
                // sequence stays at the top while dates arrive.
                if ((takenA === null) !== (takenB === null)) return takenA === null ? 1 : -1;
                comparison =
                    takenA !== null && takenB !== null ? takenA - takenB : a.modified - b.modified;
                if (comparison === 0) comparison = compareNames(a, b);
                break;
            }

            case 'type': {
                const typeDiff = typeRankOf(a) - typeRankOf(b);
                comparison = typeDiff !== 0 ? typeDiff : compareNames(a, b);
                break;
            }

            case 'size':
                comparison = a.size - b.size;
                break;

            case 'rating': {
                const ratingDiff = marksStore.of(a.path).rating - marksStore.of(b.path).rating;
                comparison = ratingDiff !== 0 ? ratingDiff : compareNames(a, b);
                break;
            }
        }

        return sortOrder === 'asc' ? comparison : -comparison;
    };

    if (groupBy === 'none') {
        return compareSort;
    }

    const context = groupContext();
    const ranks = groupRanks(images, groupBy);
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const keys = new Map<string, string>();
    const keyOf = (image: ImageEntry) => {
        let key = keys.get(image.path);
        if (key === undefined) {
            key = groupKeyOf(image, groupBy, context);
            keys.set(image.path, key);
        }
        return key;
    };

    const rankOf = (image: ImageEntry) => ranks.get(keyOf(image)) ?? 0;

    return (a, b) => {
        const rankDiff = rankOf(a) - rankOf(b);
        if (rankDiff !== 0) {
            return groupOrder === 'asc' ? rankDiff : -rankDiff;
        }
        return compareSort(a, b);
    };
}

/** An equal entry from `extra` goes after existing ones, as in a stable sort. */
function mergeInto(
    sorted: ImageEntry[],
    extra: ImageEntry[],
    compare: (a: ImageEntry, b: ImageEntry) => number
): ImageEntry[] {
    const incoming = [...extra].sort(compare);
    const merged: ImageEntry[] = [];
    let next = 0;
    for (const image of sorted) {
        while (next < incoming.length && compare(incoming[next], image) < 0) {
            merged.push(incoming[next]);
            next += 1;
        }
        merged.push(image);
    }
    for (; next < incoming.length; next += 1) merged.push(incoming[next]);
    return merged;
}

/** All fields that determine list position, except the rating. */
function sameOrderKeys(a: ImageEntry, b: ImageEntry): boolean {
    return (
        a.name === b.name &&
        a.extension === b.extension &&
        a.size === b.size &&
        a.modified === b.modified &&
        a.created === b.created
    );
}

/**
 * In-memory copies only; the backend rekeys the disk thumbnail cache before reporting the edit.
 */
function dropStaleCaches(path: string) {
    dropStalePixels(path);
    dropStaleMetadata(path);
}

function dropStalePixels(path: string) {
    invalidateThumbnails(path);
    galleryCache.markStale(path);
    imageStore.contentChanged(path);
}

/** Nothing about a file that left the list may be taken for a new file under its name. */
function dropRemoved(paths: ReadonlySet<string>) {
    if (paths.size === 0) return;
    for (const path of paths) {
        invalidateThumbnails(path);
        galleryCache.forget(path);
        imageStore.invalidateCache(path);
    }
    captureDatesStore.forget(paths);
    marksStore.forget(paths);
}

/**
 * Marks are re-read by the chunked folder pass, those of the shown file at once, because the viewer
 * runs no folder pass.
 */
function dropLostMetadata(paths: ReadonlySet<string>) {
    for (const path of paths) captureDatesStore.invalidate(path);
    marksStore.forget(paths);
    const shown = imageStore.requestedPath;
    if (shown) void marksStore.ensure(shown);
}

function withoutExtensionKey(path: string): string {
    return pathKey(withFileName(path, splitExtension(path).stem));
}

/**
 * Whose captions may have changed. The backend reads `<file name>.xmp`, or `<stem>.xmp`
 * when the stem has one image; both reduce to the path key without the last extension.
 */
function metadataTouchedBy(paths: string[]): (path: string) => boolean {
    const keys = new Set(paths.map(withoutExtensionKey));
    return (path) => keys.has(pathKey(path)) || keys.has(withoutExtensionKey(path));
}

function dropStaleMetadata(path: string) {
    captureDatesStore.invalidate(path);
    void marksStore.refresh(path);
}

/**
 * A reported file counts as rewritten even with the same size and time; mtime has
 * one-second granularity. `redated` keeps caches: the creation time is not in any cache key.
 */
function revisionOf(
    old: ImageEntry,
    fresh: ImageEntry,
    reported: Set<string>,
    touchesMetadata: (path: string) => boolean
): 'same' | 'redated' | 'rewritten' | 'relabelled' {
    if (
        reported.has(pathKey(fresh.path)) ||
        old.size !== fresh.size ||
        old.modified !== fresh.modified
    ) {
        return 'rewritten';
    }
    if (touchesMetadata(fresh.path)) return 'relabelled';
    return old.created === fresh.created ? 'same' : 'redated';
}

interface SyncRequest {
    full: boolean;
    paths: string[];
    /**
     * Watched folders whose events were lost: every file in them counts as changed.
     */
    lostIn: string[];
}

function mergeSync(into: SyncRequest | null, request: SyncRequest): SyncRequest {
    if (!into) return { ...request, paths: [...request.paths], lostIn: [...request.lostIn] };
    into.full ||= request.full;
    into.paths.push(...request.paths);
    into.lostIn.push(...request.lostIn);
    return into;
}

/** Whether a path lies directly in one of `folders`, or anywhere below one when `recursive`. */
function inFolders(folders: readonly string[], recursive: boolean): (path: string) => boolean {
    const keys = folders.map(pathKey);
    const subtrees = keys.map((key) => (key.endsWith('\\') ? key : `${key}\\`));
    return (path) => {
        const key = pathKey(path);
        const folder = folderOf(key);
        return (
            keys.includes(folder) ||
            (recursive && subtrees.some((subtree) => key.startsWith(subtree)))
        );
    };
}

/**
 * Whether two paths with one [`pathKey`] below `rootKey` are spelled alike from there down. A
 * case-sensitive folder may hold both spellings as different files.
 */
function sameSpellingBelow(rootKey: string, a: string, b: string): boolean {
    const tailLength = pathKey(a).length - rootKey.length;
    const tail = (path: string) => path.slice(-tailLength).replaceAll('/', '\\');
    return tail(a) === tail(b);
}

/** Adds the [`pathKey`] folders of the entries below `rootKey` (exclusive) to `folders`. */
function addFoldersBelow(
    folders: Set<string>,
    rootKey: string,
    images: Iterable<ImageEntry>
): Set<string> {
    for (const image of images) {
        for (
            let folder = folderOf(pathKey(image.path));
            folder.length > rootKey.length && !folders.has(folder);
            folder = folderOf(folder)
        ) {
            folders.add(folder);
        }
    }
    return folders;
}

/**
 * Valid while the list is the same array. On a key collision (case-sensitive folder) the
 * last entry wins.
 */
interface ListingIndex {
    /** A targeted reconcile moves the index to its new list. */
    images: readonly ImageEntry[];
    rootKey: string;
    byKey: Map<string, ImageEntry>;
    byStem: Map<string, Set<string>>;
    /** `null` when not needed yet or outdated after a removal. */
    folders: Set<string> | null;
    /** Keys shared by several entries. Only an index without them can be edited in place. */
    ambiguous: ReadonlySet<string>;
}

function buildListingIndex(images: readonly ImageEntry[], rootKey: string): ListingIndex {
    const byKey = new Map<string, ImageEntry>();

    const byStem = new Map<string, Set<string>>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read only by store operations
    const ambiguous = new Set<string>();
    for (const image of images) {
        const known = byKey.size;
        indexEntry(byKey, byStem, image);
        if (byKey.size === known) ambiguous.add(pathKey(image.path));
    }
    return { images, rootKey, byKey, byStem, folders: null, ambiguous };
}

function indexEntry(
    byKey: Map<string, ImageEntry>,
    byStem: Map<string, Set<string>>,
    image: ImageEntry
) {
    const key = pathKey(image.path);
    byKey.set(key, image);
    const stem = withoutExtensionKey(image.path);
    const siblings = byStem.get(stem);

    if (siblings === undefined) byStem.set(stem, new Set([key]));
    else siblings.add(key);
}

function unindexEntry(index: ListingIndex, image: ImageEntry) {
    const key = pathKey(image.path);
    if (index.byKey.get(key) !== image) return;
    index.byKey.delete(key);
    const stem = withoutExtensionKey(image.path);
    const siblings = index.byStem.get(stem);
    siblings?.delete(key);
    if (siblings?.size === 0) index.byStem.delete(stem);
}

function createGalleryStore() {
    const state = new GalleryState();

    // Archives are skipped when browsing; the viewer cannot show one.
    const passesFilter = (image: ImageEntry) =>
        !image.isArchive && matchesTypeFilter(image.name, state.typeFilter);

    function seek(from: number, step: number, loop: boolean): number | null {
        if (state.pendingPath !== null) return null;
        const count = state.images.length;

        for (let moved = 1; moved <= count; moved += 1) {
            const target = from + step * moved;
            if ((target < 0 || target >= count) && !loop) return null;

            const index = ((target % count) + count) % count;
            if (passesFilter(state.images[index])) return index;
        }

        return null;
    }

    /**
     * The entry that takes the place of a vanished one at `index`: the nearest browsable entry
     * in the browsing direction, then in the opposite one. Without any, the clamped index.
     */
    function successorAt(index: number): number {
        const images = state.images;
        const forward = images.findIndex((image, i) => i >= index && passesFilter(image));
        const backward = images.findLastIndex((image, i) => i < index && passesFilter(image));
        const [preferred, fallback] =
            browsingStep === 1 ? [forward, backward] : [backward, forward];
        if (preferred >= 0) return preferred;
        if (fallback >= 0) return fallback;
        return Math.min(index, Math.max(0, images.length - 1));
    }

    type Navigation = {
        source: ImageEntry[];
        filter: TypeFilter;
        images: ImageEntry[];
        /** 1-based position among entries passing the filter; `0` if filtered out; `null` if nothing is filtered. */
        positions: Int32Array | null;
    };
    let navigationCache: Navigation | null = null;

    /** The list and filter change only by replacement, so a reference check suffices. */
    function navigation(): Navigation {
        const source = state.images;
        const filter = state.typeFilter;
        if (navigationCache?.source === source && navigationCache.filter === filter) {
            return navigationCache;
        }
        const images = source.filter(passesFilter);
        let positions: Int32Array | null = null;
        if (images.length !== source.length) {
            const table = new Int32Array(source.length);
            let position = 0;
            source.forEach((image, index) => {
                if (passesFilter(image)) table[index] = ++position;
            });
            positions = table;
        }
        navigationCache = {
            source,
            filter,
            images: positions === null ? source : images,
            positions
        };
        return navigationCache;
    }

    let currentOperationId = 0;

    /**
     * Bumped by every open before its first await, and by `claimOpen`. An open that awaits before
     * [`beginOperation`] gives up if a later open was requested meanwhile.
     */
    let latestOpen = 0;

    function beginOperation(): number {
        state.pendingPath = null;
        browsingStep = 1;
        replacements.clear();
        return ++currentOperationId;
    }

    /**
     * Vanished current files with the file shown in their place (`null` if none was left). Paths are
     * exact: `A.jpg` may give way to `a.jpg`. The shown file never has an entry, so a chain ends.
     */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read only by store operations
    const replacements = new Map<string, string | null>();

    function replaceCurrent(vanished: string, index: number) {
        state.currentIndex = successorAt(index);
        const shown = state.images[state.currentIndex]?.path ?? null;
        if (shown !== null) replacements.delete(shown);
        replacements.set(vanished, shown);
    }

    /** The file at the end of the chain that starts at `vanished`. */
    function shownInsteadOf(vanished: string): string | null {
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local set of one call
        const visited = new Set([vanished]);
        let shown = replacements.get(vanished) ?? null;
        while (shown !== null && !visited.has(shown)) {
            const next = replacements.get(shown);
            if (next === undefined) break;
            visited.add(shown);
            shown = next;
        }
        return shown;
    }

    /** Matches the exact spelling, or the only entry that differs in case. */
    function vanishedLookup(): (path: string) => string | null {
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local index of one call
        const byKey = new Map<string, string | null>();
        for (const vanished of replacements.keys()) {
            const key = pathKey(vanished);
            byKey.set(key, byKey.has(key) ? null : vanished);
        }
        return (path) => (replacements.has(path) ? path : (byKey.get(pathKey(path)) ?? null));
    }

    /** Counts user moves, so a listing can tell a move from the position it started at. */
    let userMoves = 0;

    /** Direction of the last `next` or `prev`. Any other move or open resets it to forward. */
    let browsingStep: 1 | -1 = 1;

    /** A user choice overrides a file still waiting for its entry. */
    function choose(index: number, step: 1 | -1 = 1) {
        state.pendingPath = null;
        state.currentIndex = index;
        browsingStep = step;
        userMoves += 1;
    }

    /** The Explorer order is not overwritten by settings in `initFromSettings`. */
    let explorerOrderingApplied = false;

    let typeNamesLoad: Promise<void> | null = null;

    /**
     * The running reconcile and the requests queued behind it. It belongs to one listing: a slow
     * reply for a previous folder neither holds back nor feeds the reconciles of the next one.
     */
    interface SyncSlot {
        opId: number;
        queued: SyncRequest | null;
        /** Settles after the running reconcile and everything queued behind it. */
        run: Promise<void>;
    }

    let activeSync: SyncSlot | null = null;

    let listingIndex: ListingIndex | null = null;

    /** Lazy: streaming listing publishes a new array every frame. */
    function indexOf(images: readonly ImageEntry[], rootKey: string): ListingIndex {
        if (listingIndex?.images !== images || listingIndex.rootKey !== rootKey) {
            listingIndex = buildListingIndex(images, rootKey);
        }
        return listingIndex;
    }

    function branchesOf(index: ListingIndex): Set<string> {
        index.folders ??= addFoldersBelow(new Set(), index.rootKey, index.images);
        return index.folders;
    }

    /**
     * Watcher changes received during the `deferredFor` listing; replayed so files in
     * already-listed parts are not missed.
     */
    let deferredFor: number | null = null;
    let deferredSync: SyncRequest | null = null;

    function finishLoading(opId: number) {
        if (opId !== currentOperationId) return;
        state.loading = false;
        if (deferredFor !== opId) return;
        deferredFor = null;
        const deferred = deferredSync;
        deferredSync = null;
        if (deferred) void reconcile(deferred);
    }

    /**
     * Requests during a listing or another reconcile are queued and merged into one. Resolves once
     * the request is applied, except during a listing, which applies it when it ends.
     */
    async function reconcile(request: SyncRequest): Promise<void> {
        if (state.loading) {
            if (deferredFor === currentOperationId) deferredSync = mergeSync(deferredSync, request);
            return;
        }

        const directory = state.directory;
        if (!directory) return;

        if (state.source === 'archive') return;

        if (activeSync?.opId === currentOperationId) {
            activeSync.queued = mergeSync(activeSync.queued, request);
            return activeSync.run;
        }

        const slot: SyncSlot = {
            opId: currentOperationId,
            queued: null,
            run: Promise.resolve()
        };
        activeSync = slot;
        slot.run = runSync(slot, directory, request);
        return slot.run;
    }

    async function runSync(slot: SyncSlot, directory: string, request: SyncRequest) {
        const { opId } = slot;
        try {
            const settled = !request.full && (await syncPaths(directory, request.paths, opId));
            if (!settled) await syncAll(directory, request.paths, opId, request.lostIn);
        } catch (e) {
            logWarning('Failed to sync directory', e);
        } finally {
            if (activeSync === slot) activeSync = null;
            if (slot.queued && opId === currentOperationId) await reconcile(slot.queued);
        }
    }

    function outdated(opId: number, directory: string): boolean {
        return opId !== currentOperationId || state.directory !== directory;
    }

    /** The index follows the file, not the position. A vanished file gives way to its successor. */
    function publish(nextImages: ImageEntry[], hasNewFiles: boolean, opId: number) {
        const previousIndex = state.currentIndex;
        const currentPath = state.images[previousIndex]?.path ?? null;

        state.images = nextImages;
        state.totalCount = nextImages.length;

        const nextIndex = currentPath
            ? nextImages.findIndex((img) => img.path === currentPath)
            : -1;
        if (nextIndex >= 0) state.currentIndex = nextIndex;
        else if (currentPath) replaceCurrent(currentPath, previousIndex);
        else state.currentIndex = successorAt(previousIndex);

        if (hasNewFiles) void store.refreshNameRanks(opId);
    }

    /**
     * Entries of unchanged files are reused, so the same reference keeps its tile without a
     * redraw or preview request.
     */
    async function syncAll(
        directory: string,
        changedPaths: string[],
        opId: number,
        lostIn: string[]
    ) {
        const fresh = customPaths
            ? await entriesForPaths([...customPaths])
            : await listImages(directory, state.recursive);
        if (outdated(opId, directory)) return;

        const previous = new Map(state.images.map((img) => [img.path, img]));
        const reported = new Set(changedPaths.map(pathKey));
        const touchesMetadata = metadataTouchedBy(changedPaths);
        const lost = lostIn.length > 0 ? inFolders(lostIn, state.recursive) : null;
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const changed = new Set<string>();
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const relabelled = new Set<string>();
        const merged = fresh.map((entry) => {
            const old = previous.get(entry.path);
            if (!old) return entry;
            const revision = lost?.(entry.path)
                ? 'rewritten'
                : revisionOf(old, entry, reported, touchesMetadata);
            if (revision === 'same') return old;
            if (revision === 'rewritten') changed.add(entry.path);
            else if (revision === 'relabelled') relabelled.add(entry.path);
            return entry;
        });

        const freshPaths = new Set(merged.map((img) => img.path));
        dropRemoved(new Set([...previous.keys()].filter((path) => !freshPaths.has(path))));
        if (lost !== null) {
            for (const path of changed) dropStalePixels(path);
            dropLostMetadata(changed);
        } else {
            for (const path of changed) dropStaleCaches(path);
        }
        for (const path of relabelled) dropStaleMetadata(path);

        const nextImages = sortImages(
            merged,
            state.sortBy,
            state.sortOrder,
            state.groupBy,
            state.groupOrder
        );

        const sameList =
            nextImages.length === state.images.length &&
            nextImages.every((img, i) => img === state.images[i]);
        if (sameList) return;

        publish(
            nextImages,
            nextImages.some((img) => !previous.has(img.path)),
            opId
        );
    }

    /**
     * Reconcile without a folder walk or re-sort. `false` means a full reconcile is needed
     * (unreadable path, a name spelled differently from the listed one, folder touched, or
     * subtree added or removed).
     */
    async function syncPaths(directory: string, changedPaths: string[], opId: number) {
        const rootKey = pathKey(directory);
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local index of one call
        const reported = new Map<string, string>();
        for (const path of changedPaths) {
            const key = pathKey(path);
            const seen = reported.get(key);
            if ((seen !== undefined && seen !== path) || key === rootKey) return false;
            reported.set(key, path);
        }
        const touchesMetadata = metadataTouchedBy(changedPaths);

        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local index of one call
        const query = new Map<string, string>();
        if (customPaths) {
            for (const path of customPaths) {
                const key = pathKey(path);
                if (!reported.has(key) && !touchesMetadata(path)) continue;
                if (query.has(key)) return false;
                query.set(key, path);
            }
        } else {
            // The same entries `touchesMetadata` selects, found through the index.
            const index = indexOf(state.images, rootKey);
            const take = (key: string) => {
                const image = index.byKey.get(key);
                if (image) query.set(key, image.path);
            };
            for (const path of changedPaths) {
                const stem = withoutExtensionKey(path);
                take(stem);
                for (const key of index.byStem.get(stem) ?? []) take(key);
            }
            for (const [key, path] of reported) {
                const listedPath = index.byKey.get(key)?.path;
                if (listedPath !== undefined && !sameSpellingBelow(rootKey, listedPath, path)) {
                    return false;
                }
                query.set(key, listedPath ?? path);
            }
            for (const key of query.keys()) if (index.ambiguous.has(key)) return false;
        }
        if (query.size === 0) return true;

        const branches = state.recursive && !customPaths;
        const knownFolders = branches ? branchesOf(indexOf(state.images, rootKey)) : null;
        const answer = customPaths
            ? { entries: await entriesForPaths([...query.values()]), folders: [], uncertain: false }
            : await probeListingPaths(directory, state.recursive, [...query.values()]);
        if (outdated(opId, directory)) return true;
        if (answer.uncertain) return false;
        if (knownFolders) {
            const folders = new Set(answer.folders.map(pathKey));
            for (const key of reported.keys()) {
                if (knownFolders.has(key) !== folders.has(key)) return false;
            }
        }

        const index = indexOf(state.images, rootKey);
        const listed = index.byKey;
        const fresh = new Map(answer.entries.map((entry) => [pathKey(entry.path), entry]));
        const reportedKeys = new Set(reported.keys());
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local index of one call
        const removed = new Set<ImageEntry>();
        // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local index of one call
        const replaced = new Map<ImageEntry, ImageEntry>();
        const added: ImageEntry[] = [];
        for (const key of query.keys()) {
            const old = listed.get(key);
            const entry = fresh.get(key);
            if (!old) {
                if (entry) added.push(entry);
            } else if (!entry) {
                removed.add(old);
            } else {
                const revision = revisionOf(old, entry, reportedKeys, touchesMetadata);
                if (revision === 'same') continue;
                replaced.set(old, entry);
                if (revision === 'rewritten') dropStaleCaches(entry.path);
                else if (revision === 'relabelled') dropStaleMetadata(entry.path);
            }
        }
        if (removed.size === 0 && replaced.size === 0 && added.length === 0) return true;
        dropRemoved(new Set([...removed].map((image) => image.path)));

        const kept: ImageEntry[] = [];
        const moved = [...added];
        for (const image of state.images) {
            if (removed.has(image)) continue;
            const next = replaced.get(image);
            if (next === undefined) kept.push(image);
            else if (sameOrderKeys(image, next)) kept.push(next);
            else moved.push(next);
        }
        const nextImages =
            moved.length === 0
                ? kept
                : mergeInto(
                      kept,
                      moved,
                      orderingOf(
                          kept.concat(moved),
                          state.sortBy,
                          state.sortOrder,
                          state.groupBy,
                          state.groupOrder
                      )
                  );

        if (index.ambiguous.size === 0) {
            for (const image of removed) unindexEntry(index, image);
            for (const next of replaced.values()) index.byKey.set(pathKey(next.path), next);
            for (const image of added) indexEntry(index.byKey, index.byStem, image);
            if (removed.size > 0) index.folders = null;
            else if (index.folders) addFoldersBelow(index.folders, rootKey, added);
            index.images = nextImages;
        }
        publish(nextImages, added.length > 0, opId);
        return true;
    }

    /** The next open cancels the listing, freeing a blocking-pool thread. */
    let activeListingId: number | null = null;

    function cleanupListeners() {
        if (activeListingId !== null) {
            cancelBatch(activeListingId);
            activeListingId = null;
        }
    }

    /** How long to wait for undelivered trailing batches after the command returns. */
    const LISTING_TAIL_TIMEOUT = 2000;

    /**
     * `complete` runs once, `false` when superseded. It waits for the command's return, which
     * Tauri does not order against channel messages, then closes the stream.
     */
    async function streamDirectory(
        directory: string,
        opId: number,
        complete: (images: ImageEntry[]) => void
    ): Promise<boolean> {
        let closed = false;
        let expectedTotal: number | null = null;
        let notifyCompleted: (() => void) | null = null;
        const received: ImageEntry[] = [];
        let searchedForPending = 0;

        const showReceived = (count: number) => {
            if (closed || opId !== currentOperationId) return;
            state.images = received.slice(0, count);
            state.totalCount = count;
            const pending = state.pendingPath;
            if (pending === null) return;
            for (; searchedForPending < count; searchedForPending += 1) {
                if (received[searchedForPending].path !== pending) continue;
                state.currentIndex = searchedForPending;
                state.pendingPath = null;
                return;
            }
        };
        const publication = coalesceFrame(showReceived, 0);

        const finish = () => {
            if (closed || opId !== currentOperationId) return;
            closed = true;
            publication.cancel();
            complete(received);
            notifyCompleted?.();
        };

        const finishWhenComplete = () => {
            if (expectedTotal !== null && received.length >= expectedTotal) finish();
        };

        const onEvent = (event: ListingEvent) => {
            if (closed || opId !== currentOperationId) return;
            switch (event.kind) {
                case 'batch': {
                    const first = received.length === 0;
                    received.push(...event.data);
                    finishWhenComplete();
                    if (first) showReceived(received.length);
                    else publication.push(received.length);
                    break;
                }
                case 'progress':
                    state.totalCount = event.data;
                    break;
                case 'complete':
                    expectedTotal = event.data;
                    finishWhenComplete();
                    break;
            }
        };

        const listingId = nextBatchId();
        activeListingId = listingId;
        let total: number;
        try {
            total = await listImagesStreaming(listingId, directory, state.recursive, 200, onEvent);
        } catch (e) {
            closed = true;
            publication.cancel();
            throw e;
        }
        if (activeListingId === listingId) activeListingId = null;
        if (opId !== currentOperationId) return false;

        expectedTotal = total;
        finishWhenComplete();

        if (!closed) {
            // A stuck `loading` blocks all further directory sync.
            let tailTimer: ReturnType<typeof setTimeout> | null = null;
            await new Promise<void>((resolve) => {
                notifyCompleted = resolve;
                tailTimer = setTimeout(resolve, LISTING_TAIL_TIMEOUT);
            });
            notifyCompleted = null;
            if (tailTimer !== null) clearTimeout(tailTimer);

            if (opId !== currentOperationId) return false;
            if (!closed) {
                // The count is set from what was listed and cannot show incompleteness.
                const shown = received.length;
                logWarning(`Listing tail lost: got ${shown} of ${total} entries`);
                toast.warning(get(t)('toast.listingIncomplete', { values: { shown, total } }));
                finish();
            }
        }

        return true;
    }

    /**
     * Shared by opening a folder or file and toggling subfolder mode. The caller prepares
     * pre-listing state. `false` when the listing failed or was superseded.
     */
    async function loadFolder(
        directory: string,
        opId: number,
        select: string | null,
        failureKey: string
    ): Promise<boolean> {
        const movesAtStart = userMoves;
        const settle = (images: ImageEntry[]) => {
            // Without a move the index into the partial list is only the start position, not a choice.
            const keepsCurrent = select !== null || userMoves !== movesAtStart;
            const target =
                state.pendingPath ??
                (keepsCurrent ? state.images[state.currentIndex]?.path : null) ??
                select;
            state.images = sortImages(
                images,
                state.sortBy,
                state.sortOrder,
                state.groupBy,
                state.groupOrder
            );
            state.totalCount = state.images.length;
            if (target !== null) {
                const index = indexOfPath(state.images, target);
                state.currentIndex = index >= 0 ? index : 0;
            }
            state.pendingPath = null;
            void store.refreshNameRanks(opId);
        };

        state.pendingPath = select;

        // Start the watcher before listing so files added during the listing are seen.
        deferredFor = opId;
        deferredSync = null;
        try {
            await startWatching([directory], state.recursive);
        } catch (e) {
            logWarning('Failed to start file watcher', e);
        }
        if (opId !== currentOperationId) return false;

        let loaded = false;
        try {
            const finished = await streamDirectory(directory, opId, (images) => {
                settle(images);
                finishLoading(opId);
            });
            if (!finished) return false;
            loaded = true;
        } catch (e) {
            if (opId !== currentOperationId) return false;
            logError('Failed to list folder with streaming, falling back', e);

            try {
                const images = await listImages(directory, state.recursive);
                if (opId !== currentOperationId) return false;
                settle(images);
                loaded = true;
            } catch (fallbackError) {
                logError('Fallback also failed', fallbackError);
                toast.error(get(t)(failureKey));
            }

            finishLoading(opId);
        }

        if (opId !== currentOperationId) return false;
        if (loaded) settingsStore.addRecentFolder(directory);
        state.pendingPath = null;
        cleanupListeners();
        return loaded;
    }

    const store = {
        get state() {
            return state;
        },

        /** Never an archive: the viewer cannot show one, so it stays empty instead. */
        get currentImage(): ImageEntry | null {
            if (state.pendingPath !== null) return null;
            const image = state.images[state.currentIndex];
            return image && !image.isArchive ? image : null;
        },

        /** An edit would go to the copy in the app cache. */
        get readOnly(): boolean {
            return state.source !== 'folder';
        },

        /**
         * Archive pages are extracted on first access, so sorting or filtering by what is inside
         * a file (dimensions, capture date) is unavailable: it would unpack the whole archive.
         */
        get extractsPagesLazily(): boolean {
            return state.source === 'archive';
        },

        /** The order in use: an archive is sorted by name while the capture date is chosen. */
        get effectiveSortBy(): SortBy {
            return this.extractsPagesLazily && state.sortBy === 'taken' ? 'name' : state.sortBy;
        },

        get hasNext(): boolean {
            return seek(state.currentIndex, 1, false) !== null;
        },

        get hasPrev(): boolean {
            return seek(state.currentIndex, -1, false) !== null;
        },

        /** The file a step would navigate to, without performing it. */
        peek(step: 1 | -1, loop: boolean): ImageEntry | null {
            const index = seek(state.currentIndex, step, loop);
            return index === null ? null : (state.images[index] ?? null);
        },

        /** `state.images` itself when nothing is filtered out. */
        get navigableImages(): ImageEntry[] {
            return navigation().images;
        },

        /** Position `0`: the current file is filtered out or not in the listing yet. */
        get navigable(): { position: number; count: number } {
            const { images, positions } = navigation();
            const index = state.currentIndex;
            let position = 0;
            if (state.pendingPath === null && index >= 0 && index < state.images.length) {
                position = positions === null ? index + 1 : positions[index];
            }
            return { position, count: images.length };
        },

        /** Opening another folder resets the filter. */
        setTypeFilter(filter: TypeFilter) {
            state.typeFilter = filter;
        },

        /**
         * Registers an open when the user asks for it. The caller publishes only while `isLatestOpen`.
         */
        claimOpen(): number {
            return ++latestOpen;
        },

        isLatestOpen(intent: number): boolean {
            return intent === latestOpen;
        },

        /** `false` when the open failed or a later one superseded it. */
        async openDirectory(directory: string): Promise<boolean> {
            latestOpen += 1;
            cleanupListeners();
            customPaths = null;
            state.typeFilter = NO_TYPE_FILTER;
            state.recursive = false;
            const opId = beginOperation();

            state.loading = true;
            state.directory = directory;
            state.images = [];
            state.totalCount = 0;
            state.currentIndex = 0;

            clearThumbnailCache();

            // A folder may be named like an archive.
            const archive = (await isArchivePath(directory)) && !(await isDirectory(directory));
            if (opId !== currentOperationId) return false;
            if (archive) return this.openArchive(directory, opId);
            state.source = 'folder';

            return loadFolder(directory, opId, null, 'toast.directoryLoadFailed');
        },

        /**
         * Replaces a dropped set with the folder contents. The thumbnail cache is kept,
         * since a mode change does not outdate previews.
         */
        async setRecursive(recursive: boolean) {
            const directory = state.directory;
            if (!directory || state.source !== 'folder' || recursive === state.recursive) return;

            const select = this.currentImage?.path ?? null;
            cleanupListeners();
            customPaths = null;
            state.recursive = recursive;
            const opId = beginOperation();

            state.loading = true;
            state.images = [];
            state.totalCount = 0;
            state.currentIndex = 0;

            await loadFolder(directory, opId, select, 'toast.directoryLoadFailed');
        },

        /** The entry paths do not exist on disk yet; files are extracted on first access. */
        async openArchive(path: string, opId: number): Promise<boolean> {
            state.source = 'archive';
            stopWatching().catch((e) => logWarning('Failed to stop file watcher', e));

            try {
                const images = await listArchiveImages(path);
                if (opId !== currentOperationId) return false;

                state.images = sortImages(
                    images,
                    this.effectiveSortBy,
                    state.sortOrder,
                    state.groupBy,
                    state.groupOrder
                );
                state.totalCount = images.length;
                void this.refreshNameRanks(opId);
                settingsStore.addRecentFolder(path);
                return true;
            } catch (e) {
                if (opId !== currentOperationId) return false;
                logError('Failed to open archive', e);
                toast.error(get(t)('toast.archiveOpenFailed'));
                return false;
            } finally {
                if (opId === currentOperationId) state.loading = false;
            }
        },

        /** The entry name is a caption, not a file-name hash; "Save as" suggests it. */
        openClipboard(entry: ImageEntry) {
            latestOpen += 1;
            cleanupListeners();
            customPaths = null;
            state.typeFilter = NO_TYPE_FILTER;
            state.recursive = false;
            beginOperation();
            state.source = 'clipboard';
            stopWatching().catch((e) => logWarning('Failed to stop file watcher', e));
            clearThumbnailCache();

            state.directory = null;
            state.images = [{ ...entry, name: `${get(t)('clipboard.snapshotName')}.png` }];
            state.totalCount = 1;
            state.currentIndex = 0;
            state.loading = false;
        },

        /** Sort of an open Explorer window for this folder; runs alongside the listing. */
        async applyExplorerSort(directory: string, opId: number) {
            if (state.source !== 'folder') return;

            try {
                const sort = await getExplorerSort(directory);

                if (!sort || opId !== currentOperationId) return;
                explorerOrderingApplied = true;
                if (
                    sort.by !== state.sortBy ||
                    sort.order !== state.sortOrder ||
                    sort.groupBy !== state.groupBy ||
                    sort.groupOrder !== state.groupOrder
                ) {
                    this.applyOrdering({
                        sortBy: sort.by,
                        sortOrder: sort.order,
                        groupBy: sort.groupBy,
                        groupOrder: sort.groupOrder
                    });
                }
            } catch (e) {
                logWarning('Failed to read Explorer sort', e);
            }
        },

        /**
         * `true` means navigated in place without reloading the folder. In subfolder mode any
         * listed file is in place; a full open would turn the mode off.
         */
        async navigateToFile(
            filePath: string,
            opts?: { followExplorerSort?: boolean }
        ): Promise<boolean> {
            const intent = ++latestOpen;
            if (state.directory && state.images.length > 0) {
                if (state.recursive) {
                    const index = indexOfPath(state.images, filePath);
                    if (index >= 0) {
                        choose(index);
                        return true;
                    }
                }

                const directory = await getDirectoryFromFile(filePath);
                if (intent !== latestOpen) return false;
                if (directory.toLowerCase() === state.directory?.toLowerCase()) {
                    if (opts?.followExplorerSort) {
                        await this.applyExplorerSort(directory, currentOperationId);
                        if (intent !== latestOpen) return false;
                    }

                    const index = indexOfPath(state.images, filePath);
                    if (index >= 0) {
                        choose(index);
                        return true;
                    }
                }
            }

            await this.openFile(filePath, opts);
            return false;
        },

        async openFile(filePath: string, opts?: { followExplorerSort?: boolean }) {
            const intent = ++latestOpen;
            const archive = await isArchivePath(filePath);
            if (intent !== latestOpen) return;
            if (archive) {
                await this.openDirectory(filePath);
                return;
            }

            cleanupListeners();
            customPaths = null;
            state.typeFilter = NO_TYPE_FILTER;
            state.recursive = false;
            state.source = 'folder';
            const opId = beginOperation();

            state.loading = true;

            let directory: string;
            try {
                directory = await getDirectoryFromFile(filePath);
            } catch (e) {
                if (opId !== currentOperationId) return;
                logError('Failed to resolve the folder of a file', e);
                toast.error(get(t)('toast.fileLoadFailed'));
                state.loading = false;
                // The previous list stays open, and its order may have been changed meanwhile.
                this.resort();
                return;
            }
            if (opId !== currentOperationId) return;

            state.directory = directory;
            state.images = [];
            state.totalCount = 0;

            if (opts?.followExplorerSort) {
                void this.applyExplorerSort(directory, opId);
            }

            await loadFolder(directory, opId, filePath, 'toast.fileLoadFailed');
        },

        next(loop: boolean = true) {
            const index = seek(state.currentIndex, 1, loop);
            if (index !== null) choose(index);
        },

        prev(loop: boolean = true) {
            const index = seek(state.currentIndex, -1, loop);
            if (index !== null) choose(index, -1);
        },

        goTo(index: number) {
            if (index >= 0 && index < state.images.length) choose(index);
        },

        /** Filtered-list indices do not match the folder listing shown on screen. */
        goToPath(path: string): boolean {
            const index = state.images.findIndex((image) => image.path === path);
            if (index < 0) return false;

            choose(index);
            return true;
        },

        goToFirst() {
            const index = state.images.findIndex(passesFilter);
            if (index >= 0) choose(index);
        },

        goToLast() {
            for (let index = state.images.length - 1; index >= 0; index -= 1) {
                if (passesFilter(state.images[index])) {
                    choose(index);
                    return;
                }
            }
        },

        async refreshNameRanks(opId: number) {
            if (opId !== currentOperationId) return;
            ranksRequested = true;
            if (ranksRunningFor === opId) return;
            ranksRunningFor = opId;
            try {
                while (ranksRequested) {
                    ranksRequested = false;
                    const snapshot = state.images.map(({ path, name }) => ({ path, name }));
                    if (snapshot.length === 0) break;

                    let ranks: number[];
                    try {
                        ranks = await getNaturalNameOrder(snapshot.map((img) => img.name));
                    } catch (e) {
                        logWarning('Failed to compute natural name order', e);
                        continue;
                    }
                    if (opId !== currentOperationId || ranksRunningFor !== opId) return;
                    if (ranksRequested || ranks.length !== snapshot.length) continue;

                    nameRanks.clear();
                    snapshot.forEach((img, i) => nameRanks.set(img.path, ranks[i]));
                    this.resort();
                }
            } finally {
                if (ranksRunningFor === opId) ranksRunningFor = null;
            }
        },

        /**
         * An unchanged order leaves the list untouched, so a call from `$effect` cannot loop.
         * A streaming listing keeps its arrival order, which `currentIndex` points into, and is
         * sorted once it ends.
         */
        resort() {
            if (state.loading) return;
            const current = state.images;
            const resorted = resortImages(
                current,
                this.effectiveSortBy,
                state.sortOrder,
                state.groupBy,
                state.groupOrder
            );
            if (resorted === current) return;

            const currentPath = this.currentImage?.path;
            state.images = resorted;

            if (currentPath) {
                const newIndex = resorted.findIndex((img) => img.path === currentPath);

                if (newIndex >= 0) {
                    state.currentIndex = newIndex;
                }
            }
        },

        /** Single entry point for changing the order; also saves it to settings. */
        applyOrdering(ordering: {
            sortBy?: SortBy;
            sortOrder?: SortOrder;
            groupBy?: GroupBy;
            groupOrder?: SortOrder;
        }) {
            state.sortBy = ordering.sortBy ?? state.sortBy;
            state.sortOrder = ordering.sortOrder ?? state.sortOrder;
            state.groupBy = ordering.groupBy ?? state.groupBy;
            state.groupOrder = ordering.groupOrder ?? state.groupOrder;

            void this.ensureTypeNames();
            this.resort();

            settingsStore.setSorting(
                state.sortBy,
                state.sortOrder,
                state.groupBy,
                state.groupOrder
            );
        },

        /** Once per session; a caller can await the ready names after an order change. */
        async ensureTypeNames() {
            if (state.sortBy !== 'type' && state.groupBy !== 'type') return;

            typeNamesLoad ??= (async () => {
                try {
                    const names = await typeNames();
                    typeNameByExtension.clear();
                    for (const [extension, name] of names) {
                        typeNameByExtension.set(extension, name);
                    }

                    const distinct = [...new Set([...names.values()].filter(Boolean))];
                    const ranks = await getNaturalNameOrder(distinct);
                    typeNameRanks.clear();
                    distinct.forEach((name, i) => typeNameRanks.set(name, ranks[i] ?? i));

                    this.resort();
                } catch (e) {
                    typeNamesLoad = null;
                    logWarning('Failed to read file type names', e);
                }
            })();

            await typeNamesLoad;
        },

        /** Same context as the ordering, so on-screen group boundaries match the list. */
        groupKey(entry: ImageEntry): string {
            return groupKeyOf(entry, state.groupBy, groupContext());
        },

        /** Without header bars no group is collapsed, since nothing could expand it. */
        get collapsedGroups(): ReadonlySet<string> {
            if (state.groupBy === 'none' || !settingsStore.state.gallery.showGroupHeaders) {
                return NO_COLLAPSED_GROUPS;
            }
            return galleryCache.collapsedGroups(state.groupBy);
        },

        setGroupsCollapsed(keys: readonly string[], collapsed: boolean) {
            if (state.groupBy === 'none') return;
            galleryCache.setGroupsCollapsed(state.groupBy, keys, collapsed);
        },

        /** For the startup load, which an Explorer order read earlier outranks. */
        initFromSettings(behavior: BehaviorSettings) {
            if (!explorerOrderingApplied) this.followSettings(behavior);
        },

        /** Takes the order of an imported or reset profile. Does not write back to settings. */
        followSettings(behavior: BehaviorSettings) {
            state.sortBy = behavior.sortBy;
            state.sortOrder = behavior.sortOrder;
            state.groupBy = behavior.groupBy;
            state.groupOrder = behavior.groupOrder;

            void this.ensureTypeNames();

            if (state.images.length > 0) {
                this.resort();
            }
        },

        sort(sortBy: SortBy, sortOrder: SortOrder) {
            this.applyOrdering({ sortBy, sortOrder });
        },

        setSortBy(sortBy: SortBy) {
            this.applyOrdering({ sortBy });
        },

        setSortOrder(sortOrder: SortOrder) {
            this.applyOrdering({ sortOrder });
        },

        setGroupBy(groupBy: GroupBy) {
            this.applyOrdering({ groupBy });
        },

        setGroupOrder(groupOrder: SortOrder) {
            this.applyOrdering({ groupOrder });
        },

        /**
         * Entries are fetched per path, not by listing folders. All folders of the set are watched.
         * Returns how many files the set shows, `0` when it was not opened as a set.
         */
        async openPaths(filePaths: string[]): Promise<number> {
            if (filePaths.length === 0) return 0;
            if (filePaths.length === 1) {
                await this.openFile(filePaths[0]);
                return 0;
            }

            latestOpen += 1;
            cleanupListeners();
            customPaths = null;
            state.typeFilter = NO_TYPE_FILTER;
            state.recursive = false;
            state.source = 'folder';
            const opId = beginOperation();

            state.loading = true;
            clearThumbnailCache();

            try {
                // `state.directory` is the first file's folder, which avoids an IPC round trip per path.
                const directory = await getDirectoryFromFile(filePaths[0]);
                if (opId !== currentOperationId) return 0;

                // As in `loadFolder`: subscribe before the snapshot and replay changes after it.
                deferredFor = opId;
                deferredSync = null;
                try {
                    await startWatching(foldersOf(directory, filePaths), false);
                } catch (e) {
                    logWarning('Failed to start file watcher', e);
                }
                if (opId !== currentOperationId) return 0;

                const entries = await entriesForPaths(filePaths);
                if (opId !== currentOperationId) return 0;

                if (entries.length === 0) {
                    await this.openFile(filePaths[0]);
                    return 0;
                }

                // All requested files, so one that was unavailable joins the list when it returns.
                customPaths = new Set(filePaths);
                state.directory = directory;
                state.images = sortImages(
                    entries,
                    state.sortBy,
                    state.sortOrder,
                    state.groupBy,
                    state.groupOrder
                );
                state.totalCount = state.images.length;

                const firstIndex = indexOfPath(state.images, filePaths[0]);
                state.currentIndex = firstIndex >= 0 ? firstIndex : 0;

                void this.refreshNameRanks(opId);
                return entries.length;
            } finally {
                if (customPaths === null && deferredFor === opId) deferredFor = null;
                finishLoading(opId);
            }
        },

        /**
         * Refreshes the directory after disk changes; unlike [`openDirectory`] it keeps
         * `currentIndex`, `loading` and the preview cache. An empty `changedPaths` rereads
         * everything.
         */
        async syncDirectory(changedPaths: string[] = []) {
            await reconcile({ full: changedPaths.length === 0, paths: changedPaths, lostIn: [] });
        },

        /**
         * Every file in `folders` counts as changed, its preview not taken from the cache.
         */
        async resyncAfterLostEvents(folders: string[]) {
            await reconcile({ full: true, paths: [], lostIn: folders });
        },

        /** The watcher suppresses echoes of own writes, so affected paths are reconciled from here. */
        async syncOwnWrites(paths: string[], renames?: Renames) {
            const directory = state.directory;
            if (!directory) return;
            if (renames) this.renameImages(renames);
            const inside = inFolders([directory], state.recursive);
            const members = new Set([...(customPaths ?? [])].map(pathKey));
            const touched = paths.filter((path) => members.has(pathKey(path)) || inside(path));
            if (touched.length > 0) await this.syncDirectory(touched);
        },

        /**
         * Shows a restored file again if the file that replaced it is still the current one. The
         * browsing direction is kept.
         */
        returnToRestored(paths: readonly string[]) {
            if (state.pendingPath !== null || replacements.size === 0) return;
            const vanishedAs = vanishedLookup();
            for (const path of paths.toReversed()) {
                const vanished = vanishedAs(path);
                if (vanished === null || !replacements.has(vanished)) continue;
                const shown = shownInsteadOf(vanished);
                const index = indexOfPath(state.images, path);
                if (index < 0) continue;
                replacements.delete(vanished);
                if (shown !== null && shown !== this.currentImage?.path) continue;
                choose(index, browsingStep);
            }
        },

        removeImage(path: string) {
            this.removeImages(new Set([path]));
        },

        /** One pass and one new list however many files are removed. */
        removeImages(paths: ReadonlySet<string>) {
            const previous = state.images;
            const kept = previous.filter((image) => !paths.has(image.path));
            if (kept.length === previous.length) return;
            dropRemoved(paths);

            const current = previous[state.currentIndex];
            let keptBefore = 0;
            for (let index = 0; index < state.currentIndex && index < previous.length; index += 1) {
                if (!paths.has(previous[index].path)) keptBefore += 1;
            }
            state.images = kept;
            state.totalCount = kept.length;

            if (current && paths.has(current.path)) replaceCurrent(current.path, keptBefore);
            else state.currentIndex = keptBefore;
        },

        updateImagePath(oldPath: string, newPath: string) {
            this.renameImages(new Map([[oldPath, newPath]]));
        },

        renameImages(renames: Renames) {
            if (customPaths) {
                customPaths = new Set([...customPaths].map((path) => renames.get(path) ?? path));
            }
            if (!state.images.some((image) => renames.has(image.path))) return;

            const affected = new Set([...renames].flat());
            // An entry under a taken name belongs to a file that is already gone.
            this.removeImages(new Set([...renames.values()].filter((path) => !renames.has(path))));
            state.images = state.images.map((image) => {
                const path = renames.get(image.path);
                return path === undefined ? image : { ...image, path, name: fileNameOf(path) };
            });
            dropRemoved(affected);
            for (const path of renames.values()) replacements.delete(path);
            for (const [vanished, shown] of replacements) {
                if (shown !== null) replacements.set(vanished, renames.get(shown) ?? shown);
            }
            for (const path of affected) nameRanks.delete(path);
            void this.refreshNameRanks(currentOperationId);
        },

        async clear() {
            try {
                await stopWatching();
            } catch (e) {
                logWarning('Failed to stop file watcher', e);
            }

            state.directory = null;
            state.images = [];
            state.pendingPath = null;
            state.currentIndex = 0;
            state.totalCount = 0;
            state.typeFilter = NO_TYPE_FILTER;
            state.recursive = false;
        },

        /** The last folder may be on a disconnected network drive, which would hang the open silently. */
        async openDirectoryWithTimeout(
            directory: string,
            timeoutMs: number = 3000
        ): Promise<boolean> {
            const intent = ++latestOpen;
            try {
                const accessible = await checkDirectoryAccessible(directory, timeoutMs);
                if (intent !== latestOpen) return false;

                if (!accessible) {
                    logWarning(`Directory not accessible within ${timeoutMs}ms: ${directory}`);
                    return false;
                }

                return await this.openDirectory(directory);
            } catch (e) {
                logError('Failed to open directory', e);
                toast.error(get(t)('toast.directoryLoadFailed'));

                return false;
            }
        }
    };

    return store;
}

export const galleryStore = createGalleryStore();
