import type {
    BrushPoint,
    Point,
    SelectionData,
    SelectionMode,
    ToolType
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { LazyPixels } from './lazyPixels';
import { EdgeField, TRACE_PIECE, fasteningSpacing, type MagneticSettings } from './magneticTrace';

/** Minimum pointer path step, in screen pixels. */
const GUIDE_STEP = 1;

/** Minimum spacing between freehand points, in screen pixels. */
const FREEHAND_STEP = 2;

/** Distance from the first point, in screen pixels, within which a click closes the path. */
const CLOSE_DIST = 8;

/** Side of an anchor square, in screen pixels. */
const ANCHOR_SIZE = 5;

/**
 * Anchors are placed on click and per Frequency; a long path without them is fixed in
 * [`TRACE_PIECE`] pieces so frames do not retrace all of it. Alt acts as a plain lasso.
 */
export class MagneticLassoTool extends BaseTool {
    readonly type: ToolType = 'magnetic-lasso';
    private points: Point[] = [];
    /** Anchor indices into `points`; Backspace removes the last segment up to one. */
    private anchors: number[] = [];
    /** Pointer path since the last fixed point. */
    private guide: Point[] = [];
    /** Length of `guide` in screen pixels, for Frequency. */
    private travelled = 0;
    /** Length of `guide` in document pixels, for [`TRACE_PIECE`] pieces. */
    private pieceLength = 0;
    /** Border from the last fixed point to the pointer. */
    private liveBorder: Point[] = [];
    private liveStale = false;
    private edges: EdgeField | null = null;
    private mode: SelectionMode = 'new';
    private pressed = false;
    /** Alt pressed after the path started; Alt held before it is excluded. */
    private altLatched = false;
    private cursor: Point | null = null;
    private repaintPending = false;

    private get open(): boolean {
        return this.points.length > 0;
    }

    private get zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    private get settings(): MagneticSettings {
        return {
            width: this.options.magneticWidth,
            contrast: this.options.magneticContrast / 100
        };
    }

    autoScrollsOnHover(): boolean {
        return this.open;
    }

    holdsAlt(): boolean {
        return this.altLatched && this.open;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        const at = { x: point.x, y: point.y };
        this.cursor = at;
        if (!this.open) {
            this.mode = this.resolveSelectionMode(event);
            this.altLatched = false;
            this.edges = new EdgeField(
                new LazyPixels(ctx.sampleCtx(), ctx.canvasWidth, ctx.canvasHeight)
            );
            this.points = [this.edges.snap(at, this.settings)];
            this.anchors = [0];
            this.resetGuide();
            this.store.setSelecting(true);
        } else if (this.points.length >= 2 && this.isNearFirst(at)) {
            this.close(ctx, !this.altLatched);
            return;
        } else if (this.altLatched) {
            this.pushVertex(at);
        } else {
            this.follow(at);
            this.fasten(at, true);
        }
        this.pressed = true;
        this.scheduleRepaint(ctx);
    }

    onHover(point: BrushPoint, ctx: ToolContext): void {
        if (!this.open) return;
        this.track({ x: point.x, y: point.y }, ctx);
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        if (!this.open) return;
        this.track({ x: point.x, y: point.y }, ctx);
    }

    onMouseUp(point: BrushPoint, ctx: ToolContext): void {
        if (!this.pressed) return;
        this.pressed = false;
        this.cursor = { x: point.x, y: point.y };
        if (this.altLatched) this.pushVertex(this.cursor);
        this.scheduleRepaint(ctx);
    }

    onDblClick(_point: BrushPoint, ctx: ToolContext): void {
        if (this.open) this.close(ctx, !this.altLatched);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (!this.open) return false;

        switch (event.key) {
            case 'Alt':
                event.preventDefault();
                if (!event.repeat && !event.ctrlKey && !event.metaKey && !this.altLatched) {
                    this.altLatched = true;
                    this.scheduleRepaint(ctx);
                }
                return true;
            case 'Escape':
                this.cancel(ctx);
                return true;
            case 'Enter':
                this.close(ctx, !this.altLatched);
                return true;
            case 'Backspace':
            case 'Delete':
                this.removeLastAnchor(ctx);
                return true;
            default:
                return false;
        }
    }

    onKeyUp(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (event.key !== 'Alt' || !this.altLatched) return false;
        this.releaseAlt(ctx);
        return true;
    }

    onFocusLost(ctx: ToolContext): void {
        if (this.altLatched) this.releaseAlt(ctx);
    }

    onDeactivate(ctx: ToolContext): void {
        this.cancel(ctx);
        super.onDeactivate(ctx);
    }

    private releaseAlt(ctx: ToolContext): void {
        this.altLatched = false;
        this.resetGuide();
        this.scheduleRepaint(ctx);
    }

    private lastPoint(): Point {
        return this.points[this.points.length - 1];
    }

    private resetGuide(): void {
        this.guide = [this.lastPoint()];
        this.travelled = 0;
        this.pieceLength = 0;
        this.liveBorder = [];
        this.liveStale = true;
    }

    private track(at: Point, ctx: ToolContext): void {
        this.cursor = at;
        if (this.altLatched) {
            if (this.pressed) {
                const last = this.lastPoint();
                const step = FREEHAND_STEP / this.zoom;
                if ((at.x - last.x) ** 2 + (at.y - last.y) ** 2 < step * step) return;
                this.points.push(at);
            }
            this.scheduleRepaint(ctx);
            return;
        }
        this.follow(at);
        if (this.travelled >= fasteningSpacing(this.options.magneticFrequency)) {
            this.fasten(at, true);
        } else if (this.pieceLength >= TRACE_PIECE) {
            this.fasten(at, false);
        }
        this.liveStale = true;
        this.scheduleRepaint(ctx);
    }

    private follow(at: Point): void {
        const last = this.guide[this.guide.length - 1];
        const distance = Math.hypot(at.x - last.x, at.y - last.y);
        if (distance * this.zoom < GUIDE_STEP) return;
        this.guide.push(at);
        this.travelled += distance * this.zoom;
        this.pieceLength += distance;
    }

    /** A point with `anchor` false is removed by Backspace only together with its segment. */
    private fasten(at: Point, anchor: boolean): void {
        const edges = this.edges;
        if (!edges) return;
        const target = edges.snap(at, this.settings);
        const border = edges.trace(this.lastPoint(), target, this.guide, this.settings);
        const before = this.points.length;
        for (const point of border.slice(1)) {
            const last = this.lastPoint();
            if (point.x !== last.x || point.y !== last.y) this.points.push(point);
        }
        if (anchor && this.points.length > before) this.anchors.push(this.points.length - 1);
        this.resetGuide();
    }

    private pushVertex(vertex: Point): void {
        const last = this.lastPoint();
        if (last.x !== vertex.x || last.y !== vertex.y) this.points.push(vertex);
        const index = this.points.length - 1;
        if (this.anchors[this.anchors.length - 1] !== index) this.anchors.push(index);
        this.resetGuide();
    }

    private removeLastAnchor(ctx: ToolContext): void {
        if (this.anchors.length <= 1) {
            this.cancel(ctx);
            return;
        }
        this.anchors.pop();
        this.points.length = this.anchors[this.anchors.length - 1] + 1;
        this.resetGuide();
        this.scheduleRepaint(ctx);
    }

    private isNearFirst(point: Point): boolean {
        const first = this.points[0];
        if (!first) return false;
        const limit = CLOSE_DIST / this.zoom;
        return (point.x - first.x) ** 2 + (point.y - first.y) ** 2 <= limit * limit;
    }

    /** Border from the last fixed point to the pointer; straight with Alt. */
    private tail(): Point[] {
        const cursor = this.cursor;
        if (!cursor) return [];
        if (this.altLatched) return this.pressed ? [] : [cursor];
        const edges = this.edges;
        if (this.liveStale && edges) {
            const target = edges.snap(cursor, this.settings);
            this.liveBorder = edges
                .trace(this.lastPoint(), target, [...this.guide, cursor], this.settings)
                .slice(1);
            this.liveStale = false;
        }
        return this.liveBorder;
    }

    /** Drags deliver points faster than frames, and each repaint searches the border again. */
    private scheduleRepaint(ctx: ToolContext): void {
        if (this.repaintPending) return;
        this.repaintPending = true;
        requestAnimationFrame(() => {
            this.repaintPending = false;
            ctx.repaintChrome();
        });
    }

    drawChrome(ctx: ToolContext): void {
        if (!this.open) return;
        const chrome = ctx.chromeCtx;
        const pixel = 1 / this.zoom;
        const tail = this.tail();

        const trace = (): void => {
            chrome.beginPath();
            chrome.moveTo(this.points[0].x, this.points[0].y);
            for (const point of this.points.slice(1)) chrome.lineTo(point.x, point.y);
            for (const point of tail) chrome.lineTo(point.x, point.y);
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

        const half = (ANCHOR_SIZE / 2) * pixel;
        chrome.beginPath();
        for (const index of this.anchors) {
            const anchor = this.points[index];
            chrome.rect(anchor.x - half, anchor.y - half, 2 * half, 2 * half);
        }
        chrome.fillStyle = '#ffffff';
        chrome.fill();
        chrome.lineWidth = pixel;
        chrome.strokeStyle = '#000000';
        chrome.stroke();

        if (this.points.length >= 2 && this.cursor && this.isNearFirst(this.cursor)) {
            const first = this.points[0];
            chrome.beginPath();
            chrome.arc(first.x, first.y, 6 * pixel, 0, Math.PI * 2);
            chrome.stroke();
        }
    }

    private reset(ctx: ToolContext): void {
        this.points = [];
        this.anchors = [];
        this.guide = [];
        this.liveBorder = [];
        this.edges = null;
        this.pressed = false;
        this.altLatched = false;
        this.cursor = null;
        ctx.repaintChrome();
    }

    private cancel(ctx: ToolContext): void {
        this.reset(ctx);
        this.store.setSelecting(false);
    }

    /** `magnetic` closes along the edge to the first point, otherwise straight. */
    private close(ctx: ToolContext, magnetic: boolean): void {
        const first = this.points[0];
        const edges = this.edges;
        if (magnetic && edges && this.points.length > 1) {
            const guide = this.cursor ? [...this.guide, this.cursor] : this.guide;
            const border = edges.trace(this.lastPoint(), first, guide, this.settings);
            for (const point of border.slice(1, -1)) this.points.push(point);
        }
        const points = this.points.map((p) => ({ x: p.x, y: p.y }));
        this.reset(ctx);

        if (points.length < 3) {
            this.store.setSelecting(false);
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
            type: 'lasso',
            bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
            path: { points, closed: true },
            feather: this.options.feather,
            antiAlias: this.options.antiAlias
        };
        this.applySelection(selection, this.mode, ctx, 'selectMagneticLasso');
    }
}
