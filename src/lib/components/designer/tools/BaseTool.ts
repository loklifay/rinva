import type {
    BrushPoint,
    CanvasApi,
    PixelRect,
    Point,
    SelectionData,
    SelectionMode,
    ToolMeasure,
    ToolOptions,
    ToolType
} from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { hexToRgb } from '#lib/utils.js';
import { combineSelection, selectionModeForKeys } from '../selection';
import { clearScreenLayer } from '../screenLayers';
import {
    maskLevelOf,
    paintStroke,
    strokeSpecFor,
    type StrokeComposite,
    type StrokeSpec,
    type StrokeSurface
} from '../strokeComposite';
import { TOOL_OPTIONS, type ToolOptionId } from '../toolDefs';
import {
    compileDynamics,
    type CompiledDynamics,
    type DynamicsFrame,
    type SensorSample
} from '../brushDynamics';
import { wrapShifts } from '../wrapAround';
import { registerScratch } from '../scratchBuffers';
import { DabWalker, type Dab } from './dabWalker';

export interface ToolContext {
    mainCtx: CanvasRenderingContext2D;
    /** In-progress stroke; `commitStroke` moves it into the layer, leaving the canvas empty. */
    overlayCtx: CanvasRenderingContext2D;
    /** Screen-only layer for frames and handles; drawn only by [`BaseTool.drawChrome`]. */
    chromeCtx: CanvasRenderingContext2D;
    repaintChrome: () => void;
    /** Re-reads [`BaseTool.getCursor`], which the canvas otherwise asks only on pointer move. */
    refreshCursor: () => void;
    /** Screen layer for marching ants and the selection preview. */
    selectionCtx: CanvasRenderingContext2D;
    /** Sampling-area highlight; drawn only by the sampling brush itself. */
    samplingCtx: CanvasRenderingContext2D;
    screenCtx: CanvasRenderingContext2D | null;
    canvasWidth: number;
    canvasHeight: number;
    canvasApi: CanvasApi | undefined;
    activeLayerCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    /** Document or active layer per Sample All Layers; tools must sample only through this. */
    sampleCtx: () => CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    /** Recomposites the `markDirty` regions, or everything if none were marked. */
    compositeToMain: (() => void) | null;
    clipToSelection: (
        target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
    ) => boolean;
    docToScreen: (x: number, y: number) => { sx: number; sy: number };
    screenToDoc: (x: number, y: number) => Point;
    /**
     * Marks a region of the active layer as changed; history diffs the union of marks. A mark must
     * precede the edit (the "before" side is captured at the first mark) and cover all of it.
     */
    markDirty: (rect: PixelRect, surface?: StrokeSurface) => void;
    /** Shows the running stroke via the composite instead of the overlay; `null` ends it. */
    setLiveStroke: (spec: StrokeSpec | null) => void;
    /** `null` when quick mask is off. `markDirty(…, 'quickMask')` redraws the film only. */
    quickMaskCtx: OffscreenCanvasRenderingContext2D | null;
    /** Turns the quick mask into a selection and closes the history step. */
    commitQuickMask: (action: string) => void;
}

/** Work budget per stroke in dab pixels; capping cost, not dab count, keeps thin strokes solid. */
const MAX_STROKE_WORK = 250_000;

/** Guards against a zero spacing. */
const MAX_STROKE_STEPS = 4_000;

/** A pen reports near-zero pressure on touch-down. */
const MIN_PRESSURE_SCALE = 0.05;

let ceilingCanvas: OffscreenCanvas | null = null;
registerScratch(() => (ceilingCanvas = null));

/** Zero-ceiling (black) opacity map; one canvas shared by all tools. */
function ceilingMap(width: number, height: number): OffscreenCanvasRenderingContext2D | null {
    if (!ceilingCanvas || ceilingCanvas.width !== width || ceilingCanvas.height !== height) {
        ceilingCanvas = new OffscreenCanvas(width, height);
    }
    const map = ceilingCanvas.getContext('2d');
    if (!map) return null;
    map.save();
    map.globalCompositeOperation = 'copy';
    map.fillStyle = '#000000';
    map.fillRect(0, 0, width, height);
    map.restore();
    return map;
}

export function strokeSteps(dist: number, spacing: number): number {
    const step = Math.max(1, spacing);
    const needed = Math.max(1, Math.ceil(dist / step));
    const affordable = Math.max(1, Math.floor(MAX_STROKE_WORK / (step * step)));
    return Math.min(needed, affordable, MAX_STROKE_STEPS);
}

/** Dab centers of a brush of `size` from `from`, excluded, to `to`, included. */
export function eachStrokePoint(
    from: Point,
    to: Point,
    size: number,
    visit: (point: Point) => void
): void {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const steps = strokeSteps(Math.hypot(dx, dy), size / 8);
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        visit({ x: from.x + dx * t, y: from.y + dy * t });
    }
}

/** Shape of one brush dab. */
export interface DabShape {
    /** Major-axis radius in document pixels. */
    radius: number;
    /** Roundness in percent; 100 is a circle. */
    roundness: number;
    /** Major-axis rotation in degrees. */
    angle: number;
    /** Fraction of the radius at which paint stays fully opaque. */
    hardness: number;
}

/** Falloff stops of the soft edge; fewer show banding on large brushes. */
const SOFT_EDGE_STOPS = 8;

function rgbChannels(color: string): string {
    if (color.startsWith('#')) {
        const { r, g, b } = hexToRgb(color);
        return `${r},${g},${b}`;
    }
    const channels = color.match(/[\d.]+/g);
    return channels && channels.length >= 3 ? channels.slice(0, 3).join(',') : '0,0,0';
}

/**
 * Raised-cosine falloff, whose smooth ends avoid rings where dabs overlap. Fades the alpha of the
 * same color; fading to transparent black would leave a dark fringe.
 */
function softDabGradient(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    radius: number,
    hardness: number,
    color: string
): CanvasGradient {
    const gradient = target.createRadialGradient(0, 0, 0, 0, 0, radius);
    const core = Math.min(1, Math.max(0, hardness / 100));
    const rgb = rgbChannels(color);
    gradient.addColorStop(0, `rgba(${rgb},1)`);
    for (let i = 0; i <= SOFT_EDGE_STOPS; i++) {
        const u = i / SOFT_EDGE_STOPS;
        const alpha = 0.5 * (1 + Math.cos(Math.PI * u));
        gradient.addColorStop(core + (1 - core) * u, `rgba(${rgb},${alpha.toFixed(4)})`);
    }
    return gradient;
}

/** The ellipse is a scaled circle, so the soft edge stays correct for a squashed, rotated brush. */
export function stampDab(
    target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    shape: DabShape,
    color: string
): void {
    if (shape.radius <= 0) return;
    const squeeze = Math.max(0.01, Math.min(1, shape.roundness / 100));

    target.save();
    target.translate(x, y);
    target.rotate((shape.angle * Math.PI) / 180);
    target.scale(1, squeeze);

    if (shape.hardness < 100) {
        target.fillStyle = softDabGradient(target, shape.radius, shape.hardness, color);
    } else {
        target.fillStyle = color;
    }

    target.beginPath();
    target.arc(0, 0, shape.radius, 0, Math.PI * 2);
    target.fill();
    target.restore();
}

export abstract class BaseTool {
    abstract readonly type: ToolType;

    /** Bounds of what the stroke drew; `null` makes the history step capture the whole layer. */
    private strokeBounds: { minX: number; minY: number; maxX: number; maxY: number } | null = null;
    private strokeBoundsKnown = true;

    /** Stroke shown through the composite; each `damage` composites the touched area at once. */
    private live: { ctx: ToolContext; spec: StrokeSpec } | null = null;

    protected damage(x: number, y: number, width: number, height: number): void {
        if (this.live) {
            const { ctx, spec } = this.live;
            const left = Math.floor(x) - 1;
            const top = Math.floor(y) - 1;
            ctx.markDirty(
                {
                    x: left,
                    y: top,
                    width: Math.ceil(x + width) + 1 - left,
                    height: Math.ceil(y + height) + 1 - top
                },
                spec.surface
            );
            if (spec.surface !== 'quickMask') ctx.compositeToMain?.();
        }
        if (!this.strokeBoundsKnown) return;
        const minX = x;
        const minY = y;
        const maxX = x + width;
        const maxY = y + height;
        this.strokeBounds = this.strokeBounds
            ? {
                  minX: Math.min(this.strokeBounds.minX, minX),
                  minY: Math.min(this.strokeBounds.minY, minY),
                  maxX: Math.max(this.strokeBounds.maxX, maxX),
                  maxY: Math.max(this.strokeBounds.maxY, maxY)
              }
            : { minX, minY, maxX, maxY };
    }

    /** Gives up bounds tracking; the history step captures the whole layer. */
    protected damageUnknown(): void {
        if (this.live) {
            const { ctx, spec } = this.live;
            ctx.markDirty(
                { x: 0, y: 0, width: ctx.canvasWidth, height: ctx.canvasHeight },
                spec.surface
            );
            if (spec.surface !== 'quickMask') ctx.compositeToMain?.();
        }
        this.strokeBoundsKnown = false;
        this.strokeBounds = null;
    }

    protected resetDamage(): void {
        this.strokeBounds = null;
        this.strokeBoundsKnown = true;
    }

    /** Padded for antialiasing; the whole canvas if unknown. */
    protected strokeRect(ctx: ToolContext): PixelRect {
        return (
            this.strokeDamage() ?? { x: 0, y: 0, width: ctx.canvasWidth, height: ctx.canvasHeight }
        );
    }

    /** Padded for antialiasing; `null` if the stroke reported none. */
    protected strokeDamage(): PixelRect | null {
        const bounds = this.strokeBounds;
        if (!bounds) return null;
        const x = Math.floor(bounds.minX) - 1;
        const y = Math.floor(bounds.minY) - 1;
        return {
            x,
            y,
            width: Math.ceil(bounds.maxX) + 1 - x,
            height: Math.ceil(bounds.maxY) + 1 - y
        };
    }

    protected get options(): ToolOptions {
        return designerStore.state.toolOptions;
    }

    /** Seamless tiling adds whole-document shifts of `rect` that still reach the canvas. */
    protected wrapShifts(rect: PixelRect, ctx: ToolContext): Point[] {
        if (!designerStore.state.wrapAround) return [{ x: 0, y: 0 }];
        return wrapShifts(rect, ctx.canvasWidth, ctx.canvasHeight);
    }

    /** Tools must read dab parameters through the methods below so the Brush panel applies. */
    private get dynamics(): CompiledDynamics {
        return compileDynamics(this.options.brushDynamics);
    }

    private dynamicsSeed = 0;

    private get dynamicsFrame(): DynamicsFrame {
        return { zoom: designerStore.state.zoom, seed: this.dynamicsSeed };
    }

    protected brushRadius(sample: SensorSample): number {
        const factor = this.dynamics.factor('size', sample, this.dynamicsFrame);
        return (this.options.size * Math.max(MIN_PRESSURE_SCALE, factor)) / 2;
    }

    /** Largest dab radius along a segment, for marking the touched area. */
    protected brushRadiusBound(from: SensorSample, to: SensorSample): number {
        const factor = this.dynamics.bound('size', from, to);
        return (this.options.size * Math.max(MIN_PRESSURE_SCALE, factor)) / 2;
    }

    protected dabFlow(sample: SensorSample): number {
        return this.dynamics.factor('flow', sample, this.dynamicsFrame);
    }

    /** For tools that recompute pixels and have no stroke ceiling: the strength of each dab. */
    protected dabOpacity(sample: SensorSample): number {
        return this.strokeOpacity * this.dynamics.factor('opacity', sample, this.dynamicsFrame);
    }

    /** Stamps the dab ceiling when dynamics vary opacity; `lighten` stops overlaps accumulating. */
    protected stampCeiling(
        ctx: ToolContext,
        sample: SensorSample,
        stamp: (target: OffscreenCanvasRenderingContext2D, color: string) => void
    ): void {
        const live = this.live;
        if (!live || !this.dynamics.affects('opacity')) return;
        let map = live.spec.opacityMap;
        if (!map) {
            map = ceilingMap(ctx.canvasWidth, ctx.canvasHeight) ?? undefined;
            if (!map) return;
            live.spec = { ...live.spec, opacityMap: map };
            ctx.setLiveStroke(live.spec);
        }
        const level = Math.round(255 * this.dynamics.factor('opacity', sample, this.dynamicsFrame))
            .toString(16)
            .padStart(2, '0');
        map.save();
        map.globalCompositeOperation = 'lighten';
        stamp(map, `#${level}${level}${level}`);
        map.restore();
    }

    protected brushShape(sample: SensorSample, hardness = this.options.hardness): DabShape {
        const frame = this.dynamicsFrame;
        const dynamics = this.dynamics;
        return {
            radius: this.brushRadius(sample),
            roundness: this.options.brushRoundness * dynamics.factor('roundness', sample, frame),
            angle: this.options.brushAngle + dynamics.turn(sample, frame),
            hardness: hardness * dynamics.factor('hardness', sample, frame)
        };
    }

    protected brushScatter(sample: SensorSample): number {
        const factor = this.dynamics.factor('scatter', sample, this.dynamicsFrame);
        return ((this.options.size * this.options.brushScatter) / 100) * factor;
    }

    /** The square root of the random radius spreads dabs evenly over the disc. */
    protected scatteredPoint(dab: Dab): { x: number; y: number } {
        const scatter = this.brushScatter(dab);
        if (scatter <= 0) return { x: dab.x, y: dab.y };
        const away = Math.random() * Math.PI * 2;
        const distance = Math.sqrt(Math.random()) * scatter;
        return { x: dab.x + Math.cos(away) * distance, y: dab.y + Math.sin(away) * distance };
    }

    protected brushScatterBound(from: SensorSample, to: SensorSample): number {
        const factor = this.dynamics.bound('scatter', from, to);
        return ((this.options.size * this.options.brushScatter) / 100) * factor;
    }

    /** Options are shared, so a hidden value left over from another tool must not apply. */
    protected exposes(option: ToolOptionId): boolean {
        return TOOL_OPTIONS[this.type].includes(option);
    }

    protected get strokeOpacity(): number {
        return this.exposes('opacity') ? this.options.opacity / 100 : 1;
    }

    protected dabAlpha(sample: SensorSample): number {
        const flow = this.exposes('flow') ? this.options.flow / 100 : 1;
        return flow * this.dabFlow(sample);
    }

    protected get store() {
        return designerStore;
    }

    protected get isPositionLocked(): boolean {
        const layer = designerStore.getActiveLayer();
        return !!(layer?.locked || layer?.lockPosition);
    }

    protected get isLayerLocked(): boolean {
        const layer = designerStore.getActiveLayer();
        return layer?.locked ?? false;
    }

    protected get quickMaskActive(): boolean {
        return designerStore.state.quickMask;
    }

    protected get isMaskActive(): boolean {
        return designerStore.targetsMask(designerStore.getActiveLayer());
    }

    protected maskLevel(): number {
        return maskLevelOf(designerStore.state.foregroundColor);
    }

    protected resolveSelectionMode(event?: MouseEvent | null): SelectionMode {
        return selectionModeForKeys(event, this.options.selectionMode);
    }

    /** Combines per mode and commits; the single entry point for selection tools. */
    protected applySelection(
        next: SelectionData | null,
        mode: SelectionMode,
        ctx: ToolContext,
        action: string
    ): void {
        this.commitSelection(
            combineSelection(
                designerStore.state.selection,
                next,
                mode,
                ctx.canvasWidth,
                ctx.canvasHeight
            ),
            action,
            ctx
        );
        designerStore.setSelecting(false);
    }

    protected commitSelection(
        next: SelectionData | null,
        action: string,
        ctx: ToolContext,
        merge?: string
    ): void {
        if (ctx.canvasApi) ctx.canvasApi.commitSelection(next, action, merge);
        else designerStore.setSelection(next);
    }

    /** `false` if the layer is locked. Clears the overlay so a stale cursor is not baked in. */
    protected beginStroke(_point: BrushPoint, ctx: ToolContext): boolean {
        if (this.strokeSurface !== 'quickMask' && this.isLayerLocked) return false;
        this.clearOverlay(ctx);
        this.resetDamage();
        if (this.dynamics.usesRandom) this.dynamicsSeed = Math.floor(Math.random() * 2 ** 32);
        designerStore.startDrawing();
        const spec = this.livePreview ? this.strokeSpec(ctx) : null;
        if (spec) {
            this.live = { ctx, spec };
            ctx.setLiveStroke(spec);
        }
        return true;
    }

    /** `destination-out` for erasers, `color` for color replace. */
    protected strokeComposite(): StrokeComposite {
        return 'source-over';
    }

    /** `null` when the level is carried in the stroke alpha. */
    protected strokeMaskLevel(): number | null {
        return this.maskLevel();
    }

    /** The stroke adds no pixels where the layer is transparent. */
    protected get keepsAlpha(): boolean {
        return false;
    }

    /** Pixel brushes already hold the finished result on the overlay and opt out. */
    protected get livePreview(): boolean {
        return true;
    }

    protected get strokeSurface(): StrokeSurface {
        if (this.live) return this.live.spec.surface;
        if (!this.paintsOnMask) return 'image';
        if (this.quickMaskActive) return 'quickMask';
        return this.isMaskActive ? 'mask' : 'image';
    }

    private strokeTarget(
        ctx: ToolContext,
        surface: StrokeSurface
    ): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
        if (surface === 'image') return ctx.activeLayerCtx;
        if (surface === 'quickMask') return ctx.quickMaskCtx;
        return designerStore.getActiveLayer()?.mask?.getContext('2d') ?? null;
    }

    private strokeSpec(ctx: ToolContext): StrokeSpec | null {
        const surface = this.strokeSurface;
        if (!this.strokeTarget(ctx, surface)) return null;
        return strokeSpecFor(designerStore.getActiveLayer(), surface, {
            composite: this.strokeComposite(),
            maskLevel: this.strokeMaskLevel(),
            opacity: this.strokeOpacity,
            selection: designerStore.state.selection,
            keepAlpha: this.keepsAlpha,
            restore: this.strokeRestore() ?? undefined
        });
    }

    /** `null` when the stroke lays paint instead of restoring pixels. */
    protected strokeRestore(): CanvasImageSource | null {
        return null;
    }

    /** Only brush, pencil and eraser paint the layer mask. */
    protected get paintsOnMask(): boolean {
        return false;
    }

    /** Uses the same `paintStroke` as the live view, so preview and result match. */
    protected commitStroke(ctx: ToolContext, action: string): void {
        const spec = this.live?.spec ?? this.strokeSpec(ctx);
        this.live = null;
        ctx.setLiveStroke(null);
        designerStore.endDrawing();

        const target = spec ? this.strokeTarget(ctx, spec.surface) : null;
        if (!spec || !target) {
            this.clearOverlay(ctx);
            ctx.compositeToMain?.();
            return;
        }

        const rect = this.strokeRect(ctx);
        if (spec.surface === 'quickMask') {
            paintStroke(
                target,
                ctx.overlayCtx.canvas,
                spec,
                ctx.canvasWidth,
                ctx.canvasHeight,
                rect
            );
            this.clearOverlay(ctx);
            ctx.commitQuickMask(action);
            return;
        }
        ctx.markDirty(rect, spec.surface);
        paintStroke(target, ctx.overlayCtx.canvas, spec, ctx.canvasWidth, ctx.canvasHeight, rect);

        this.clearOverlay(ctx);
        ctx.compositeToMain?.();
        ctx.canvasApi?.saveHistoryState(action);
    }

    /** Erases laid dabs without closing the stroke. */
    protected restartStroke(ctx: ToolContext): void {
        const rect = this.strokeRect(ctx);
        this.clearOverlay(ctx);
        this.walker.reset();
        if (this.live?.spec.opacityMap) {
            ceilingMap(ctx.canvasWidth, ctx.canvasHeight);
        }
        if (this.live) {
            ctx.markDirty(rect, this.live.spec.surface);
            ctx.compositeToMain?.();
        }
    }

    /** Drops the stroke unrecorded. */
    protected abandonStroke(ctx: ToolContext): void {
        if (this.live) {
            this.live = null;
            ctx.setLiveStroke(null);
            ctx.compositeToMain?.();
        }
    }

    /** For strokes written straight into the layer. */
    protected finishDirectStroke(ctx: ToolContext, action: string, changed = true): void {
        designerStore.endDrawing();
        this.clearOverlay(ctx);
        if (!changed) return;
        ctx.compositeToMain?.();
        ctx.canvasApi?.saveHistoryState(action);
    }

    protected readonly walker = new DabWalker();

    /** Scales with the current diameter, not the nominal size, so light pressure leaves no dots. */
    protected dabSpacing(sample: SensorSample): number {
        return Math.max(1, this.brushRadius(sample) * 0.25);
    }

    protected paintRoundStroke(
        ctx: ToolContext,
        point: BrushPoint,
        color: string,
        start: boolean
    ): void {
        const overlay = ctx.overlayCtx;
        const hardness = this.exposes('hardness') ? this.options.hardness : 100;
        const emit = (dab: Dab) => {
            const radius = this.brushRadius(dab);
            const box = {
                x: dab.x - radius,
                y: dab.y - radius,
                width: radius * 2,
                height: radius * 2
            };
            const shape = { radius, roundness: 100, angle: 0, hardness };
            const shifts = this.wrapShifts(box, ctx);
            overlay.save();
            overlay.globalCompositeOperation = 'source-over';
            overlay.globalAlpha = this.dabAlpha(dab);
            for (const shift of shifts) {
                this.damage(box.x + shift.x, box.y + shift.y, box.width, box.height);
                stampDab(overlay, dab.x + shift.x, dab.y + shift.y, shape, color);
            }
            overlay.restore();
            this.stampCeiling(ctx, dab, (map, level) => {
                for (const shift of shifts) {
                    stampDab(map, dab.x + shift.x, dab.y + shift.y, shape, level);
                }
            });
        };
        const spacing = (dab: Dab) => this.dabSpacing(dab);
        if (start) this.walker.begin(point, spacing, emit);
        else this.walker.walk(point, spacing, emit);
    }

    protected clearOverlay(ctx: ToolContext): void {
        const target = ctx.overlayCtx;
        target.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        target.globalAlpha = 1;
        target.globalCompositeOperation = 'source-over';
        target.setLineDash([]);
        target.lineDashOffset = 0;
    }

    /** The active layer, not the flattened document, so other layers are not baked in. */
    protected sourceContext(
        ctx: ToolContext
    ): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
        return ctx.activeLayerCtx ?? ctx.mainCtx;
    }

    /** Also called on zoom and pan, so it may use only tool fields. */
    drawChrome(_ctx: ToolContext): void {}

    cursorSource(_point: Point): Point | null {
        return null;
    }

    cursorSample(_ctx: ToolContext): CanvasImageSource | null {
        return null;
    }

    /** For the Info panel. */
    measure(): ToolMeasure | null {
        return null;
    }

    /** Hides the brush ring while the tool shows its own frame. */
    hidesBrushCursor(): boolean {
        return false;
    }

    getCursor(): string {
        return 'crosshair';
    }

    /** Scrolls at the window edge with no button held, for tools trailing a line between clicks. */
    autoScrollsOnHover(): boolean {
        return false;
    }

    /** Held Alt is part of a started gesture, so Space with Alt does not switch to pan. */
    holdsAlt(): boolean {
        return false;
    }

    onMouseDown(_point: BrushPoint, _ctx: ToolContext, _event: MouseEvent): void {}
    onMouseMove(_point: BrushPoint, _ctx: ToolContext, _event: MouseEvent): void {}
    onMouseUp(_point: BrushPoint, _ctx: ToolContext, _event: MouseEvent): void {}
    onDblClick(_point: BrushPoint, _ctx: ToolContext, _event: MouseEvent): void {}
    /** Runs before global shortcuts; `true` means the tool consumed the key. */
    onKeyDown(_event: KeyboardEvent, _ctx: ToolContext): boolean {
        return false;
    }
    /** Delivered regardless of focus so a missed release cannot leave a hold mode stuck. */
    onKeyUp(_event: KeyboardEvent, _ctx: ToolContext): boolean {
        return false;
    }
    /** Held keys count as released; the canvas already ended presses via [`BaseTool.onMouseUp`]. */
    onFocusLost(_ctx: ToolContext): void {}
    onHover(_point: BrushPoint, _ctx: ToolContext, _event: MouseEvent): void {}
    onWheel(_event: WheelEvent, _ctx: ToolContext): boolean {
        return false;
    }

    /** Called on any tool option change, not only the tool's own. */
    onOptionsChange(_ctx: ToolContext): void {}

    /** Applies a pending edit so that the layers can be read for a file. */
    async settle(_ctx: ToolContext): Promise<void> {}

    /** Layer pixels are lifted into the tool, so the layers are incomplete until it is done. */
    holdsLayerPixels(): boolean {
        return false;
    }

    /** A press edits the layer's own pixels and not a mask, so the layer must be raster. */
    editsLayerPixels(): boolean {
        return this.strokeSurface === 'image';
    }

    /** Close pending edits here: history travel replaces layer pixels. */
    beforeHistoryTravel(_ctx: ToolContext): void {}

    /** Runs before history switches layers, while edits to the old one can still be recorded. */
    onActiveLayerChange(_ctx: ToolContext): void {}

    onActivate(_ctx: ToolContext): void {}
    onDeactivate(ctx: ToolContext): void {
        this.abandonStroke(ctx);
        this.walker.reset();
        ctx.overlayCtx.clearRect(0, 0, ctx.canvasWidth, ctx.canvasHeight);
        clearScreenLayer(ctx.chromeCtx);
    }
}
