import type {
    BrushPoint,
    Point,
    SelectionData,
    SelectionMode,
    ToolType
} from '#lib/types/designer.js';
import { icons } from '#lib/icons.js';
import { snapToAngle } from '../pointerInput';
import { BaseTool, type ToolContext } from './BaseTool';

/** Minimum spacing between freehand points, in screen pixels. */
const FREEHAND_STEP = 2;

/** Distance from the first point, in screen pixels, within which a click closes the path. */
const CLOSE_DIST = 8;

/** Polygon lasso cursor icon with a white outline under black. */
const POLYGON_CURSOR = (() => {
    const body = icons.toolPolygonLasso.body;
    const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" ' +
        'fill="none" stroke-linecap="round" stroke-linejoin="round">' +
        `<g stroke="#fff" stroke-width="3.5">${body}</g>` +
        `<g stroke="#000" stroke-width="1.5">${body}</g></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 2 2, crosshair`;
})();

function sqSegDist(p: Point, p1: Point, p2: Point): number {
    let x = p1.x,
        y = p1.y;
    let dx = p2.x - x,
        dy = p2.y - y;
    if (dx !== 0 || dy !== 0) {
        const t = ((p.x - x) * dx + (p.y - y) * dy) / (dx * dx + dy * dy);
        if (t > 1) {
            x = p2.x;
            y = p2.y;
        } else if (t > 0) {
            x += dx * t;
            y += dy * t;
        }
    }
    dx = p.x - x;
    dy = p.y - y;
    return dx * dx + dy * dy;
}

function simplifyDPStep(
    points: Point[],
    first: number,
    last: number,
    sqTol: number,
    result: Point[]
) {
    let maxSqDist = sqTol,
        index = 0;
    for (let i = first + 1; i < last; i++) {
        const d = sqSegDist(points[i], points[first], points[last]);
        if (d > maxSqDist) {
            index = i;
            maxSqDist = d;
        }
    }
    if (index > 0) {
        if (index - first > 1) simplifyDPStep(points, first, index, sqTol, result);
        result.push(points[index]);
        if (last - index > 1) simplifyDPStep(points, index, last, sqTol, result);
    }
}

function simplifyPath(points: Point[], tolerance = 1.0): Point[] {
    if (points.length <= 2) return points;
    const sqTol = tolerance * tolerance;

    let prev = points[0];
    const filtered = [prev];
    for (let i = 1; i < points.length; i++) {
        const dx = points[i].x - prev.x,
            dy = points[i].y - prev.y;
        if (dx * dx + dy * dy > sqTol) {
            filtered.push(points[i]);
            prev = points[i];
        }
    }
    if (prev !== points[points.length - 1]) filtered.push(points[points.length - 1]);

    if (filtered.length <= 2) return filtered;

    const result = [filtered[0]];
    simplifyDPStep(filtered, 0, filtered.length - 1, sqTol, result);
    result.push(filtered[filtered.length - 1]);
    return result;
}

/**
 * Freehand and polygonal lasso in one polyline. Alt before the first press subtracts; Alt after
 * ([`LassoTool.altLatched`]) switches segment kind.
 */
export class LassoTool extends BaseTool {
    readonly type: ToolType;
    private points: Point[] = [];
    private mode: SelectionMode = 'new';
    private pressed = false;
    /** Alt pressed after the path started; Alt held before it is excluded. */
    private altLatched = false;
    /** The path has dragged points, so it is simplified on close. */
    private sketched = false;
    private clicked = false;
    /** Cursor the rubber band extends to from the last vertex. */
    private cursor: Point | null = null;
    /** Shift: the rubber band and vertex snap to multiples of 45°. */
    private constrain = false;
    private repaintPending = false;

    constructor(toolType: 'lasso' | 'polygon-lasso' = 'lasso') {
        super();
        this.type = toolType;
    }

    private get placingVertices(): boolean {
        if (this.points.length === 0 || this.pressed) return false;
        return this.type === 'polygon-lasso' || this.altLatched;
    }

    private get sketching(): boolean {
        return this.type === 'lasso' || this.altLatched;
    }

    private get zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    getCursor(): string {
        return this.type === 'lasso' && this.altLatched && this.points.length > 0
            ? POLYGON_CURSOR
            : 'crosshair';
    }

    autoScrollsOnHover(): boolean {
        return this.placingVertices;
    }

    holdsAlt(): boolean {
        return this.altLatched && this.points.length > 0;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        const at = { x: point.x, y: point.y };
        if (this.points.length === 0) {
            this.mode = this.resolveSelectionMode(event);
            this.altLatched = false;
            this.sketched = false;
            this.clicked = this.type === 'polygon-lasso';
            this.points = [at];
            this.store.setSelecting(true);
        } else {
            if (this.points.length >= 3 && this.isNearFirst(at)) {
                this.close(ctx);
                return;
            }
            this.pushVertex(event.shiftKey ? snapToAngle(this.lastPoint(), at) : at);
        }
        this.pressed = true;
        this.cursor = at;
        this.constrain = event.shiftKey;
        this.scheduleRepaint(ctx);
    }

    onHover(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (!this.placingVertices) return;
        this.cursor = { x: point.x, y: point.y };
        this.constrain = event.shiftKey;
        this.scheduleRepaint(ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        if (!this.pressed) return;
        this.cursor = { x: point.x, y: point.y };
        this.constrain = event.shiftKey;
        if (this.sketching) {
            const last = this.lastPoint();
            const step = FREEHAND_STEP / this.zoom;
            if ((point.x - last.x) ** 2 + (point.y - last.y) ** 2 < step * step) return;
            this.points.push({ x: point.x, y: point.y });
            this.sketched = true;
        }
        this.scheduleRepaint(ctx);
    }

    onMouseUp(point: BrushPoint, ctx: ToolContext): void {
        if (!this.pressed) return;
        this.pressed = false;
        this.cursor = { x: point.x, y: point.y };
        if (this.type === 'lasso' && !this.altLatched) {
            this.close(ctx);
            return;
        }
        if (this.sketching) this.pushVertex(this.cursor);
        this.scheduleRepaint(ctx);
    }

    onDblClick(_point: BrushPoint, ctx: ToolContext): void {
        if (this.placingVertices && this.points.length >= 3) this.close(ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (this.points.length === 0) return false;

        switch (event.key) {
            case 'Alt':
                event.preventDefault();
                if (!event.repeat && !event.ctrlKey && !event.metaKey && !this.altLatched) {
                    this.altLatched = true;
                    ctx.refreshCursor();
                }
                return true;
            case 'Shift':
                this.constrain = true;
                this.scheduleRepaint(ctx);
                return false;
            case 'Escape':
                this.cancel(ctx);
                return true;
            case 'Enter':
                if (this.points.length < 3) return false;
                this.close(ctx);
                return true;
            case 'Backspace':
            case 'Delete':
                if (!this.placingVertices) return false;
                this.points.pop();
                if (this.points.length === 0) this.cancel(ctx);
                else this.scheduleRepaint(ctx);
                return true;
            default:
                return false;
        }
    }

    onKeyUp(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (event.key === 'Shift' && this.constrain) {
            this.constrain = false;
            this.scheduleRepaint(ctx);
            return false;
        }
        if (event.key !== 'Alt' || !this.altLatched) return false;
        this.releaseAlt(ctx);
        return true;
    }

    onFocusLost(ctx: ToolContext): void {
        this.constrain = false;
        if (this.altLatched) this.releaseAlt(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        this.cancel(ctx);
        super.onDeactivate(ctx);
    }

    /** The freehand lasso closes when Alt is released with the button up. */
    private releaseAlt(ctx: ToolContext): void {
        this.altLatched = false;
        if (this.type === 'lasso' && !this.pressed && this.points.length > 0) {
            this.close(ctx);
            return;
        }
        ctx.refreshCursor();
        this.scheduleRepaint(ctx);
    }

    private lastPoint(): Point {
        return this.points[this.points.length - 1];
    }

    /** A repeated point, such as a double click's second click, adds no vertex. */
    private pushVertex(vertex: Point): void {
        this.clicked = true;
        const last = this.lastPoint();
        if (last.x === vertex.x && last.y === vertex.y) return;
        this.points.push(vertex);
    }

    private isNearFirst(point: Point): boolean {
        const first = this.points[0];
        if (!first) return false;
        const limit = CLOSE_DIST / this.zoom;
        const dx = point.x - first.x;
        const dy = point.y - first.y;
        return dx * dx + dy * dy <= limit * limit;
    }

    private rubberEnd(): Point | null {
        const cursor = this.cursor;
        if (!cursor) return null;
        const pulling = this.placingVertices || (this.pressed && !this.sketching);
        if (!pulling) return null;
        return this.constrain ? snapToAngle(this.lastPoint(), cursor) : cursor;
    }

    /** Drags deliver points faster than frames, and the whole path is redrawn. */
    private scheduleRepaint(ctx: ToolContext): void {
        if (this.repaintPending) return;
        this.repaintPending = true;
        requestAnimationFrame(() => {
            this.repaintPending = false;
            ctx.repaintChrome();
        });
    }

    drawChrome(ctx: ToolContext): void {
        if (this.points.length === 0) return;
        const chrome = ctx.chromeCtx;
        const pixel = 1 / this.zoom;
        const rubber = this.rubberEnd();

        const trace = (): void => {
            chrome.beginPath();
            chrome.moveTo(this.points[0].x, this.points[0].y);
            for (let i = 1; i < this.points.length; i++) {
                chrome.lineTo(this.points[i].x, this.points[i].y);
            }
            if (rubber) chrome.lineTo(rubber.x, rubber.y);
        };

        chrome.lineCap = 'round';
        chrome.lineJoin = 'round';
        chrome.setLineDash([]);
        chrome.strokeStyle = '#ffffff';
        chrome.lineWidth = 2 * pixel;
        trace();
        chrome.stroke();

        chrome.setLineDash([4 * pixel, 3 * pixel]);
        chrome.strokeStyle = '#000000';
        chrome.lineWidth = pixel;
        trace();
        chrome.stroke();
        chrome.setLineDash([]);

        if (this.placingVertices || (this.pressed && !this.sketching)) {
            this.drawCloseHint(chrome, pixel);
        }
    }

    private drawCloseHint(chrome: CanvasRenderingContext2D, pixel: number): void {
        const first = this.points[0];
        const active =
            this.points.length >= 3 && this.cursor !== null && this.isNearFirst(this.cursor);
        chrome.beginPath();
        chrome.arc(first.x, first.y, (active ? 6 : 4) * pixel, 0, Math.PI * 2);
        chrome.fillStyle = active ? '#ffffff' : 'rgba(255, 255, 255, 0.35)';
        chrome.fill();
        chrome.lineWidth = pixel;
        chrome.strokeStyle = '#000000';
        chrome.stroke();
    }

    private reset(ctx: ToolContext): void {
        this.points = [];
        this.pressed = false;
        this.altLatched = false;
        this.cursor = null;
        this.constrain = false;
        ctx.repaintChrome();
        ctx.refreshCursor();
    }

    private cancel(ctx: ToolContext): void {
        this.reset(ctx);
        this.store.setSelecting(false);
    }

    /** A click without a drag clears the selection. */
    private close(ctx: ToolContext): void {
        const sketched = this.sketched;
        const source = sketched ? simplifyPath(this.points, 1.0) : this.points;
        const points = source.map((p) => ({ x: p.x, y: p.y }));
        const plainClick = !this.clicked && this.mode === 'new';
        this.reset(ctx);

        if (points.length < 3) {
            this.store.setSelecting(false);
            if (plainClick) this.commitSelection(null, 'deselect', ctx);
            return;
        }

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of points) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
        }

        const selection: SelectionData = {
            type: sketched ? 'lasso' : 'polygon',
            bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
            path: { points, closed: true },
            feather: this.options.feather,
            antiAlias: this.options.antiAlias
        };

        this.applySelection(
            selection,
            this.mode,
            ctx,
            this.type === 'lasso' ? 'selectLasso' : 'selectPolygonLasso'
        );
    }
}
