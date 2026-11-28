import type { DisplayedRect } from './viewportMapping';

/**
 * A swipe differs from a pan by where it starts: a drag over the frame is a swipe only when the
 * pan had nowhere to move, while a drag outside the frame always is. A narrow strip along the
 * edge counts as missing the frame, not as empty space.
 */

/** Below this distance a gesture is indistinguishable from hand jitter on a click. */
const MIN_DISTANCE_PX = 60;

/** The same threshold as a fraction of window width; on a large monitor 60 px is a touch. */
const MIN_DISTANCE_RATIO = 0.08;

/**
 * Maximum vertical-to-horizontal ratio, so a diagonal move does not also navigate.
 */
const MAX_VERTICAL_RATIO = 0.5;

/** Anything longer is a drag, not a flick. */
const MAX_DURATION_MS = 600;

/**
 * Minimum empty strip width to count as empty space, as a fraction of window width for side
 * strips and of height for top and bottom ones.
 */
const MIN_EMPTY_STRIP_RATIO = 0.1;

export interface SwipeGesture {
    /** Drag start and end in window coordinates. */
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    durationMs: number;
    /** On-screen frame; `null` if nothing is shown. */
    frame: DisplayedRect | null;
    viewportWidth: number;
    viewportHeight: number;
    /**
     * Whether the pan moved during this gesture. If so the user dragged the frame and it is not a
     * swipe, however the gesture ends.
     */
    panMoved: boolean;
}

/**
 * Navigation direction for the gesture; `null` if it is not a swipe.
 *
 * Direction follows a strip under the finger: dragging right brings the previous frame. `invert`
 * reads it like turning a page: moving left opens the previous frame.
 */
export function resolveSwipe(gesture: SwipeGesture, invert = false): 'prev' | 'next' | null {
    const dx = gesture.endX - gesture.startX;
    const dy = gesture.endY - gesture.startY;

    if (gesture.durationMs > MAX_DURATION_MS) return null;

    const minDistance = Math.max(MIN_DISTANCE_PX, gesture.viewportWidth * MIN_DISTANCE_RATIO);
    if (Math.abs(dx) < minDistance) return null;
    if (Math.abs(dy) > Math.abs(dx) * MAX_VERTICAL_RATIO) return null;

    if (!startedInEmptySpace(gesture) && gesture.panMoved) return null;

    const previous = invert ? dx < 0 : dx > 0;
    return previous ? 'prev' : 'next';
}

/** Whether the gesture started outside the frame in a wide enough strip; no frame means empty. */
function startedInEmptySpace(gesture: SwipeGesture): boolean {
    const frame = gesture.frame;
    if (!frame) return true;

    const minSide = gesture.viewportWidth * MIN_EMPTY_STRIP_RATIO;
    const minBand = gesture.viewportHeight * MIN_EMPTY_STRIP_RATIO;
    const right = frame.left + frame.width;
    const bottom = frame.top + frame.height;

    if (gesture.startX < frame.left) return frame.left >= minSide;
    if (gesture.startX > right) return gesture.viewportWidth - right >= minSide;
    if (gesture.startY < frame.top) return frame.top >= minBand;
    if (gesture.startY > bottom) return gesture.viewportHeight - bottom >= minBand;

    return false;
}
