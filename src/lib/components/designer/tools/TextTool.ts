import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type {
    Affine,
    BrushPoint,
    Layer,
    Point,
    TextLayerData,
    ToolType
} from '#lib/types/designer.js';
import { BaseTool, type ToolContext } from './BaseTool';
import { hitsVector, multiplyAffine, textCaret, translation, vectorQuad } from '../vectorLayers';
import { newText } from '../vectorOptions';

/** Caret blink interval, ms. */
const CARET_BLINK = 530;
/** A drag shorter than this, in screen pixels, is a click that creates point text. */
const BOX_DRAG = 6;
/** Length of the name a new layer takes from its text. */
const NAME_LENGTH = 40;

interface Session {
    layerId: string;
    /** Parameters before editing; `null` if this edit created the layer. */
    original: TextLayerData | null;
    /** Active layer before editing; discarding a new text restores it. */
    previousActive: string | null;
    /** Rolls back the document revision if the edit changed nothing. */
    rollback: () => void;
}

/**
 * Edits happen in place without history steps; one step is written when editing closes. Keys go
 * to a hidden field, so IME works and the field need not follow zoom and pan.
 */
export class TextTool extends BaseTool {
    readonly type: ToolType = 'text';

    private session: Session | null = null;
    private input: HTMLTextAreaElement | null = null;
    private onInput: (() => void) | null = null;
    private onWindowBlur: (() => void) | null = null;
    private caretVisible = true;
    private caretTimer: ReturnType<typeof setInterval> | null = null;
    private drag: { from: Point; transform: Affine } | null = null;
    private press: { from: Point; to: Point } | null = null;

    getCursor(): string {
        return 'text';
    }

    /** Layer with open editing; the options bar edits it without history steps. */
    editingLayerId(): string | null {
        return this.session?.layerId ?? null;
    }

    onDeactivate(ctx: ToolContext): void {
        this.commit(ctx);
        this.press = null;
        super.onDeactivate(ctx);
    }

    onMouseDown(point: BrushPoint, ctx: ToolContext): void {
        const layer = this.sessionLayer();
        if (layer?.text && hitsVector(layer, point, this.slack())) {
            this.drag = { from: { x: point.x, y: point.y }, transform: layer.text.transform };
            // A click on the canvas steals focus from the input field.
            this.input?.focus();
            return;
        }
        if (this.session) this.commit(ctx);

        const hit = this.textLayerAt(point);
        if (hit) {
            this.edit(hit, ctx);
            return;
        }
        this.press = { from: { x: point.x, y: point.y }, to: { x: point.x, y: point.y } };
    }

    onMouseMove(point: BrushPoint, ctx: ToolContext): void {
        const layer = this.sessionLayer();
        if (this.drag && layer?.text) {
            const shift = translation(point.x - this.drag.from.x, point.y - this.drag.from.y);
            this.store.setLayerText(layer.id, {
                ...layer.text,
                transform: multiplyAffine(shift, this.drag.transform)
            });
            ctx.compositeToMain?.();
            ctx.repaintChrome();
            return;
        }
        if (this.press) {
            this.press.to = { x: point.x, y: point.y };
            ctx.repaintChrome();
        }
    }

    onMouseUp(_point: BrushPoint, ctx: ToolContext): void {
        this.drag = null;
        const press = this.press;
        this.press = null;
        if (!press) return;

        const zoom = Math.max(0.01, this.store.state.zoom);
        const width = Math.abs(press.to.x - press.from.x);
        const paragraph = width * zoom >= BOX_DRAG;
        const x = paragraph ? Math.min(press.from.x, press.to.x) : press.from.x;
        const y = paragraph ? Math.min(press.from.y, press.to.y) : press.from.y;
        this.create(
            newText(this.options, this.store.state.foregroundColor, x, y, paragraph ? width : null),
            ctx
        );
    }

    onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
        if (!this.session) return false;

        if (event.key === 'Escape') {
            this.cancel(ctx);
            return true;
        }
        if (event.key === 'Enter' && event.ctrlKey) {
            this.commit(ctx);
            return true;
        }
        return false;
    }

    private slack(): number {
        return 2 / Math.max(0.01, this.store.state.zoom);
    }

    private sessionLayer(): Layer | null {
        const id = this.session?.layerId;
        if (!id) return null;
        return this.store.state.layers.find((layer) => layer.id === id) ?? null;
    }

    /** Locked layers do not open. */
    private textLayerAt(point: Point): Layer | null {
        const layers = this.store.state.layers;
        for (let index = layers.length - 1; index >= 0; index--) {
            const layer = layers[index];
            if (layer.kind !== 'text' || !layer.visible || layer.locked) continue;
            if (hitsVector(layer, point, this.slack())) return layer;
        }
        return null;
    }

    private create(data: TextLayerData, ctx: ToolContext): void {
        const previousActive = this.store.state.activeLayerId;
        const rollback = this.store.beginPreview();
        this.store.addVectorLayer(get(t)('layers.textLayer'), { kind: 'text', text: data });
        const layerId = this.store.state.activeLayerId;
        if (!layerId) return;
        this.session = { layerId, original: null, previousActive, rollback };
        this.openInput(ctx, '');
        this.startCaret(ctx);
        ctx.repaintChrome();
    }

    private edit(layer: Layer, ctx: ToolContext): void {
        if (!layer.text) return;
        this.session = {
            layerId: layer.id,
            original: layer.text,
            previousActive: this.store.state.activeLayerId,
            rollback: this.store.beginPreview()
        };
        this.store.setActiveLayer(layer.id);
        this.openInput(ctx, layer.text.text);
        this.startCaret(ctx);
        ctx.repaintChrome();
    }

    private openInput(ctx: ToolContext, value: string): void {
        this.closeInput();

        const input = document.createElement('textarea');
        input.setAttribute('aria-hidden', 'true');
        input.style.cssText =
            'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;padding:0;border:0;' +
            'resize:none;overflow:hidden;pointer-events:none;';
        input.value = value;

        this.onInput = () => {
            const layer = this.sessionLayer();
            this.caretVisible = true;
            if (layer?.text && layer.text.text !== input.value) {
                this.store.setLayerText(layer.id, { ...layer.text, text: input.value });
                ctx.compositeToMain?.();
            }
            ctx.repaintChrome();
        };
        // Window blur, not field blur: a canvas click takes focus from the field.
        this.onWindowBlur = () => this.commit(ctx);

        input.addEventListener('input', this.onInput);
        input.addEventListener('keyup', this.onInput);
        input.addEventListener('click', this.onInput);
        window.addEventListener('blur', this.onWindowBlur);

        document.body.appendChild(input);
        input.focus();
        input.setSelectionRange(value.length, value.length);
        this.input = input;
    }

    private closeInput(): void {
        this.stopCaret();
        this.drag = null;
        const input = this.input;
        if (!input) return;
        if (this.onInput) {
            input.removeEventListener('input', this.onInput);
            input.removeEventListener('keyup', this.onInput);
            input.removeEventListener('click', this.onInput);
        }
        if (this.onWindowBlur) {
            window.removeEventListener('blur', this.onWindowBlur);
            this.onWindowBlur = null;
        }
        input.remove();
        this.input = null;
        this.onInput = null;
    }

    private startCaret(ctx: ToolContext): void {
        this.stopCaret();
        this.caretVisible = true;
        this.caretTimer = setInterval(() => {
            this.caretVisible = !this.caretVisible;
            ctx.repaintChrome();
        }, CARET_BLINK);
    }

    private stopCaret(): void {
        if (this.caretTimer !== null) {
            clearInterval(this.caretTimer);
            this.caretTimer = null;
        }
    }

    /** A text erased to empty removes its layer. */
    private commit(ctx: ToolContext): void {
        const session = this.session;
        this.session = null;
        this.closeInput();
        if (!session) return;

        const layer = this.store.state.layers.find((item) => item.id === session.layerId);
        const data = layer?.text;
        if (!layer || !data) {
            session.rollback();
            ctx.repaintChrome();
            return;
        }

        if (!data.text.trim()) {
            if (session.original === null || this.store.state.layers.length <= 1) {
                this.revert(session, ctx);
                return;
            }
            this.store.removeLayer(layer.id);
            ctx.compositeToMain?.();
            ctx.repaintChrome();
            ctx.canvasApi?.saveHistoryState('text', { layerIds: [] });
            return;
        }

        if (session.original === data) {
            session.rollback();
            ctx.repaintChrome();
            return;
        }
        if (session.original === null) {
            const name = data.text.trim().split('\n')[0].slice(0, NAME_LENGTH);
            this.store.setLayerName(layer.id, name);
        }
        ctx.repaintChrome();
        ctx.canvasApi?.saveHistoryState('text', { layerIds: [] });
        this.store.addRecentColor(data.color);
    }

    private cancel(ctx: ToolContext): void {
        const session = this.session;
        this.session = null;
        this.closeInput();
        if (session) this.revert(session, ctx);
    }

    private revert(session: Session, ctx: ToolContext): void {
        if (session.original === null) {
            this.store.removeLayer(session.layerId);
            if (session.previousActive) this.store.setActiveLayer(session.previousActive);
        } else {
            this.store.setLayerText(session.layerId, session.original);
        }
        session.rollback();
        ctx.compositeToMain?.();
        ctx.repaintChrome();
    }

    drawChrome(ctx: ToolContext): void {
        const overlay = ctx.chromeCtx;
        const zoom = Math.max(0.01, this.store.state.zoom);

        const press = this.press;
        if (press) {
            overlay.strokeStyle = 'rgba(0, 150, 255, 0.6)';
            overlay.lineWidth = 1 / zoom;
            overlay.setLineDash([4 / zoom, 4 / zoom]);
            overlay.strokeRect(
                Math.min(press.from.x, press.to.x),
                Math.min(press.from.y, press.to.y),
                Math.abs(press.to.x - press.from.x),
                Math.abs(press.to.y - press.from.y)
            );
            overlay.setLineDash([]);
        }

        const layer = this.sessionLayer();
        const data = layer?.text;
        const quad = layer ? vectorQuad(layer) : null;
        if (!layer || !data || !quad) return;

        overlay.strokeStyle = 'rgba(0, 150, 255, 0.6)';
        overlay.lineWidth = 1 / zoom;
        overlay.setLineDash([4 / zoom, 4 / zoom]);
        overlay.beginPath();
        overlay.moveTo(quad[0].x, quad[0].y);
        for (const corner of quad.slice(1)) overlay.lineTo(corner.x, corner.y);
        overlay.closePath();
        overlay.stroke();
        overlay.setLineDash([]);

        if (!this.caretVisible) return;
        const [a, b, c, d] = data.transform;
        const scale = Math.sqrt(Math.abs(a * d - b * c)) || 1;
        const caret = textCaret(data, this.input?.selectionStart ?? data.text.length);
        overlay.save();
        overlay.transform(...data.transform);
        overlay.strokeStyle = data.color;
        overlay.lineWidth = Math.max(1 / (zoom * scale), data.size / 20);
        overlay.beginPath();
        overlay.moveTo(caret.x, caret.y);
        overlay.lineTo(caret.x, caret.y + data.size * 1.1);
        overlay.stroke();
        overlay.restore();
    }
}
