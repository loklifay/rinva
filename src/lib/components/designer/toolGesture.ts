import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Assistant, BrushPoint } from '#lib/types/designer.js';
import { AssistantStroke } from './assistants';
import type { BaseTool, ToolContext } from './tools';

/**
 * The tool and the layer chosen at the press own it to the end, whatever becomes active meanwhile.
 * All points go through [`AssistantStroke`].
 */
export class ToolGesture {
    readonly tool: BaseTool;
    private readonly context: () => ToolContext | null;
    private readonly stroke: AssistantStroke;
    private layerId: string | null = designerStore.state.activeLayerId;

    constructor(
        tool: BaseTool,
        context: () => ToolContext | null,
        assistants: readonly Assistant[]
    ) {
        this.tool = tool;
        this.context = context;
        this.stroke = new AssistantStroke(assistants, designerStore.state.zoom, {
            down: (point, event) => {
                const ctx = context();
                if (ctx) tool.onMouseDown(point, ctx, event);
                // A press may itself choose the layer, as the Text tool does.
                this.layerId = designerStore.state.activeLayerId;
            },
            move: (point, event) => {
                const ctx = context();
                if (ctx) tool.onMouseMove(point, ctx, event);
            }
        });
    }

    /** Another layer became active, so the gesture has to end before the next edit. */
    get lostLayer(): boolean {
        return this.layerId !== designerStore.state.activeLayerId;
    }

    begin(point: BrushPoint, event: PointerEvent): void {
        this.stroke.begin(point, event);
    }

    move(point: BrushPoint, event: PointerEvent): void {
        this.stroke.move(point, event);
    }

    /**
     * Releases the tool with the gesture's layer active, so pixels, locks and the history step
     * belong to it. If the layer is gone, the result is dropped.
     */
    end(point: BrushPoint, event: PointerEvent): void {
        const { layerId } = this;
        const alive = designerStore.state.layers.some((layer) => layer.id === layerId);
        designerStore.withActiveLayer(layerId, () => {
            const released = this.stroke.end(point);
            const ctx = this.context();
            if (!ctx) return;
            this.tool.onMouseUp(released, alive ? ctx : { ...ctx, canvasApi: undefined }, event);
        });
    }
}
