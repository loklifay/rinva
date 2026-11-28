import type { BrushPoint, Point } from '#lib/types/designer.js';
import { docToScreen, screenToDoc, type ViewFrame, type ViewState } from './viewTransform';

/**
 * Pointer input on the canvas: screen to document conversion, stroke stabilization, grid snapping
 * and a cache of the canvas window position. `getBoundingClientRect` of a rotated element is its
 * bounding box, so conversion uses the view ([`ViewState`]) and the window rectangle.
 */

/** Below 1:1 a canvas pixel is smaller than a screen pixel and snapping would get in the way. */
const PIXEL_SNAP_MIN_ZOOM = 1;

/** Snap reach to the grid and guides in screen pixels, so it is independent of zoom. */
export const MAGNET_SCREEN_PX = 8;

/** Time step the stabilizer inertia is defined for: one frame at 60 Hz. */
const STABILIZER_FRAME_MS = 1000 / 60;

/** Only pens report pressure; a mouse reports 0.5 while pressed, which would halve the brush. */
function pressureOf(event: PointerEvent): number {
    return event.pointerType === 'pen' ? event.pressure : 1;
}

/** Pen elevation 0…1; without `altitudeAngle` it comes from `tiltX/tiltY` per Pointer Events. */
function tiltOf(event: PointerEvent): number {
    if (event.pointerType !== 'pen') return 1;
    if (typeof event.altitudeAngle === 'number') return event.altitudeAngle / (Math.PI / 2);
    const tanX = Math.tan(((event.tiltX ?? 0) * Math.PI) / 180);
    const tanY = Math.tan(((event.tiltY ?? 0) * Math.PI) / 180);
    return Math.atan2(1, Math.hypot(tanX, tanY)) / (Math.PI / 2);
}

function penOf(event: PointerEvent): Omit<BrushPoint, 'x' | 'y'> {
    return { pressure: pressureOf(event), tilt: tiltOf(event), time: event.timeStamp };
}

/**
 * Wheel action for the modifiers. Alt always zooms; Ctrl zooms or scrolls horizontally per
 * `ctrlWheelZoom`; Shift scrolls horizontally. A touchpad pinch arrives as a Ctrl wheel event.
 */
export function wheelGesture(
    event: Pick<WheelEvent, 'altKey' | 'ctrlKey' | 'shiftKey'>,
    ctrlWheelZoom: boolean
): 'zoom' | 'horizontal' | 'scroll' {
    if (event.altKey || (event.ctrlKey && ctrlWheelZoom)) return 'zoom';
    if (event.ctrlKey || event.shiftKey) return 'horizontal';
    return 'scroll';
}

/** Drag angle step with Shift. */
const ANGLE_STEP = Math.PI / 4;

/** Point at the same distance from `origin`, rotated to the nearest multiple of 45°. */
export function snapToAngle(origin: Point, point: Point): Point {
    const dx = point.x - origin.x;
    const dy = point.y - origin.y;
    const length = Math.hypot(dx, dy);
    const angle = Math.round(Math.atan2(dy, dx) / ANGLE_STEP) * ANGLE_STEP;
    return { x: origin.x + Math.cos(angle) * length, y: origin.y + Math.sin(angle) * length };
}

export interface PointerInputDeps {
    container(): HTMLElement | undefined;
    view(): ViewState;
    snapToPixels(): boolean;
    snapToGuides(): boolean;
    /** Grid step in document pixels; 0 means no grid. */
    gridStep(): number;
    guides(): { orientation: 'horizontal' | 'vertical'; position: number }[];
    /** Stabilizer inertia in percent; 0 follows the cursor exactly. */
    smoothing(): number;
}

export interface PointerInput {
    /** Drops cached element positions after the canvas moved or the scale changed. */
    invalidate(): void;
    containerRect(): DOMRect | null;
    /** View with the canvas window center in browser coordinates; `null` before the canvas. */
    frame(): ViewFrame | null;
    canvasPoint(event: MouseEvent): Point;
    /** Stroke point with stabilization, grid snapping and pen pressure. */
    brushPoint(event: PointerEvent, smoothed: boolean): BrushPoint;
    /** Unstabilized point for hovering and the status bar. */
    hoverPoint(event: MouseEvent): BrushPoint;
    /** Unstabilized end-of-stroke point if the stabilizer lags behind it, else `null`. */
    catchUp(event: PointerEvent): BrushPoint | null;
    /** Starts the next stroke at the cursor, not at the previous stroke's tail. */
    resetStroke(): void;
    docToScreen(x: number, y: number): { sx: number; sy: number };
    screenToDoc(x: number, y: number): Point;
}

export function createPointerInput(deps: PointerInputDeps): PointerInput {
    let containerRectCache: DOMRect | null = null;
    let stabilized: Point | null = null;
    let stabilizedAt: number | null = null;

    function containerRect(): DOMRect | null {
        const element = deps.container();
        if (!containerRectCache && element) containerRectCache = element.getBoundingClientRect();
        return containerRectCache;
    }

    function frame(): ViewFrame | null {
        const rect = containerRect();
        if (!rect) return null;
        return {
            ...deps.view(),
            centerX: rect.left + rect.width / 2,
            centerY: rect.top + rect.height / 2
        };
    }

    function screenPoint(x: number, y: number): Point {
        const view = frame();
        return view ? screenToDoc(view, { x, y }) : { x: 0, y: 0 };
    }

    function canvasPoint(event: MouseEvent): Point {
        return screenPoint(event.clientX, event.clientY);
    }

    function snapToPixelGrid(point: Point): Point {
        if (!deps.snapToPixels() || deps.view().zoom < PIXEL_SNAP_MIN_ZOOM) return point;
        // Pixel center, not corner: a corner would smear the stroke across two pixels.
        return { x: Math.floor(point.x) + 0.5, y: Math.floor(point.y) + 0.5 };
    }

    /** Nearest grid line or guide on one axis within reach; a guide wins a tie with the grid. */
    function magnet(value: number, lines: number[], step: number, reach: number): number {
        let best = value;
        let distance = reach;

        if (step > 0) {
            const line = Math.round(value / step) * step;
            if (Math.abs(line - value) <= distance) {
                best = line;
                distance = Math.abs(line - value);
            }
        }

        for (const line of lines) {
            if (Math.abs(line - value) <= distance) {
                best = line;
                distance = Math.abs(line - value);
            }
        }
        return best;
    }

    function snapToGuides(point: Point): Point {
        if (!deps.snapToGuides()) return point;
        const zoom = deps.view().zoom;
        const reach = MAGNET_SCREEN_PX / (zoom > 0 ? zoom : 1);
        const step = deps.gridStep();
        const lines = deps.guides();
        return {
            x: magnet(
                point.x,
                lines.filter((g) => g.orientation === 'vertical').map((g) => g.position),
                step,
                reach
            ),
            y: magnet(
                point.y,
                lines.filter((g) => g.orientation === 'horizontal').map((g) => g.position),
                step,
                reach
            )
        };
    }

    /** Exponential follow of the cursor, capped at 0.9; time-based, so event rate is irrelevant. */
    function stabilize(point: Point, time: number): Point {
        const percent = deps.smoothing();
        const previous = stabilized;
        const elapsed = stabilizedAt === null ? STABILIZER_FRAME_MS : time - stabilizedAt;
        stabilizedAt = time;
        if (percent <= 0 || !previous) {
            stabilized = point;
            return point;
        }
        const inertia = Math.min(0.9, percent / 100);
        const frames = Math.max(0, elapsed) / STABILIZER_FRAME_MS;
        const follow = 1 - Math.pow(inertia, frames);
        stabilized = {
            x: previous.x + (point.x - previous.x) * follow,
            y: previous.y + (point.y - previous.y) * follow
        };
        return stabilized;
    }

    return {
        invalidate() {
            containerRectCache = null;
        },
        containerRect,
        frame,
        canvasPoint,
        brushPoint(event, smoothed) {
            let point = canvasPoint(event);
            // Pixel snapping runs after the magnet, or it would undo line snapping.
            if (smoothed) {
                point = snapToPixelGrid(snapToGuides(stabilize(point, event.timeStamp)));
            }
            return { ...point, ...penOf(event) };
        },
        catchUp(event) {
            const point = snapToPixelGrid(snapToGuides(canvasPoint(event)));
            const lagged =
                stabilized !== null &&
                deps.smoothing() > 0 &&
                Math.hypot(stabilized.x - point.x, stabilized.y - point.y) > 0.01;
            stabilized = point;
            return lagged ? { ...point, ...penOf(event) } : null;
        },
        hoverPoint(event) {
            return { ...canvasPoint(event), pressure: 1 };
        },
        resetStroke() {
            stabilized = null;
            stabilizedAt = null;
        },
        docToScreen(x, y) {
            const view = frame();
            if (!view) return { sx: 0, sy: 0 };
            const point = docToScreen(view, { x, y });
            return { sx: point.x, sy: point.y };
        },
        screenToDoc: screenPoint
    };
}
