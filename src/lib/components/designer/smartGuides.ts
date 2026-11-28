import type { Guide, PixelRect, Point } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { isLayerShown, layerBounds } from './layerBounds';
import { MAGNET_SCREEN_PX } from './pointerInput';
import { fillChromeText } from './screenLayers';

/**
 * Smart guides: snapping of a moved item to edges and centers of neighboring layers, the canvas
 * and manual guides, and to equal gaps between neighbors. Pure functions over document
 * rectangles; [`snapScene`] picks the neighbors and [`drawSmartGuides`] draws the result.
 */

type Axis = 'x' | 'y';

/** What the moved item snaps to. */
export interface SnapScene {
    /** Bounds of other visible layers. */
    boxes: readonly PixelRect[];
    width: number;
    height: number;
    guides: readonly Pick<Guide, 'orientation' | 'position'>[];
}

/** Alignment line; for `axis: 'x'` the vertical `x = position` from `y = from` to `y = to`. */
export interface SnapLine {
    axis: Axis;
    position: number;
    from: number;
    to: number;
}

/** Gap along `axis` from `from` to `to`, marked across it at level `at`. */
export interface GapMark {
    axis: Axis;
    from: number;
    to: number;
    at: number;
}

export interface SmartGuides {
    lines: SnapLine[];
    gaps: GapMark[];
}

export interface SnapOptions {
    /** Raster content lands only on whole pixels. */
    whole?: boolean;
    /** Axes to snap on; both by default. */
    axes?: Readonly<Record<Axis, boolean>>;
    /** Whether to snap to equal gaps and label distances. */
    gaps?: boolean;
}

const SMART_GUIDE_COLOR = 'rgba(255, 0, 200, 0.95)';
const LABEL_TEXT_COLOR = 'rgba(255, 255, 255, 1)';
const LABEL_FONT_PX = 11;
const LABEL_PADDING_PX = 3;
const TICK_PX = 4;

/** Tolerance within which fractional content counts as lying on a line. */
const EXACT = 1e-3;

interface Span {
    start: number;
    end: number;
}

interface Target {
    position: number;
    /** Extent of the target across the axis; `null` for a manual guide, which draws no line. */
    across: Span | null;
}

interface Gap {
    size: number;
    mark: GapMark;
}

function along(rect: PixelRect, axis: Axis): Span {
    return axis === 'x'
        ? { start: rect.x, end: rect.x + rect.width }
        : { start: rect.y, end: rect.y + rect.height };
}

function across(rect: PixelRect, axis: Axis): Span {
    return along(rect, axis === 'x' ? 'y' : 'x');
}

function anchors(span: Span): number[] {
    return [span.start, (span.start + span.end) / 2, span.end];
}

function overlaps(a: Span, b: Span): boolean {
    return a.start < b.end && b.start < a.end;
}

function shifted(rect: PixelRect, offset: Point): PixelRect {
    return { ...rect, x: rect.x + offset.x, y: rect.y + offset.y };
}

function targetsOf(scene: SnapScene, axis: Axis): Target[] {
    const targets: Target[] = [];
    for (const box of scene.boxes) {
        const span = across(box, axis);
        for (const position of anchors(along(box, axis))) targets.push({ position, across: span });
    }
    const size = axis === 'x' ? scene.width : scene.height;
    const canvas = { start: 0, end: axis === 'x' ? scene.height : scene.width };
    for (const position of [0, size / 2, size]) targets.push({ position, across: canvas });
    const orientation = axis === 'x' ? 'vertical' : 'horizontal';
    for (const guide of scene.guides) {
        if (guide.orientation === orientation) {
            targets.push({ position: guide.position, across: null });
        }
    }
    return targets;
}

/** Nearest neighbors of `box` along the axis, before and after it, overlapping it across. */
function neighbours(
    box: PixelRect,
    boxes: readonly PixelRect[],
    axis: Axis,
    slack: number
): { before: PixelRect | null; after: PixelRect | null } {
    const own = along(box, axis);
    const side = across(box, axis);
    let before: PixelRect | null = null;
    let after: PixelRect | null = null;
    for (const other of boxes) {
        if (other === box || !overlaps(across(other, axis), side)) continue;
        const span = along(other, axis);
        if (span.end <= own.start + slack) {
            if (!before || span.end > along(before, axis).end) before = other;
        } else if (span.start >= own.end - slack) {
            if (!after || span.start < along(after, axis).start) after = other;
        }
    }
    return { before, after };
}

function gapMark(first: PixelRect, second: PixelRect, axis: Axis): GapMark {
    const a = across(first, axis);
    const b = across(second, axis);
    return {
        axis,
        from: along(first, axis).end,
        to: along(second, axis).start,
        at: (Math.max(a.start, b.start) + Math.min(a.end, b.end)) / 2
    };
}

/** Gaps between adjacent scene bounds, the samples for equal-gap snapping. */
function sceneGaps(boxes: readonly PixelRect[], axis: Axis): Gap[] {
    const gaps: Gap[] = [];
    for (const box of boxes) {
        const { after } = neighbours(box, boxes, axis, 0);
        if (!after) continue;
        const mark = gapMark(box, after, axis);
        if (mark.to - mark.from > 0) gaps.push({ size: mark.to - mark.from, mark });
    }
    return gaps;
}

/** Correction on one axis that puts `box` on the nearest target within `reach`; `0` if none. */
function axisCorrection(
    box: PixelRect,
    scene: SnapScene,
    axis: Axis,
    reach: number,
    withGaps: boolean
): number {
    const own = along(box, axis);
    let best = 0;
    let distance = reach;
    const consider = (delta: number) => {
        if (Math.abs(delta) <= distance) {
            best = delta;
            distance = Math.abs(delta);
        }
    };

    const points = own.start === own.end ? [own.start] : anchors(own);
    for (const target of targetsOf(scene, axis)) {
        for (const anchor of points) consider(target.position - anchor);
    }

    if (withGaps) {
        const { before, after } = neighbours(box, scene.boxes, axis, reach);
        const length = own.end - own.start;
        if (before && after) {
            consider((along(before, axis).end + along(after, axis).start - length) / 2 - own.start);
        }
        for (const gap of sceneGaps(scene.boxes, axis)) {
            if (before) consider(along(before, axis).end + gap.size - own.start);
            if (after) consider(along(after, axis).start - gap.size - own.end);
        }
    }
    return best;
}

/** Lines `box` lies on; lines at one position merge. */
function alignedLines(box: PixelRect, scene: SnapScene, axis: Axis, tolerance: number): SnapLine[] {
    const own = along(box, axis);
    const side = across(box, axis);
    const points = own.start === own.end ? [own.start] : anchors(own);
    const lines = new Map<number, SnapLine>();
    for (const target of targetsOf(scene, axis)) {
        if (!target.across) continue;
        if (!points.some((anchor) => Math.abs(target.position - anchor) <= tolerance)) continue;
        const from = Math.min(target.across.start, side.start);
        const to = Math.max(target.across.end, side.end);
        const known = lines.get(target.position);
        if (known) {
            known.from = Math.min(known.from, from);
            known.to = Math.max(known.to, to);
        } else {
            lines.set(target.position, { axis, position: target.position, from, to });
        }
    }
    return [...lines.values()];
}

/** Distances to the nearest neighbors and scene gaps equal to one of them. */
function gapMarks(box: PixelRect, scene: SnapScene, axis: Axis, tolerance: number): GapMark[] {
    const { before, after } = neighbours(box, scene.boxes, axis, tolerance);
    const marks: GapMark[] = [];
    if (before) marks.push(gapMark(before, box, axis));
    if (after) marks.push(gapMark(box, after, axis));
    const own = marks.filter((mark) => mark.to - mark.from > tolerance);
    const sizes = own.map((mark) => mark.to - mark.from);
    const equal = sceneGaps(scene.boxes, axis)
        .filter((gap) => sizes.some((size) => Math.abs(size - gap.size) <= tolerance))
        .map((gap) => gap.mark);
    return [...own, ...equal];
}

/** Snaps `start` moved by `offset`; returns the new offset and the overlay marks. */
export function snapMove(
    start: PixelRect,
    offset: Point,
    scene: SnapScene,
    reach: number,
    options: SnapOptions = {}
): SmartGuides & { offset: Point } {
    const axes = options.axes ?? { x: true, y: true };
    const withGaps = options.gaps ?? true;
    const proposed = shifted(start, offset);
    let x = offset.x + (axes.x ? axisCorrection(proposed, scene, 'x', reach, withGaps) : 0);
    let y = offset.y + (axes.y ? axisCorrection(proposed, scene, 'y', reach, withGaps) : 0);
    if (options.whole) {
        x = Math.round(x);
        y = Math.round(y);
    }
    const moved = shifted(start, { x, y });
    const tolerance = options.whole ? 0.5 : EXACT;
    const lines: SnapLine[] = [];
    const gaps: GapMark[] = [];
    for (const axis of ['x', 'y'] as const) {
        if (!axes[axis]) continue;
        lines.push(...alignedLines(moved, scene, axis, tolerance));
        if (withGaps) gaps.push(...gapMarks(moved, scene, axis, tolerance));
    }
    return { offset: { x, y }, lines, gaps };
}

/** Snaps a point, such as a frame handle, to scene lines on the chosen axes. */
export function snapPoint(
    point: Point,
    scene: SnapScene,
    reach: number,
    axes: Readonly<Record<Axis, boolean>>
): SmartGuides & { point: Point } {
    const snapped = snapMove(
        { x: point.x, y: point.y, width: 0, height: 0 },
        { x: 0, y: 0 },
        scene,
        reach,
        { axes, gaps: false }
    );
    return {
        point: { x: point.x + snapped.offset.x, y: point.y + snapped.offset.y },
        lines: snapped.lines,
        gaps: []
    };
}

/** Snap reach in document pixels; defined in screen pixels, like the grid's. */
export function snapReach(zoom: number): number {
    return MAGNET_SCREEN_PX / (zoom > 0 ? zoom : 1);
}

/** Ctrl disables smart guides for the gesture. */
export function smartGuidesEnabled(event: Pick<MouseEvent, 'ctrlKey'> | undefined): boolean {
    return settingsStore.state.designer.smartGuides && !event?.ctrlKey;
}

/** Visible layers except moved ones, the canvas and shown guides; built once on press. */
export function snapScene(exclude: ReadonlySet<string>, width: number, height: number): SnapScene {
    const { layers, layerGroups, guides, guidesVisible } = designerStore.state;
    const boxes: PixelRect[] = [];
    for (const layer of layers) {
        if (exclude.has(layer.id) || !isLayerShown(layer, layerGroups)) continue;
        const bounds = layerBounds(layer);
        if (bounds) boxes.push(bounds);
    }
    return { boxes, width, height, guides: guidesVisible ? guides : [] };
}

function strokeSegment(
    ctx: CanvasRenderingContext2D,
    axis: Axis,
    position: number,
    from: number,
    to: number
): void {
    if (axis === 'x') {
        ctx.moveTo(position, from);
        ctx.lineTo(position, to);
    } else {
        ctx.moveTo(from, position);
        ctx.lineTo(to, position);
    }
}

/** Draws lines and gaps on the overlay; the context is in document coordinates. */
export function drawSmartGuides(
    ctx: CanvasRenderingContext2D,
    guides: SmartGuides,
    zoom: number
): void {
    if (guides.lines.length === 0 && guides.gaps.length === 0) return;
    const pixel = 1 / Math.max(0.01, zoom);
    ctx.save();
    ctx.strokeStyle = SMART_GUIDE_COLOR;
    ctx.lineWidth = pixel;
    ctx.setLineDash([]);
    ctx.beginPath();
    for (const line of guides.lines)
        strokeSegment(ctx, line.axis, line.position, line.from, line.to);
    const tick = TICK_PX * pixel;
    for (const gap of guides.gaps) {
        const crossing = gap.axis === 'x' ? 'y' : 'x';
        strokeSegment(ctx, crossing, gap.at, gap.from, gap.to);
        strokeSegment(ctx, gap.axis, gap.from, gap.at - tick, gap.at + tick);
        strokeSegment(ctx, gap.axis, gap.to, gap.at - tick, gap.at + tick);
    }
    ctx.stroke();

    ctx.font = `${LABEL_FONT_PX * pixel}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const height = (LABEL_FONT_PX + LABEL_PADDING_PX * 2) * pixel;
    for (const gap of guides.gaps) {
        const label = String(Math.round(gap.to - gap.from));
        const width = ctx.measureText(label).width + LABEL_PADDING_PX * 2 * pixel;
        const middle = (gap.from + gap.to) / 2;
        const center = gap.axis === 'x' ? { x: middle, y: gap.at } : { x: gap.at, y: middle };
        ctx.fillStyle = SMART_GUIDE_COLOR;
        ctx.fillRect(center.x - width / 2, center.y - height / 2, width, height);
        ctx.fillStyle = LABEL_TEXT_COLOR;
        fillChromeText(ctx, label, center.x, center.y);
    }
    ctx.restore();
}
