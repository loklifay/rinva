import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { getPixelColor, releasePixelSampling } from '#lib/services/tauri/imageService.js';
import {
    displayedToSource,
    screenToImagePixel,
    type ImageTransform,
    type ViewportGeometry
} from './viewportMapping';

export interface ColorData {
    r: number;
    g: number;
    b: number;
    a: number;
}

/** Everything the color under the cursor depends on, passed as one object from one `$effect`. */
export interface ColorTrackerState {
    imagePath: string | null;
    geometry: ViewportGeometry;
    transform: ImageTransform;
    inverted: boolean;
    /** Displayed frame or page; a multi-frame file has a separate color per frame. */
    frameIndex: number;
    /** The eyedropper is active, no color is locked and the image is not being dragged. */
    enabled: boolean;
}

const UPDATE_INTERVAL_MS = 50;

export function createColorTracker() {
    let mouseX = $state(0);
    let mouseY = $state(0);
    let currentColor = $state<ColorData | null>(null);

    let state: ColorTrackerState | null = null;
    let hasPointer = false;

    let rafId: number | null = null;
    /** Batch ID of the request that holds the single slot. A closed session's request does not. */
    let inFlightId: number | null = null;
    let pending = false;
    let lastUpdateTime = 0;
    /** Incremented on each eyedropper close; a previous session's response is not published. */
    let generation = 0;
    let request: { id: number; path: string; frameIndex: number } | null = null;

    function schedule() {
        if (!state?.enabled || !state.imagePath || !hasPointer) return;
        pending = true;
        if (rafId !== null || inFlightId !== null) return;
        rafId = requestAnimationFrame(flush);
    }

    /** Requests at most every `UPDATE_INTERVAL_MS`, but the last one is always sent. */
    function flush() {
        rafId = null;
        if (!pending || inFlightId !== null) return;

        if (performance.now() - lastUpdateTime < UPDATE_INTERVAL_MS) {
            rafId = requestAnimationFrame(flush);
            return;
        }

        pending = false;
        lastUpdateTime = performance.now();
        void updateColor();
    }

    async function updateColor() {
        const current = state;
        if (!current?.imagePath || !current.enabled) return;

        const point = screenToImagePixel(current.geometry, mouseX, mouseY);
        if (!point) {
            currentColor = null;
            return;
        }

        const source = displayedToSource(
            current.transform,
            current.geometry.imageWidth,
            current.geometry.imageHeight,
            point
        );
        const path = current.imagePath;
        const frameIndex = current.frameIndex;
        const session = generation;
        const id = nextBatchId();
        const isCurrent = () =>
            session === generation && state?.imagePath === path && state.frameIndex === frameIndex;

        inFlightId = id;
        request = { id, path, frameIndex };
        try {
            const [r, g, b, a] = await getPixelColor(path, source.x, source.y, frameIndex, id);
            if (!isCurrent()) return;
            // The color is read from the file, while inversion exists only on the displayed copy.
            currentColor = current.inverted
                ? { r: 255 - r, g: 255 - g, b: 255 - b, a }
                : { r, g, b, a };
        } catch (e) {
            if (isCurrent()) {
                currentColor = null;
                console.warn('Eyedropper: failed to read the pixel color', e);
            }
        } finally {
            if (request?.id === id) request = null;
            if (inFlightId === id) {
                inFlightId = null;
                if (pending) schedule();
            }
        }
    }

    /**
     * Cancels a request for another file or frame before decoding, so a cursor that left a large
     * file does not wait for a pointless decode.
     */
    function cancelStale(next: ColorTrackerState | null) {
        if (!request) return;
        if (
            next?.enabled &&
            next.imagePath === request.path &&
            next.frameIndex === request.frameIndex
        )
            return;
        cancelBatch(request.id);
        request = null;
    }

    /** New state from the component; the update schedules itself. */
    function sync(next: ColorTrackerState) {
        cancelStale(next);
        state = next;
        if (!next.enabled) return;
        schedule();
    }

    /** `track` is off while a button is held: the position updates but the backend is not asked. */
    function setPointer(x: number, y: number, track = true) {
        mouseX = x;
        mouseY = y;
        hasPointer = true;
        if (track) schedule();
    }

    function handleMouseMove(e: MouseEvent) {
        setPointer(e.clientX, e.clientY, e.buttons === 0);
    }

    /** Full reset; the tracker lives as long as the window and state does not survive a disable. */
    function cleanup() {
        cancelStale(null);
        generation++;
        releasePixelSampling().catch((e) => {
            console.warn('Eyedropper: failed to release the frames', e);
        });
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = null;
        pending = false;
        inFlightId = null;
        lastUpdateTime = 0;
        state = null;
        currentColor = null;
        hasPointer = false;
    }

    return {
        get mouseX() {
            return mouseX;
        },
        get mouseY() {
            return mouseY;
        },
        get currentColor() {
            return currentColor;
        },
        sync,
        setPointer,
        handleMouseMove,
        cleanup
    };
}
