import type { BrushPoint, PathNode, Point, ToolType, VectorPath } from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { buildPath2D, insertNode, mirrorHandle, nearestOnPath } from '../paths';

/** Hit distance to the first node, in screen pixels, that closes the path. */
const CLOSE_HIT = 10;
/** On-screen node radius; it must not grow with zoom. */
const NODE_SIZE = 4;
/** Hit radius for nodes, control points and segments, in screen pixels. */
const GRIP_HIT = 7;

/** What was grabbed on a finished path: a node or one of its control points. */
interface Grip {
    node: number;
    part: 'point' | 'in' | 'out';
}

/** A drag on a finished path. */
interface NodeEdit {
    pathId: string;
    grip: Grip;
    /** Alt at press: a click deletes the node, a drag changes its kind. */
    alt: boolean;
    from: Point;
    /** Nodes at press time; edits are computed from them, not accumulated. */
    start: PathNode[];
    moved: boolean;
}

/**
 * Pen: builds paths node by node and edits the one selected in the Paths panel. The path lives on
 * the chrome canvas, not in a layer, and is rasterized only on command: selection, stroke or fill.
 */
export class PenTool extends BaseTool {
    readonly type: ToolType = 'pen';

    private nodes: PathNode[] = [];
    private dragging = false;
    private hover: Point | null = null;
    private edit: NodeEdit | null = null;
    /** Selected node of a finished path; Delete removes it. */
    private selected: number | null = null;

    getCursor(): string {
        return 'crosshair';
    }

    onActivate(ctx: ToolContext): void {
        this.nodes = [];
        this.selected = null;
        ctx.repaintChrome();
    }

    onDeactivate(ctx: ToolContext): void {
        this.commit(false, ctx);
        this.nodes = [];
        this.edit = null;
        this.selected = null;
        ctx.repaintChrome();
        super.onDeactivate(ctx);
    }

    onHover(point: BrushPoint, ctx: ToolContext): void {
        this.hover = point;
        if (this.nodes.length > 0) ctx.repaintChrome();
    }

    /** The finished path being edited: the one selected in the panel, until a new one starts. */
    private editedPath(): VectorPath | null {
        if (this.nodes.length > 0) return null;
        const id = this.store.state.activePathId;
        return this.store.state.paths.find((path) => path.id === id) ?? null;
    }

    private reach(): number {
        return GRIP_HIT / Math.max(0.01, this.store.state.zoom);
    }

    /** Control points are tested before nodes because a short handle puts them close together. */
    private gripAt(path: VectorPath, point: Point): Grip | null {
        const reach = this.reach();
        const near = (at: Point | null) =>
            at !== null && Math.hypot(at.x - point.x, at.y - point.y) <= reach;
        for (const [node, item] of path.nodes.entries()) {
            if (near(item.in)) return { node, part: 'in' };
            if (near(item.out)) return { node, part: 'out' };
        }
        for (const [node, item] of path.nodes.entries()) {
            if (near(item.point)) return { node, part: 'point' };
        }
        return null;
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext, event: MouseEvent): void {
        const path = this.editedPath();
        if (path && this.startEdit(path, point, event.altKey, ctx)) return;
        if (path) this.selected = null;

        const zoom = Math.max(0.01, this.store.state.zoom);
        const first = this.nodes[0];
        if (first && this.nodes.length > 2) {
            const distance = Math.hypot(first.point.x - point.x, first.point.y - point.y);
            if (distance <= CLOSE_HIT / zoom) {
                this.commit(true, ctx);
                this.nodes = [];
                ctx.repaintChrome();
                return;
            }
        }

        this.nodes.push({ point: { x: point.x, y: point.y }, in: null, out: null });
        this.dragging = true;
        ctx.repaintChrome();
    }

    /** Press on a finished path; `false` if it missed, which starts a new path. */
    private startEdit(path: VectorPath, point: Point, alt: boolean, ctx: ToolContext): boolean {
        const grip = this.gripAt(path, point);
        if (grip) {
            this.edit = {
                pathId: path.id,
                grip,
                alt,
                from: { x: point.x, y: point.y },
                start: path.nodes,
                moved: false
            };
            this.selected = grip.node;
            ctx.repaintChrome();
            return true;
        }

        const near = alt ? null : nearestOnPath(path, point);
        if (!near || near.distance > this.reach()) return false;
        this.store.updatePath(path.id, insertNode(path, near.segment, near.t));
        this.selected = near.segment + 1;
        ctx.repaintChrome();
        this.saveEdit(ctx);
        return true;
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        const edit = this.edit;
        if (edit) {
            this.store.updatePath(edit.pathId, this.dragged(edit, point));
            edit.moved = true;
            ctx.repaintChrome();
            return;
        }
        if (!this.dragging) {
            this.hover = point;
            if (this.nodes.length > 0) ctx.repaintChrome();
            return;
        }
        const node = this.nodes[this.nodes.length - 1];
        if (!node) return;
        node.out = { x: point.x, y: point.y };
        node.in = mirrorHandle(node.point, node.out);
        ctx.repaintChrome();
    }

    /**
     * Nodes after a drag. A smooth node's control point drags the other along the same line at its
     * own length; with Alt they are independent.
     */
    private dragged(edit: NodeEdit, point: Point): PathNode[] {
        const nodes = edit.start.map((node) => ({ ...node }));
        const index = edit.grip.node;
        const node = nodes[index];
        const dx = point.x - edit.from.x;
        const dy = point.y - edit.from.y;
        const shift = (at: Point | null) => (at ? { x: at.x + dx, y: at.y + dy } : null);
        const cursor = { x: point.x, y: point.y };

        if (edit.grip.part === 'point') {
            if (!edit.alt) {
                nodes[index] = {
                    point: { x: node.point.x + dx, y: node.point.y + dy },
                    in: shift(node.in),
                    out: shift(node.out)
                };
            } else if (edit.start[index].in || edit.start[index].out) {
                nodes[index] = { point: node.point, in: null, out: null };
            } else {
                nodes[index] = {
                    point: node.point,
                    in: mirrorHandle(node.point, cursor),
                    out: cursor
                };
            }
            return nodes;
        }

        const part = edit.grip.part;
        const other = part === 'in' ? 'out' : 'in';
        const opposite = node[other];
        nodes[index] = { ...node, [part]: cursor };
        if (!edit.alt && opposite) {
            const length = Math.hypot(opposite.x - node.point.x, opposite.y - node.point.y);
            const pull = Math.hypot(cursor.x - node.point.x, cursor.y - node.point.y);
            if (pull > 0) {
                nodes[index][other] = {
                    x: node.point.x - ((cursor.x - node.point.x) / pull) * length,
                    y: node.point.y - ((cursor.y - node.point.y) / pull) * length
                };
            }
        }
        return nodes;
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        const edit = this.edit;
        this.edit = null;
        if (edit) {
            if (edit.moved) this.saveEdit(ctx);
            else if (edit.alt && edit.grip.part === 'point')
                this.removeNode(edit.pathId, edit.grip.node, ctx);
            ctx.repaintChrome();
            return;
        }
        this.dragging = false;
        ctx.repaintChrome();
    }

    /** With no selected node and no path in progress, keys fall through to the mode. */
    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        const path = this.editedPath();
        if (path && this.selected !== null) {
            if (event.key === 'Backspace' || event.key === 'Delete') {
                event.preventDefault();
                this.removeNode(path.id, this.selected, ctx);
                return true;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                this.selected = null;
                ctx.repaintChrome();
                return true;
            }
        }

        if (this.nodes.length === 0) return false;
        if (event.key === 'Enter') {
            event.preventDefault();
            this.commit(false, ctx);
            this.nodes = [];
            ctx.repaintChrome();
            return true;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.nodes = [];
            ctx.repaintChrome();
            return true;
        }
        if (event.key === 'Backspace' || event.key === 'Delete') {
            event.preventDefault();
            this.nodes.pop();
            ctx.repaintChrome();
            return true;
        }
        return false;
    }

    /** Removes a node; a path shorter than two nodes is no curve and is removed entirely. */
    private removeNode(pathId: string, index: number, ctx: ToolContext): void {
        const path = this.store.state.paths.find((item) => item.id === pathId);
        if (!path) return;
        const nodes = path.nodes.filter((_, at) => at !== index);
        this.selected = null;
        if (nodes.length < 2) {
            this.store.removePath(pathId);
            ctx.canvasApi?.saveHistoryState('pathRemove', { layerIds: [] });
        } else {
            this.store.updatePath(pathId, nodes);
            this.saveEdit(ctx);
        }
        ctx.repaintChrome();
    }

    /** Paths live in the structure snapshot, so the step touches no layer. */
    private saveEdit(ctx: ToolContext): void {
        ctx.canvasApi?.saveHistoryState('pathEdit', { layerIds: [] });
    }

    private commit(closed: boolean, ctx: ToolContext): void {
        if (this.nodes.length < 2) return;
        this.store.addPath(
            this.nodes.map((node) => ({ ...node })),
            closed
        );
        ctx.canvasApi?.saveHistoryState('pathAdd', { layerIds: [] });
    }

    private drawNodes(ctx: ToolContext, nodes: PathNode[], selected: number | null): void {
        const overlay = ctx.chromeCtx;
        const zoom = Math.max(0.01, this.store.state.zoom);
        const size = NODE_SIZE / zoom;
        for (const [index, node] of nodes.entries()) {
            for (const handle of [node.in, node.out]) {
                if (!handle) continue;
                overlay.beginPath();
                overlay.moveTo(node.point.x, node.point.y);
                overlay.lineTo(handle.x, handle.y);
                overlay.stroke();
                overlay.beginPath();
                overlay.arc(handle.x, handle.y, size * 0.7, 0, Math.PI * 2);
                overlay.stroke();
            }
            overlay.fillStyle = index === selected ? 'rgba(0, 150, 255, 0.9)' : '#ffffff';
            overlay.beginPath();
            overlay.arc(node.point.x, node.point.y, size, 0, Math.PI * 2);
            overlay.fill();
            overlay.stroke();
        }
    }

    drawChrome(ctx: ToolContext): void {
        const overlay = ctx.chromeCtx;
        const zoom = Math.max(0.01, this.store.state.zoom);
        overlay.strokeStyle = 'rgba(0, 150, 255, 0.9)';
        overlay.lineWidth = 1 / zoom;

        const path = this.editedPath();
        if (path) {
            overlay.stroke(buildPath2D(path));
            this.drawNodes(ctx, path.nodes, this.selected);
            return;
        }
        if (this.nodes.length === 0) return;

        const preview: VectorPath = { id: 'draft', name: '', nodes: this.nodes, closed: false };
        overlay.stroke(buildPath2D(preview));

        const last = this.nodes[this.nodes.length - 1];
        if (this.hover && !this.dragging) {
            overlay.setLineDash([4 / zoom, 3 / zoom]);
            overlay.beginPath();
            overlay.moveTo(last.point.x, last.point.y);
            overlay.lineTo(this.hover.x, this.hover.y);
            overlay.stroke();
            overlay.setLineDash([]);
        }

        this.drawNodes(ctx, this.nodes, null);
    }
}
