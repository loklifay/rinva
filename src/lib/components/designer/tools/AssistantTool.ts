import type { Assistant, BrushPoint, Point, ToolType } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { distanceToAssistant, ellipseOf, handleRange, minorHandle } from '../assistants';
import { drawAssistantHandles, drawAssistants } from '../assistantChrome';

/** Hit radius for assistant handles and lines, in screen pixels. */
const GRIP_HIT = 7;

/** A drag shorter than this (screen pixels) is a click; a zero-length ruler has no direction. */
const CLICK_SCREEN_PX = 3;

/** Minor semi-axis of a new ellipse as a fraction of the major, so it is not a circle. */
const NEW_ELLIPSE_RATIO = 0.5;

/** A dragged handle by index, or a whole assistant. */
interface Drag {
    assistantId: string;
    grip: number | 'body';
    from: Point;
    /** Handles at press time; edits are computed from them, not accumulated. */
    start: Point[];
    moved: boolean;
    /** The handle was just placed by a click; counts as an edit even without a drag. */
    added: boolean;
}

/**
 * Assistant tool: places and edits the drawing assistants that brush strokes snap to. The guides
 * layer draws them for every tool; this tool adds their handles and the draft assistant.
 */
export class AssistantTool extends BaseTool {
    readonly type: ToolType = 'assistant';

    private selectedId: string | null = null;
    private drag: Drag | null = null;
    /** Assistant being dragged out; enters the document on release. */
    private draft: Assistant | null = null;
    private hoverGrip = false;

    getCursor(): string {
        if (this.drag) return 'grabbing';
        return this.hoverGrip ? 'move' : 'crosshair';
    }

    onActivate(ctx: ToolContext): void {
        this.drag = null;
        this.draft = null;
        ctx.repaintChrome();
    }

    onDeactivate(ctx: ToolContext): void {
        this.drag = null;
        this.draft = null;
        this.selectedId = null;
        super.onDeactivate(ctx);
    }

    private zoom(): number {
        return Math.max(0.01, this.store.state.zoom);
    }

    private reach(): number {
        return GRIP_HIT / this.zoom();
    }

    /** The selected assistant is tested first because its handles are drawn on top. */
    private ordered(): Assistant[] {
        const all = this.store.state.assistants;
        const selected = all.filter((item) => item.id === this.selectedId);
        return [...selected, ...all.filter((item) => item.id !== this.selectedId)];
    }

    private gripAt(point: Point): { assistant: Assistant; grip: number | 'body' } | null {
        if (!this.store.state.assistantsVisible) return null;
        const reach = this.reach();
        const assistants = this.ordered();
        for (const assistant of assistants) {
            const grip = assistant.points.findIndex(
                (handle) => Math.hypot(handle.x - point.x, handle.y - point.y) <= reach
            );
            if (grip >= 0) return { assistant, grip };
        }
        for (const assistant of assistants) {
            if (distanceToAssistant(assistant, point) <= reach) return { assistant, grip: 'body' };
        }
        return null;
    }

    onHover(point: BrushPoint, ctx: ToolContext): void {
        const over = this.gripAt(point) !== null;
        if (over === this.hoverGrip) return;
        this.hoverGrip = over;
        ctx.refreshCursor();
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const at = { x: point.x, y: point.y };
        const hit = this.gripAt(at);
        if (hit) {
            this.selectedId = hit.assistant.id;
            this.drag = {
                assistantId: hit.assistant.id,
                grip: hit.grip,
                from: at,
                start: hit.assistant.points,
                moved: false,
                added: false
            };
            ctx.repaintChrome();
            return;
        }

        const kind = this.options.assistantKind;
        const selected = this.store.state.assistants.find((item) => item.id === this.selectedId);
        if (
            kind === 'perspective' &&
            this.store.state.assistantsVisible &&
            selected?.kind === 'perspective' &&
            selected.points.length < handleRange('perspective').max
        ) {
            const points = [...selected.points, at];
            this.store.reshapeAssistant(selected.id, points);
            this.drag = {
                assistantId: selected.id,
                grip: points.length - 1,
                from: at,
                start: points,
                moved: false,
                added: true
            };
            ctx.repaintChrome();
            return;
        }

        const count = handleRange(kind).min;
        this.draft = {
            id: crypto.randomUUID(),
            kind,
            points: Array.from({ length: count }, () => ({ ...at }))
        };
        this.selectedId = this.draft.id;
        ctx.repaintChrome();
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        const at = { x: point.x, y: point.y };
        if (this.draft) {
            this.draft = { ...this.draft, points: this.drafted(this.draft, at) };
            ctx.repaintChrome();
            return;
        }
        const drag = this.drag;
        if (!drag) return;
        this.store.reshapeAssistant(drag.assistantId, this.dragged(drag, at));
        drag.moved = true;
        ctx.repaintChrome();
    }

    private drafted(draft: Assistant, at: Point): Point[] {
        const [origin] = draft.points;
        switch (draft.kind) {
            case 'ruler':
            case 'parallel':
            case 'infinite':
                return [origin, at];
            case 'ellipse':
            case 'concentric': {
                const radius = Math.hypot(at.x - origin.x, at.y - origin.y);
                return [origin, at, minorHandle(origin, at, radius * NEW_ELLIPSE_RATIO)];
            }
            case 'perspective':
            case 'focal':
                return [at];
        }
    }

    /** Dragging a major-axis end carries the minor handle along, keeping its semi-axis length. */
    private dragged(drag: Drag, at: Point): Point[] {
        const dx = at.x - drag.from.x;
        const dy = at.y - drag.from.y;
        if (drag.grip === 'body') {
            return drag.start.map((handle) => ({ x: handle.x + dx, y: handle.y + dy }));
        }
        const points = drag.start.map((handle) => ({ ...handle }));
        const moved = { x: drag.start[drag.grip].x + dx, y: drag.start[drag.grip].y + dy };
        const assistant = this.store.state.assistants.find((item) => item.id === drag.assistantId);
        const elliptic = assistant?.kind === 'ellipse' || assistant?.kind === 'concentric';
        const ellipse = elliptic ? ellipseOf(drag.start) : null;
        if (!ellipse) {
            points[drag.grip] = moved;
            return points;
        }
        const [center, axis] = drag.start;
        if (drag.grip === 0) {
            return points.map((handle) => ({ x: handle.x + dx, y: handle.y + dy }));
        }
        if (drag.grip === 1) {
            return [center, moved, minorHandle(center, moved, ellipse.radiusY)];
        }
        const radiusY = Math.abs(
            -Math.sin(ellipse.angle) * (moved.x - center.x) +
                Math.cos(ellipse.angle) * (moved.y - center.y)
        );
        return [center, axis, minorHandle(center, axis, radiusY)];
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        const draft = this.draft;
        const drag = this.drag;
        this.draft = null;
        this.drag = null;
        if (draft) {
            this.commitDraft(draft, ctx);
        } else if (drag && (drag.moved || drag.added)) {
            this.saveStep('assistantEdit', ctx);
        }
        ctx.repaintChrome();
        ctx.refreshCursor();
    }

    private commitDraft(draft: Assistant, ctx: ToolContext): void {
        const [origin, end] = draft.points;
        const short =
            end !== undefined &&
            Math.hypot(end.x - origin.x, end.y - origin.y) * this.zoom() < CLICK_SCREEN_PX;
        if (short) {
            this.selectedId = null;
            return;
        }
        this.store.setAssistants([...this.store.state.assistants, draft]);
        if (!this.store.state.assistantsVisible) this.store.toggleAssistantsVisible();
        this.selectedId = draft.id;
        this.saveStep('assistantAdd', ctx);
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        const selected = this.store.state.assistants.find((item) => item.id === this.selectedId);
        if (!selected || this.drag || this.draft) return false;
        if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            this.store.setAssistants(
                this.store.state.assistants.filter((item) => item.id !== selected.id)
            );
            this.selectedId = null;
            this.saveStep('assistantDelete', ctx);
            ctx.repaintChrome();
            return true;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.selectedId = null;
            ctx.repaintChrome();
            return true;
        }
        return false;
    }

    /** Assistants live in the structure snapshot, so the step touches no layer. */
    private saveStep(action: string, ctx: ToolContext): void {
        ctx.canvasApi?.saveHistoryState(action, { layerIds: [] });
    }

    drawChrome(ctx: ToolContext): void {
        const zoom = this.zoom();
        const draft = this.draft;
        if (draft) {
            drawAssistants(ctx.chromeCtx, [draft], zoom, {
                x: 0,
                y: 0,
                width: ctx.canvasWidth,
                height: ctx.canvasHeight
            });
        }
        if (!this.store.state.assistantsVisible) return;
        for (const assistant of [...this.store.state.assistants, ...(draft ? [draft] : [])]) {
            drawAssistantHandles(ctx.chromeCtx, assistant, zoom, assistant.id === this.selectedId);
        }
    }
}
