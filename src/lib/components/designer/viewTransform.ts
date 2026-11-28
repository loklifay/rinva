import type { PixelRect, Point } from '#lib/types/designer.js';

/**
 * Canvas view: the document is shown with `rotate(rotation) scaleX(±1) scale(zoom) translate(pan)`
 * about the canvas window center; `scaleX(-1)` is the mirrored view. Document point `-pan` lies
 * under the window center, so centering on a point means `pan = -point`.
 */
export interface ViewState {
    zoom: number;
    panX: number;
    panY: number;
    /** Clockwise view rotation in degrees; the document is unchanged. */
    rotation: number;
    /** Horizontal screen mirror inside the rotation, so a rotation drag ignores it. */
    mirrored: boolean;
}

/** View plus the window center in the screen coordinates the caller needs. */
export interface ViewFrame extends ViewState {
    centerX: number;
    centerY: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 32;

export function clampZoom(zoom: number): number {
    return Math.max(MIN_ZOOM, Math.min(zoom, MAX_ZOOM));
}

/** Zoom slider position 0…100 on a logarithmic scale; a linear one puts 100% in the first 3%. */
export function zoomToSlider(zoom: number): number {
    return (Math.log(clampZoom(zoom) / MIN_ZOOM) / Math.log(MAX_ZOOM / MIN_ZOOM)) * 100;
}

export function sliderToZoom(position: number): number {
    return MIN_ZOOM * Math.pow(MAX_ZOOM / MIN_ZOOM, position / 100);
}

/** `setTransform` arguments `a, b, c, d, e, f`. */
export type Matrix2D = [number, number, number, number, number, number];

/** Exact zeros and ones at multiples of 90°; `cos(90°)` gives 6e-17 and blurs overlay lines. */
function turn(degrees: number): { cos: number; sin: number } {
    const quarter = degrees / 90;
    if (Number.isInteger(quarter)) {
        switch (((quarter % 4) + 4) % 4) {
            case 0:
                return { cos: 1, sin: 0 };
            case 1:
                return { cos: 0, sin: 1 };
            case 2:
                return { cos: -1, sin: 0 };
            default:
                return { cos: 0, sin: -1 };
        }
    }
    const radians = (degrees * Math.PI) / 180;
    return { cos: Math.cos(radians), sin: Math.sin(radians) };
}

function mirror(view: ViewState): number {
    return view.mirrored ? -1 : 1;
}

export function docToScreen(frame: ViewFrame, point: Point): Point {
    const { cos, sin } = turn(frame.rotation);
    const x = (point.x + frame.panX) * frame.zoom * mirror(frame);
    const y = (point.y + frame.panY) * frame.zoom;
    return { x: frame.centerX + x * cos - y * sin, y: frame.centerY + x * sin + y * cos };
}

export function screenToDoc(frame: ViewFrame, point: Point): Point {
    const { cos, sin } = turn(frame.rotation);
    const x = (point.x - frame.centerX) / frame.zoom;
    const y = (point.y - frame.centerY) / frame.zoom;
    return {
        x: (x * cos + y * sin) * mirror(frame) - frame.panX,
        y: -x * sin + y * cos - frame.panY
    };
}

/** Document-to-screen matrix times `scale`, the screen density for overlay canvases. */
export function docMatrix(frame: ViewFrame, scale = 1): Matrix2D {
    const { cos, sin } = turn(frame.rotation);
    const zoom = frame.zoom * scale;
    const flip = mirror(frame);
    const origin = docToScreen(frame, { x: 0, y: 0 });
    return [
        zoom * cos * flip,
        zoom * sin * flip,
        -zoom * sin,
        zoom * cos,
        origin.x * scale,
        origin.y * scale
    ];
}

/** Screen angle of a direction rotated by `degrees` in the document. */
export function screenAngle(view: ViewState, degrees: number): number {
    return degrees * mirror(view) + view.rotation;
}

/** `(dx, dy)` is the on-screen image shift in CSS pixels. */
export function panByScreen(
    view: ViewState,
    dx: number,
    dy: number
): { panX: number; panY: number } {
    const { cos, sin } = turn(view.rotation);
    const zoom = Math.max(0.01, view.zoom);
    return {
        panX: view.panX + ((dx * cos + dy * sin) * mirror(view)) / zoom,
        panY: view.panY + (-dx * sin + dy * cos) / zoom
    };
}

/** Pan that keeps `anchor` at the same screen position after changing zoom to `zoom`. */
export function panForZoomAt(
    view: ViewState,
    anchor: Point,
    zoom: number
): { panX: number; panY: number } {
    const ratio = view.zoom / zoom;
    return {
        panX: ratio * (anchor.x + view.panX) - anchor.x,
        panY: ratio * (anchor.y + view.panY) - anchor.y
    };
}

/**
 * Pan that keeps `anchor` at the same screen position after changing rotation to `rotation`.
 * Under mirroring a screen rotation runs the other way in the document.
 */
export function panForRotationAt(
    view: ViewState,
    anchor: Point,
    rotation: number
): { panX: number; panY: number } {
    const { cos, sin } = turn((view.rotation - rotation) * mirror(view));
    const x = anchor.x + view.panX;
    const y = anchor.y + view.panY;
    return { panX: x * cos - y * sin - anchor.x, panY: x * sin + y * cos - anchor.y };
}

/** Screen rectangle in document pixels; under rotation the bounding box, with invisible corners. */
export function visibleDocRect(
    frame: ViewFrame,
    left: number,
    top: number,
    width: number,
    height: number
): PixelRect {
    const corners = [
        screenToDoc(frame, { x: left, y: top }),
        screenToDoc(frame, { x: left + width, y: top }),
        screenToDoc(frame, { x: left, y: top + height }),
        screenToDoc(frame, { x: left + width, y: top + height })
    ];
    const xs = corners.map((corner) => corner.x);
    const ys = corners.map((corner) => corner.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Extent of a rectangle rotated by the view angle, which is what gets fitted into the window. */
export function rotatedExtent(
    width: number,
    height: number,
    rotation: number
): { width: number; height: number } {
    const { cos, sin } = turn(rotation);
    return {
        width: Math.abs(width * cos) + Math.abs(height * sin),
        height: Math.abs(width * sin) + Math.abs(height * cos)
    };
}

/** Same rotation as a single canonical angle in `(-180, 180]`. */
export function normalizeRotation(degrees: number): number {
    let angle = degrees % 360;
    if (angle > 180) angle -= 360;
    if (angle <= -180) angle += 360;
    return angle === 0 ? 0 : angle;
}

/**
 * View angle during a rotation drag: the start angle plus the angle the cursor swept around the
 * window center. `snap` rounds the result, not the increment, so a view starting at 7° keeps it.
 */
export function dragRotation(
    start: number,
    center: Point,
    from: Point,
    to: Point,
    snap: number | null
): number {
    const before = Math.atan2(from.y - center.y, from.x - center.x);
    const after = Math.atan2(to.y - center.y, to.x - center.x);
    const angle = start + ((after - before) * 180) / Math.PI;
    return normalizeRotation(snap ? Math.round(angle / snap) * snap : angle);
}

/** CSS transform of the canvas wrapper, in the function order described at [`ViewState`]. */
export function viewCss(view: ViewState): string {
    const flip = view.mirrored ? ' scaleX(-1)' : '';
    return `rotate(${view.rotation}deg)${flip} scale(${view.zoom}) translate(${view.panX}px, ${view.panY}px)`;
}
