import { SvelteSet } from 'svelte/reactivity';
import { logError } from '#lib/services/diagnostics.js';
import type { FitMode, ImageData, ImageEntry } from '#lib/types/index.js';
import {
    getFrameInfo,
    loadImage,
    loadImageFrame,
    loadImagesBatch,
    pagedFrameCount,
    transformImage,
    type FileRevision,
    type FrameKind
} from '#lib/services/tauri/index.js';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { createContentRevisions } from '#lib/services/content-revisions.js';
import { settingsStore } from './settings.svelte';
import { errorText, isCancelled } from '#lib/errors.js';
import { actualSizeZoom, fittedSize, type Size } from '#lib/components/viewer/fit.js';
import { viewAfterNavigation } from '#lib/components/viewer/navigationView.js';
import { folderOf, samePath, splitExtension } from '#lib/paths.js';
import { ownWritesApplied } from '#lib/services/own-writes.js';

// Nothing reads the cache reactively.
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const imageCache = new Map<string, ImageData>();
const MAX_CACHE_SIZE = 20;

let preloadTimeout: ReturnType<typeof setTimeout> | null = null;
const pendingPreloadPaths: string[] = [];

let loadToken = 0;
/** Settles when the load that took the last `loadToken` ends. */
let lastLoad: Promise<void> = Promise.resolve();
/** Separate from `loadToken`: a rapid series of rotations gets replies out of order. */
let transformToken = 0;

/**
 * Cancels the rebuild of the shown frame so an abandoned heavy-TIFF rebuild does not
 * block the memory-budget queue.
 */
let viewRequestId: number | null = null;

function cancelViewRequest() {
    if (viewRequestId !== null) cancelBatch(viewRequestId);
    viewRequestId = null;
}

function beginViewRequest(): number {
    cancelViewRequest();
    viewRequestId = nextBatchId();
    return viewRequestId;
}

function endViewRequest(id: number) {
    if (viewRequestId === id) viewRequestId = null;
}

/**
 * Path of the last requested file. `state.path` changes only after loading, so the
 * color picker and transforms see the path of the shown data.
 */
let requestedPath: string | null = null;

/** The file whose cached frame `setDecodeError` already rebuilt. A repeated failure is shown. */
let rebuiltPath: string | null = null;

/** A reply requested before the file changed is not cached. */
const pathRevisions = createContentRevisions();

function revisionOf(path: string): number {
    return pathRevisions.of(path);
}

function forgetRevisionsWhenIdle() {
    if (inFlightLoads.size === 0 && !preloadInFlight) pathRevisions.forget();
}

interface InFlightLoad {
    path: string;
    promise: Promise<ImageData>;
    revision: number;
    requestId: number;
}

// eslint-disable-next-line svelte/prefer-svelte-reactivity
const inFlightLoads = new Map<string, InFlightLoad>();

/** The load the latest `load()` call awaits. */
let activeLoad: InFlightLoad | null = null;

/**
 * A forced load skips the cache but joins one in flight at the same revision, since both
 * the watcher and the writer request a reread after an edit. A rebuild joins none.
 */
function fetchImage(path: string, force: boolean, rebuild: boolean): InFlightLoad {
    const revision = revisionOf(path);
    const existing = inFlightLoads.get(path);
    if (existing && !rebuild && (!force || existing.revision === revision)) return existing;

    const requestId = nextBatchId();
    const promise = loadImage(path, requestId, rebuild);
    const entry = { path, promise, revision, requestId };
    inFlightLoads.set(path, entry);

    const cleanup = () => {
        if (inFlightLoads.get(path) === entry) inFlightLoads.delete(path);
    };

    promise.then(cleanup, cleanup);
    return entry;
}

/** Removed from the shared set so a return to the file does not join a cancelled load. */
function abandon(entry: InFlightLoad | null) {
    if (!entry) return;
    if (inFlightLoads.get(entry.path) === entry) inFlightLoads.delete(entry.path);
    cancelBatch(entry.requestId);
}

function follow(entry: InFlightLoad | null) {
    if (activeLoad !== entry) abandon(activeLoad);
    activeLoad = entry;
}

function remember(path: string, data: ImageData) {
    imageCache.delete(path);
    if (imageCache.size >= MAX_CACHE_SIZE) {
        const firstKey = imageCache.keys().next().value;
        if (firstKey) imageCache.delete(firstKey);
    }
    imageCache.set(path, data);
}

interface NavigationStats {
    lastNavTime: number;
    avgInterval: number;
    lastDirection: 'forward' | 'backward' | 'none';
    consecutiveSameDirection: number;
    lastIndex: number;
}

const navStats: NavigationStats = {
    lastNavTime: 0,
    avgInterval: 1000,
    lastDirection: 'none',
    consecutiveSameDirection: 0,
    lastIndex: -1
};

function updateNavStats(currentIndex: number): void {
    const now = Date.now();

    if (navStats.lastNavTime > 0) {
        const interval = now - navStats.lastNavTime;
        navStats.avgInterval = navStats.avgInterval * 0.7 + interval * 0.3;
    }

    if (navStats.lastIndex >= 0) {
        const newDirection =
            currentIndex > navStats.lastIndex
                ? 'forward'
                : currentIndex < navStats.lastIndex
                  ? 'backward'
                  : 'none';

        if (newDirection === navStats.lastDirection && newDirection !== 'none') {
            navStats.consecutiveSameDirection++;
        } else {
            navStats.consecutiveSameDirection = 1;
        }

        navStats.lastDirection = newDirection;
    }

    navStats.lastNavTime = now;
    navStats.lastIndex = currentIndex;
}

function calculatePrefetchWindow(): number {
    const minWindow = 2;
    const maxWindow = 8;

    if (navStats.avgInterval < 200) {
        return maxWindow;
    } else if (navStats.avgInterval > 2000) {
        return minWindow;
    }

    const ratio = (2000 - navStats.avgInterval) / 1800;
    return Math.round(minWindow + ratio * (maxWindow - minWindow));
}

let preloadInFlight = false;
/** A stale batch is cancelled in the backend; it would hold decode slots ahead of the current frame. */
let preloadRequestId: number | null = null;

/**
 * Each navigation sets a new prefetch window and cancels the previous one.
 */
async function preloadBatch(paths: string[]): Promise<void> {
    const pathsToLoad = paths.filter((path) => !imageCache.has(path) && !inFlightLoads.has(path));

    pendingPreloadPaths.length = 0;
    pendingPreloadPaths.push(...pathsToLoad);
    if (preloadRequestId !== null) cancelBatch(preloadRequestId);

    if (preloadTimeout) {
        clearTimeout(preloadTimeout);
        preloadTimeout = null;
    }

    if (pathsToLoad.length === 0 || preloadInFlight) return;

    preloadTimeout = setTimeout(async () => {
        preloadTimeout = null;
        if (preloadInFlight) return;
        preloadInFlight = true;

        try {
            while (pendingPreloadPaths.length > 0) {
                // Small chunks let the current frame's load slip in between calls.
                const pathsBatch = pendingPreloadPaths
                    .splice(0, 3)
                    .filter((path) => !imageCache.has(path) && !inFlightLoads.has(path));
                if (pathsBatch.length === 0) continue;

                const revisions = new Map(pathsBatch.map((path) => [path, revisionOf(path)]));
                preloadRequestId = nextBatchId();
                const results = await loadImagesBatch(preloadRequestId, pathsBatch);
                preloadRequestId = null;

                for (const [path, data] of results) {
                    if (data && revisions.get(path) === revisionOf(path)) remember(path, data);
                }
            }
        } catch (e) {
            logError('Batch preload failed', e);
        } finally {
            preloadRequestId = null;
            preloadInFlight = false;
            forgetRevisionsWhenIdle();
        }
    }, 50);
}

/** Extensions that can hold several frames; other files skip the frame IPC. */
const MULTI_FRAME_EXTENSIONS = ['gif', 'png', 'webp', 'tiff', 'tif', 'heic', 'heif', 'avif', 'jxl'];

/** CSS pixels of the frame that panning keeps in the window on each axis. */
const PAN_KEEP_VISIBLE = 64;

interface ImageState {
    path: string | null;
    data: string | null;
    width: number;
    height: number;
    format: string;
    vector: boolean;
    /** Animation frames or document pages in the file; 1 means nothing to browse. */
    frameCount: number;
    frameIndex: number;
    /** The frame is held still. Otherwise the WebView plays an animation from the file. */
    still: boolean;
    frameKind: FrameKind;
    loading: boolean;
    error: string | null;
    rotation: number;
    flipHorizontal: boolean;
    flipVertical: boolean;
    inverted: boolean;
    /** Whether the embedded ICC profile is applied; every new file opens with it. */
    colorManaged: boolean;
    zoom: number;
    panX: number;
    panY: number;
    fitMode: FitMode;
}

type ViewTransform = Readonly<
    Pick<ImageState, 'rotation' | 'flipHorizontal' | 'flipVertical' | 'inverted'>
>;

const UPRIGHT: ViewTransform = {
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false,
    inverted: false
};

function createImageStore() {
    const state = $state<ImageState>({
        path: null,
        data: null,
        width: 0,
        height: 0,
        format: '',
        vector: false,
        frameCount: 1,
        frameIndex: 0,
        still: false,
        frameKind: 'single',
        loading: false,
        error: null,
        rotation: 0,
        flipHorizontal: false,
        flipVertical: false,
        inverted: false,
        colorManaged: true,
        zoom: 1,
        panX: 0,
        panY: 0,
        fitMode: 'contain'
    });

    /**
     * The frame without transforms. `null` when the frame arrived already transformed: it is
     * requested again only if the transforms are reset.
     */
    let originalData: string | null = null;
    /** Whether `originalData` is a held frame. Otherwise it is the file the WebView plays. */
    let originalStill = false;
    /** Size before transforms; a 90/270 degree rotation swaps the sides. */
    let originalWidth = 0;
    let originalHeight = 0;

    /**
     * The frame and profile requested last. `state` changes only with the pixels, while two
     * key presses before a reply must request different pages.
     */
    let target = $state.raw({ frameIndex: 0, colorManaged: true, still: false });
    /** `transformToken` of the frame request for `target` until its reply arrives. */
    let targetToken: number | null = null;

    /**
     * The file whose current contents are on screen. `null` from the start of any load, a reread
     * included, until its frame is published. Transforms and page steps wait for it.
     */
    let shownFile = $state<string | null>(null);

    /** Version of [`shownFile`] its frame was read from, `null` if unknown. */
    let shownRevision: FileRevision | null = null;

    let shownDownscaled = false;

    let shownTransform = UPRIGHT;

    /** Files being written over with their shown view. */
    const beingWritten = new SvelteSet<string>();

    /** Written files whose reread nobody has requested yet. */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const rereadDue = new Set<string>();

    /** Window and frame size at zoom 1, measured by the component; the store needs them for the pan limit. */
    let viewport = {
        containerWidth: 0,
        containerHeight: 0,
        displayedWidth: 0,
        displayedHeight: 0
    };

    /**
     * The frame may move anywhere while a `PAN_KEEP_VISIBLE` strip stays in the window.
     * One rule for every size makes the limit grow smoothly with zoom. Unmeasured sizes
     * impose no limit.
     */
    function panLimits(): { x: number; y: number } {
        const { containerWidth, containerHeight, displayedWidth, displayedHeight } = viewport;
        if (containerWidth <= 0 || containerHeight <= 0 || displayedWidth <= 0) {
            return { x: Infinity, y: Infinity };
        }

        const axisLimit = (container: number, image: number) =>
            (container + image) / 2 - Math.min(PAN_KEEP_VISIBLE, container, image);

        return {
            x: axisLimit(containerWidth, displayedWidth * state.zoom),
            y: axisLimit(containerHeight, displayedHeight * state.zoom)
        };
    }

    function clampAxis(value: number, limit: number): number {
        const clamped = Math.min(limit, Math.max(-limit, value));
        return clamped === 0 ? 0 : clamped;
    }

    function clampPan() {
        const limit = panLimits();
        state.panX = clampAxis(state.panX, limit.x);
        state.panY = clampAxis(state.panY, limit.y);
    }

    /** A vector has no pixels to run out of, so it zooms further than the setting allows. */
    function maxZoom(): number {
        const userMax = settingsStore.state.appearance.maxZoomPercent / 100;
        return state.vector ? Math.max(userMax, 64) : userMax;
    }

    function clampZoom(zoom: number): number {
        return Math.max(0.1, Math.min(maxZoom(), zoom));
    }

    /**
     * The view policy applies only when browsing within a folder. A reload keeps the view
     * while the shown size is the same, and fits it otherwise.
     */
    function applyNavigationView(
        previousPath: string | null,
        path: string,
        previous: Parameters<typeof viewAfterNavigation>[1] & { image: Size }
    ) {
        const image = { width: state.width, height: state.height };
        const displayed = fittedSize(state.fitMode, image, {
            width: viewport.containerWidth,
            height: viewport.containerHeight
        });
        viewport = {
            ...viewport,
            displayedWidth: displayed.width,
            displayedHeight: displayed.height
        };

        const replacedInPlace =
            previousPath === path &&
            previous.image.width === image.width &&
            previous.image.height === image.height;
        const navigating =
            previousPath !== null &&
            previousPath !== path &&
            folderOf(previousPath) === folderOf(path);
        const policy = navigating ? settingsStore.state.behavior.zoomOnNavigate : 'fit';
        const view = replacedInPlace
            ? previous.view
            : viewAfterNavigation(policy, previous, { image, displayed });

        state.zoom = clampZoom(view.zoom);
        state.panX = view.panX;
        state.panY = view.panY;
        clampPan();
    }

    function isCurrent(path: string, load: number, token: number): boolean {
        return token === transformToken && load === loadToken && state.path === path;
    }

    function hasViewTransform(): boolean {
        return state.rotation !== 0 || state.flipHorizontal || state.flipVertical || state.inverted;
    }

    function requestedTransform(): ViewTransform {
        const { rotation, flipHorizontal, flipVertical, inverted } = state;
        return { rotation, flipHorizontal, flipVertical, inverted };
    }

    function isRequested(transform: ViewTransform): boolean {
        return (
            transform.rotation === state.rotation &&
            transform.flipHorizontal === state.flipHorizontal &&
            transform.flipVertical === state.flipVertical &&
            transform.inverted === state.inverted
        );
    }

    async function applyTransform() {
        const path = state.path;
        if (!path) return;

        const load = loadToken;
        const token = ++transformToken;
        const requestId = beginViewRequest();
        const transform = requestedTransform();

        try {
            const result = await transformImage(
                path,
                transform.rotation,
                transform.flipHorizontal,
                transform.flipVertical,
                transform.inverted,
                state.frameIndex,
                state.colorManaged,
                requestId
            );

            if (!isCurrent(path, load, token)) return;

            state.error = null;
            state.still = true;
            shownTransform = transform;
            state.data = result.data;
            state.width = result.width;
            state.height = result.height;
        } catch (e) {
            if (isCurrent(path, load, token)) state.error = errorText(e);
        } finally {
            endViewRequest(requestId);
        }
    }

    /** The frame request for `target` is still in flight and not superseded. */
    function targetPending(): boolean {
        return targetToken === transformToken;
    }

    /**
     * With transforms the frame is requested already transformed, and again if they change
     * before the reply. A failure resets the target to the shown frame.
     */
    async function showTarget(): Promise<void> {
        const path = state.path;
        if (!path) return;
        const { frameIndex, colorManaged, still } = target;
        const transformed = hasViewTransform();
        const transform = requestedTransform();
        const load = loadToken;
        const token = ++transformToken;
        targetToken = token;
        const requestId = beginViewRequest();

        try {
            const result = transformed
                ? await transformImage(
                      path,
                      transform.rotation,
                      transform.flipHorizontal,
                      transform.flipVertical,
                      transform.inverted,
                      frameIndex,
                      colorManaged,
                      requestId
                  )
                : await loadImageFrame(path, frameIndex, colorManaged, requestId, still);
            endViewRequest(requestId);
            if (!isCurrent(path, load, token)) return;
            if (!isRequested(transform)) return await showTarget();

            targetToken = null;
            state.error = null;
            originalData = transformed ? null : result.data;
            originalStill = still;
            originalWidth = result.width;
            originalHeight = result.height;
            state.frameIndex = frameIndex;
            state.colorManaged = colorManaged;
            state.still = still || transformed;
            shownTransform = transform;
            state.data = result.data;
            state.width = result.width;
            state.height = result.height;
        } catch (e) {
            endViewRequest(requestId);
            if (!isCurrent(path, load, token)) return;
            targetToken = null;
            target = {
                frameIndex: state.frameIndex,
                colorManaged: state.colorManaged,
                still: state.still
            };
            state.error = errorText(e);
        }
    }

    /**
     * An in-flight frame request applies the transforms itself. Transforms that cancel out bring
     * back the untransformed frame, which may be an animation the WebView plays.
     */
    async function retransform(): Promise<void> {
        if (targetPending()) return;
        if (hasViewTransform()) return applyTransform();
        // A frame that arrived transformed is requested again without the transforms.
        if (originalData === null) return showTarget();
        // Invalidates a rotation whose reply is still in flight.
        transformToken++;
        cancelViewRequest();
        target = { ...target, still: originalStill };
        state.error = null;
        state.still = originalStill;
        shownTransform = UPRIGHT;
        state.data = originalData;
        state.width = originalWidth;
        state.height = originalHeight;
    }

    /** Queried after display so the first frame is not delayed by the browse strip. */
    async function refreshFrameInfo(path: string, token: number) {
        const extension = splitExtension(path).extension.toLowerCase();
        if (!MULTI_FRAME_EXTENSIONS.includes(extension)) return;

        try {
            const info = await getFrameInfo(path);
            if (token !== loadToken || state.path !== path) return;
            state.frameCount = pagedFrameCount(info);
            state.frameKind = info.kind;
        } catch {
            // A file without frames leaves the browse strip empty.
        }
    }

    return {
        get state() {
            return state;
        },

        invalidateCache(path: string) {
            pathRevisions.bump(path);
            imageCache.delete(path);
            inFlightLoads.delete(path);
            forgetRevisionsWhenIdle();
        },

        /**
         * The shown file is reread at once; the page effect reloads the frame only when the path changes.
         */
        contentChanged(path: string) {
            rereadDue.delete(path);
            this.invalidateCache(path);
            if (path === requestedPath) void this.load(path, { force: true });
        },

        /**
         * Runs a write built from the shown view of `path`. Until the overwritten file is reread,
         * `path` is not {@link shows}, so the same view cannot be applied twice.
         */
        async writeFrom<T extends string | null>(
            path: string,
            write: () => Promise<T>
        ): Promise<T> {
            beingWritten.add(path);
            try {
                const written = await write();
                if (written !== null && samePath(written, path)) {
                    this.invalidateCache(path);
                    rereadDue.add(path);
                }
                // The gallery usually requests the reread while it applies the report.
                await ownWritesApplied();
                if (rereadDue.has(path)) this.contentChanged(path);
                return written;
            } finally {
                beingWritten.delete(path);
            }
        },

        get shownRevision(): FileRevision | null {
            return shownRevision;
        },

        get shownDownscaled(): boolean {
            return shownDownscaled;
        },

        /** Transform of the frame on screen. {@link state} holds the last requested one. */
        get shownTransform(): ViewTransform {
            return shownTransform;
        },

        isBeingWritten(path: string): boolean {
            return beingWritten.has(path);
        },

        /**
         * A decode failure from `<img>`, such as a truncated file. A missing or damaged file of
         * the render cache is rebuilt once before the failure is shown.
         */
        setDecodeError(src: string | null, message: string) {
            // A late failure of a frame that is being replaced must not cancel its successor.
            if (!src || src !== state.data || shownFile === null) return;
            const path = state.path;
            if (path && path !== rebuiltPath && imageCache.get(path)?.data === src) {
                rebuiltPath = path;
                imageCache.delete(path);
                void this.load(path, { rebuild: true });
                return;
            }
            state.error = message;
        },

        /** The file the current (possibly still running) load belongs to. */
        get requestedPath(): string | null {
            return requestedPath;
        },

        /**
         * Whether the view state and pixels belong to `path` as it is on disk. Every action that
         * pairs them with the selected file checks this.
         */
        shows(path: string): boolean {
            return shownFile === path && !beingWritten.has(path);
        },

        failedToLoad(path: string): boolean {
            return (
                path === requestedPath &&
                shownFile === null &&
                state.error !== null &&
                !beingWritten.has(path)
            );
        },

        /** Repeating the shown file waits for its running load, or retries after a failure. */
        async load(path: string, opts?: { force?: boolean; rebuild?: boolean }) {
            const rebuild = opts?.rebuild ?? false;
            const force = rebuild || (opts?.force ?? false);
            if (!force && path === requestedPath && !state.error) return await lastLoad;

            const { promise, resolve: settle } = Promise.withResolvers<void>();
            lastLoad = promise;
            const token = ++loadToken;
            cancelViewRequest();
            const revision = revisionOf(path);

            if (path !== requestedPath) rebuiltPath = null;
            requestedPath = path;
            shownFile = null;
            state.loading = true;
            state.error = null;

            let entry: InFlightLoad | null = null;
            try {
                let result = force ? undefined : imageCache.get(path);

                if (result) {
                    follow(null);
                } else {
                    entry = fetchImage(path, force, rebuild);
                    follow(entry);
                    result = await entry.promise;

                    if (token !== loadToken) return;
                    if (force && !result.data.startsWith('data:')) {
                        const sep = result.data.includes('?') ? '&' : '?';
                        result = { ...result, data: `${result.data}${sep}t=${Date.now()}` };
                    }
                }
                if (revisionOf(path) === revision) remember(path, result);

                const previousPath = state.path;
                // The shown size, after transforms: saving bakes them into the file and resets them.
                const previous = {
                    image: { width: state.width, height: state.height },
                    view: { zoom: state.zoom, panX: state.panX, panY: state.panY },
                    displayed: { width: viewport.displayedWidth, height: viewport.displayedHeight }
                };

                shownFile = path;
                shownRevision = result.revision ?? null;
                shownDownscaled = result.downscaled ?? false;
                shownTransform = UPRIGHT;
                state.path = path;
                state.data = result.data;
                state.width = result.width;
                state.height = result.height;
                state.format = result.format;
                state.vector = result.vector ?? false;

                originalData = result.data;
                originalStill = false;
                originalWidth = result.width;
                originalHeight = result.height;

                state.rotation = 0;
                state.flipHorizontal = false;
                state.flipVertical = false;
                state.inverted = false;
                state.colorManaged = true;
                applyNavigationView(previousPath, path, previous);

                target = { frameIndex: 0, colorManaged: true, still: false };
                targetToken = null;
                state.frameCount = 1;
                state.frameIndex = 0;
                state.still = false;
                state.frameKind = 'single';
                void refreshFrameInfo(path, token);
            } catch (e) {
                if (token === loadToken && !isCancelled(e)) state.error = errorText(e);
            } finally {
                if (activeLoad === entry) activeLoad = null;
                if (token === loadToken) state.loading = false;
                forgetRevisionsWhenIdle();
                settle();
            }
        },

        /** Warms 2 to 8 neighboring frames, shifting the reserve toward the direction of fast browsing. */
        preloadAdaptive(images: ImageEntry[], currentIndex: number) {
            updateNavStats(currentIndex);

            const window = calculatePrefetchWindow();
            const preloadPaths: string[] = [];

            let forwardCount = Math.ceil(window / 2);
            let backwardCount = Math.floor(window / 2);

            if (navStats.consecutiveSameDirection >= 2) {
                if (navStats.lastDirection === 'forward') {
                    forwardCount = Math.ceil(window * 0.7);
                    backwardCount = window - forwardCount;
                } else if (navStats.lastDirection === 'backward') {
                    backwardCount = Math.ceil(window * 0.7);
                    forwardCount = window - backwardCount;
                }
            }

            for (let i = 1; i <= forwardCount; i++) {
                if (currentIndex + i < images.length) {
                    preloadPaths.push(images[currentIndex + i].path);
                }
            }

            for (let i = 1; i <= backwardCount; i++) {
                if (currentIndex - i >= 0) {
                    preloadPaths.push(images[currentIndex - i].path);
                }
            }

            if (preloadPaths.length > 0) {
                preloadBatch(preloadPaths);
            }
        },

        get maxZoom(): number {
            return maxZoom();
        },

        setZoom(zoom: number) {
            state.zoom = clampZoom(zoom);
            clampPan();
        },

        /**
         * The frame point under (`x`, `y`) stays in place. The coordinates are relative to the
         * window center, the origin of `translate(pan) scale(zoom)`.
         */
        zoomAround(zoom: number, x: number, y: number) {
            const next = clampZoom(zoom);
            const scale = next / state.zoom;
            state.panX = x - (x - state.panX) * scale;
            state.panY = y - (y - state.panY) * scale;
            state.zoom = next;
            clampPan();
        },

        zoomIn() {
            this.setZoom(state.zoom * 1.2);
        },

        zoomOut() {
            this.setZoom(state.zoom / 1.2);
        },

        zoomToActualSize() {
            this.setZoom(
                actualSizeZoom(
                    { width: state.width, height: state.height },
                    { width: viewport.displayedWidth, height: viewport.displayedHeight }
                )
            );
        },

        resetZoom() {
            state.zoom = 1;
            state.panX = 0;
            state.panY = 0;
        },

        setPan(x: number, y: number) {
            state.panX = x;
            state.panY = y;
            clampPan();
        },

        setViewport(bounds: {
            containerWidth: number;
            containerHeight: number;
            displayedWidth: number;
            displayedHeight: number;
        }) {
            viewport = bounds;
            clampPan();
        },

        setFitMode(mode: FitMode) {
            state.fitMode = mode;
            state.zoom = 1;
            state.panX = 0;
            state.panY = 0;
        },

        async rotate(degrees: number) {
            if (shownFile === null) return;

            state.rotation = (state.rotation + degrees + 360) % 360;
            await retransform();
        },

        async flipH() {
            if (shownFile === null) return;

            state.flipHorizontal = !state.flipHorizontal;
            await retransform();
        },

        async flipV() {
            if (shownFile === null) return;

            state.flipVertical = !state.flipVertical;
            await retransform();
        },

        async invert() {
            if (shownFile === null) return;

            state.inverted = !state.inverted;
            await retransform();
        },

        /**
         * The frame arrives re-encoded and held still, the first one too: the WebView cannot
         * pause an animation on a frame.
         */
        async setFrame(index: number) {
            if (shownFile === null || state.frameCount <= 1) return;

            const frameIndex = Math.max(0, Math.min(state.frameCount - 1, index));
            const playing = state.frameKind === 'animation' && !target.still;
            if (frameIndex === target.frameIndex && !playing) return;

            target = { ...target, frameIndex, still: true };
            await showTarget();
        },

        /** A transform comes from the backend as one frame and holds the animation still. */
        get transformed(): boolean {
            return hasViewTransform();
        },

        /** Hands the file back to the WebView, which plays the animation from the start. */
        async play() {
            if (shownFile === null || state.frameKind !== 'animation' || !target.still) return;
            if (hasViewTransform()) return;

            target = { ...target, frameIndex: 0, still: false };
            await showTarget();
        },

        /** Without the profile the frame is a separate copy, which also changes what reset returns to. */
        async setColorManaged(value: boolean) {
            if (shownFile === null || target.colorManaged === value) return;

            target = { ...target, colorManaged: value };
            await showTarget();
        },

        /** The frame requested last, which the next step counts from. `state` has the shown one. */
        get requestedFrame(): { readonly frameIndex: number; readonly still: boolean } {
            return target;
        },

        nextFrame() {
            return this.setFrame(target.frameIndex + 1);
        },

        prevFrame() {
            return this.setFrame(target.frameIndex - 1);
        },

        async resetTransforms() {
            if (shownFile === null) return;

            state.rotation = 0;
            state.flipHorizontal = false;
            state.flipVertical = false;
            state.inverted = false;
            await retransform();
        },

        clear() {
            loadToken++;
            transformToken++;
            cancelViewRequest();
            follow(null);
            if (preloadRequestId !== null) cancelBatch(preloadRequestId);
            requestedPath = null;
            shownFile = null;
            state.path = null;
            state.data = null;
            state.width = 0;
            state.height = 0;
            state.format = '';
            state.vector = false;
            state.frameCount = 1;
            state.frameIndex = 0;
            state.still = false;
            state.frameKind = 'single';
            state.loading = false;
            state.error = null;
            state.colorManaged = true;
            target = { frameIndex: 0, colorManaged: true, still: false };
            targetToken = null;

            originalData = null;
            originalStill = false;
            originalWidth = 0;
            originalHeight = 0;

            if (preloadTimeout) {
                clearTimeout(preloadTimeout);
                preloadTimeout = null;
            }
            pendingPreloadPaths.length = 0;
        }
    };
}

export const imageStore = createImageStore();
