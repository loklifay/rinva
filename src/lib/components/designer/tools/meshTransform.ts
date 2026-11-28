import type {
    PixelRect,
    Point,
    PuppetDensity,
    ToolOptions,
    TransformMode
} from '#lib/types/designer.js';
import type { PixelBuffer } from '../quadWarp';
import {
    GridSampler,
    buildLattice,
    isGridAtRest,
    latticeBounds,
    latticeCoverage,
    renderLattice,
    restGrid,
    restNode,
    type WarpGrid
} from '../meshWarp';
import { PuppetMesh, occupiedCells } from '../puppetWarp';

export type MeshKind = 'warp' | 'puppet';

/** Frame mode that warps with a mesh; `null` for the four-corner mode. */
export function meshKindOf(mode: TransformMode): MeshKind | null {
    return mode === 'warp' || mode === 'puppet' ? mode : null;
}

/** Maximum grid warp cells per side, the limit of the options bar field. */
export const WARP_MAX_CELLS = 10;

function cellCount(value: number): number {
    return Math.min(WARP_MAX_CELLS, Math.max(1, Math.round(value)));
}

/** Cells along the long side of a puppet mesh. */
const PUPPET_CELLS: Record<PuppetDensity, number> = { fewer: 16, normal: 32, more: 64 };

/** Smallest puppet mesh cell, so a tiny layer is not subdivided into dust. */
const PUPPET_MIN_CELL = 4;

/** At this lattice step piecewise-linear is indistinguishable from smooth. */
const LATTICE_STEP = 8;

/** Preview budget; a downscaled copy keeps per-move recomputation fast on large layers. */
const PREVIEW_PIXELS = 1_000_000;

/** Puppet solver steps per drag movement and after release. */
const DRAG_ITERATIONS = 4;
const SETTLE_ITERATIONS = 40;

const NODE_SIZE = 8;
const NODE_HIT = 10;
const PIN_RADIUS = 5;
/** Mesh curve segments per cell. */
const CURVE_SEGMENTS = 12;

const FRAME_COLOR = 'rgba(0, 150, 255, 0.9)';
const MESH_COLOR = 'rgba(128, 128, 128, 0.7)';
const PIN_STROKE = 'rgba(0, 0, 0, 0.8)';

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Region pixels at `scaleX × scaleY` relative to the document. */
interface ScaledBuffer {
    buffer: PixelBuffer;
    scaleX: number;
    scaleY: number;
}

function readPixels(
    canvas: OffscreenCanvas,
    x: number,
    y: number,
    width: number,
    height: number
): PixelBuffer | null {
    const image = canvas.getContext('2d')?.getImageData(x, y, width, height);
    return image ? { data: image.data, width, height } : null;
}

function bufferToCanvas(data: Uint8ClampedArray, width: number, height: number) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const image = ctx.createImageData(width, height);
    image.data.set(data);
    ctx.putImageData(image, 0, 0);
    return canvas;
}

function intersect(rect: PixelRect, left: number, top: number, right: number, bottom: number) {
    const x = Math.max(rect.x, left);
    const y = Math.max(rect.y, top);
    const width = Math.min(rect.x + rect.width, right) - x;
    const height = Math.min(rect.y + rect.height, bottom) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Grid and puppet warp share one node mesh and one smooth mapping ([`GridSampler`]); [`PuppetMesh`]
 * places the nodes from pins. Coordinates are in region pixels from its top-left corner.
 */
export class MeshSession {
    readonly kind: MeshKind;
    /** In document coordinates. */
    readonly domain: PixelRect;
    private readonly content: OffscreenCanvas;
    private readonly source: PixelBuffer;
    /** The warp is not rasterized beyond the canvas edge. */
    private readonly canvasSize: { width: number; height: number };
    private grid: WarpGrid;
    private puppet: PuppetMesh | null = null;
    private readonly preview: ScaledBuffer;
    private previewCoverage: Uint8Array | null = null;
    private previewImage: { canvas: OffscreenCanvas; rect: PixelRect } | null = null;
    private sampler: GridSampler | null = null;
    private density: PuppetDensity;
    private drag: { index: number; offset: Point } | null = null;
    private selected: number | null = null;
    private hovered: number | null = null;

    private constructor(
        kind: MeshKind,
        domain: PixelRect,
        content: OffscreenCanvas,
        pixels: { source: PixelBuffer; preview: ScaledBuffer },
        options: ToolOptions,
        canvasSize: { width: number; height: number }
    ) {
        this.kind = kind;
        this.domain = domain;
        this.content = content;
        this.source = pixels.source;
        this.preview = pixels.preview;
        this.canvasSize = canvasSize;
        this.density = options.puppetDensity;
        this.grid = restGrid(
            cellCount(options.warpColumns),
            cellCount(options.warpRows),
            domain.width,
            domain.height
        );
        if (kind === 'puppet') this.rebuildPuppet([]);
    }

    /** `content` sits at `origin` in the document; `null` if its pixels cannot be read. */
    static create(
        kind: MeshKind,
        content: OffscreenCanvas,
        origin: Point,
        domain: PixelRect,
        options: ToolOptions,
        canvasSize: { width: number; height: number }
    ): MeshSession | null {
        const left = domain.x - origin.x;
        const top = domain.y - origin.y;
        const source = readPixels(content, left, top, domain.width, domain.height);
        if (!source) return null;
        const scale = Math.sqrt(PREVIEW_PIXELS / (domain.width * domain.height));
        let preview: ScaledBuffer = { buffer: source, scaleX: 1, scaleY: 1 };
        if (scale < 1) {
            const width = Math.max(1, Math.round(domain.width * scale));
            const height = Math.max(1, Math.round(domain.height * scale));
            const small = new OffscreenCanvas(width, height);
            const ctx = small.getContext('2d');
            if (ctx) {
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(content, left, top, domain.width, domain.height, 0, 0, width, height);
            }
            const buffer = ctx && readPixels(small, 0, 0, width, height);
            if (buffer) {
                preview = {
                    buffer,
                    scaleX: width / domain.width,
                    scaleY: height / domain.height
                };
            }
        }
        return new MeshSession(kind, domain, content, { source, preview }, options, canvasSize);
    }

    /** An untouched mesh writes no history step. */
    get changed(): boolean {
        return !isGridAtRest(this.grid);
    }

    private invalidate(): void {
        this.previewImage = null;
        this.sampler = null;
    }

    private gridSampler(): GridSampler {
        this.sampler ??= new GridSampler(this.grid);
        return this.sampler;
    }

    /** Pins keep rest position and target, so the shape holds; a pin over no cell drops. */
    private rebuildPuppet(pins: { source: Point; target: Point }[]): void {
        const { width, height } = this.domain;
        const cell = Math.max(
            PUPPET_MIN_CELL,
            Math.max(width, height) / PUPPET_CELLS[this.density]
        );
        const columns = Math.max(1, Math.round(width / cell));
        const rows = Math.max(1, Math.round(height / cell));
        const puppet = new PuppetMesh(
            columns,
            rows,
            width,
            height,
            occupiedCells(this.source, columns, rows)
        );
        puppet.restorePins(pins);
        puppet.solve(SETTLE_ITERATIONS);
        this.puppet = puppet;
        this.grid = puppet.grid;
        this.drag = null;
        this.selected = null;
        this.hovered = null;
        this.invalidate();
    }

    syncOptions(options: ToolOptions): void {
        if (this.kind === 'warp') {
            const columns = cellCount(options.warpColumns);
            const rows = cellCount(options.warpRows);
            if (columns === this.grid.columns && rows === this.grid.rows) return;
            const sampler = this.gridSampler();
            const next = restGrid(columns, rows, this.domain.width, this.domain.height);
            for (let index = 0; index < next.nodes.length / 2; index++) {
                const rest = restNode(next, index);
                sampler.mapInto(rest.x, rest.y, next.nodes, index * 2);
            }
            this.grid = next;
            this.drag = null;
            this.selected = null;
            this.hovered = null;
            this.invalidate();
            return;
        }
        if (options.puppetDensity === this.density || !this.puppet) return;
        const puppet = this.puppet;
        this.density = options.puppetDensity;
        this.rebuildPuppet(
            puppet.pins.map((pin) => ({ source: puppet.pinRest(pin), target: pin.target }))
        );
    }

    private local(point: Point): Point {
        return { x: point.x - this.domain.x, y: point.y - this.domain.y };
    }

    private handles(): Point[] {
        const puppet = this.puppet;
        if (puppet) return puppet.pins.map((pin) => pin.target);
        const handles: Point[] = [];
        for (let index = 0; index < this.grid.nodes.length / 2; index++) {
            handles.push({ x: this.grid.nodes[index * 2], y: this.grid.nodes[index * 2 + 1] });
        }
        return handles;
    }

    private hitTest(point: Point, zoom: number): number | null {
        const local = this.local(point);
        const reach = NODE_HIT / zoom;
        let best: number | null = null;
        let bestDistance = reach;
        for (const [index, handle] of this.handles().entries()) {
            const distance = Math.hypot(handle.x - local.x, handle.y - local.y);
            if (distance <= bestDistance) {
                best = index;
                bestDistance = distance;
            }
        }
        return best;
    }

    hover(point: Point, zoom: number): void {
        this.hovered = this.hitTest(point, zoom);
    }

    get cursor(): string {
        if (this.drag || this.hovered !== null) return 'move';
        return this.kind === 'puppet' ? 'crosshair' : 'default';
    }

    /** Puppet mode: a click away from pins places one; Alt removes the pin underneath. */
    press(point: Point, removing: boolean, zoom: number): void {
        const hit = this.hitTest(point, zoom);
        const puppet = this.puppet;
        if (puppet && removing) {
            if (hit === null) return;
            puppet.removePin(hit);
            this.selected = null;
            this.hovered = null;
            this.invalidate();
            return;
        }
        let index = hit;
        if (index === null && puppet) index = puppet.addPin(this.local(point));
        if (index === null) return;
        const handle = this.handles()[index];
        const local = this.local(point);
        this.drag = { index, offset: { x: handle.x - local.x, y: handle.y - local.y } };
        this.selected = index;
    }

    dragTo(point: Point): boolean {
        const drag = this.drag;
        if (!drag) return false;
        const local = this.local(point);
        this.moveHandle(drag.index, local.x + drag.offset.x, local.y + drag.offset.y);
        return true;
    }

    release(): void {
        if (this.drag && this.puppet) {
            this.puppet.solve(SETTLE_ITERATIONS);
            this.invalidate();
        }
        this.drag = null;
    }

    private moveHandle(index: number, x: number, y: number): void {
        const puppet = this.puppet;
        if (puppet) {
            puppet.pins[index].target = { x, y };
            puppet.solve(this.drag ? DRAG_ITERATIONS : SETTLE_ITERATIONS);
        } else {
            this.grid.nodes[index * 2] = x;
            this.grid.nodes[index * 2 + 1] = y;
        }
        this.invalidate();
    }

    nudge(step: Point): boolean {
        const index = this.selected;
        if (index === null || this.drag) return false;
        const handle = this.handles()[index];
        if (!handle) return false;
        this.moveHandle(index, handle.x + step.x, handle.y + step.y);
        return true;
    }

    removeSelected(): boolean {
        const puppet = this.puppet;
        if (!puppet || this.selected === null || this.drag) return false;
        puppet.removePin(this.selected);
        this.selected = null;
        this.hovered = null;
        this.invalidate();
        return true;
    }

    private render(
        buffer: PixelBuffer,
        scaleX: number,
        scaleY: number,
        coverage: Uint8Array | null
    ): { canvas: OffscreenCanvas; rect: PixelRect } | null {
        const { width: canvasWidth, height: canvasHeight } = this.canvasSize;
        const lattice = buildLattice(
            this.gridSampler(),
            buffer.width,
            buffer.height,
            scaleX,
            scaleY,
            LATTICE_STEP
        );
        const covered = coverage ?? latticeCoverage(buffer, lattice);
        const bounds = latticeBounds(lattice, covered);
        if (!bounds) return null;
        const rect = intersect(
            bounds,
            Math.floor(-this.domain.x * scaleX),
            Math.floor(-this.domain.y * scaleY),
            Math.ceil((canvasWidth - this.domain.x) * scaleX),
            Math.ceil((canvasHeight - this.domain.y) * scaleY)
        );
        if (!rect) return null;
        const out = new Uint8ClampedArray(rect.width * rect.height * 4);
        renderLattice(buffer, lattice, covered, rect, out);
        const canvas = bufferToCanvas(out, rect.width, rect.height);
        return canvas ? { canvas, rect } : null;
    }

    /** `source` is the lifted content itself or a selection mask of the same size. */
    paint(target: Context2D, source: OffscreenCanvas, origin: Point): void {
        const buffer =
            source === this.content
                ? this.source
                : readPixels(
                      source,
                      this.domain.x - origin.x,
                      this.domain.y - origin.y,
                      this.domain.width,
                      this.domain.height
                  );
        if (!buffer) return;
        const result = this.render(buffer, 1, 1, null);
        if (!result) return;
        target.drawImage(
            result.canvas,
            this.domain.x + result.rect.x,
            this.domain.y + result.rect.y
        );
    }

    drawChrome(overlay: CanvasRenderingContext2D, zoom: number, showMesh: boolean): void {
        this.drawPreview(overlay);
        overlay.save();
        overlay.translate(this.domain.x, this.domain.y);
        overlay.lineWidth = 1 / zoom;
        if (this.puppet) {
            if (showMesh) this.drawPuppetMesh(overlay);
            this.drawPins(overlay, zoom);
        } else {
            this.drawWarpGrid(overlay, zoom);
        }
        overlay.restore();
    }

    private drawPreview(overlay: CanvasRenderingContext2D): void {
        const { buffer, scaleX, scaleY } = this.preview;
        if (!this.previewImage) {
            if (!this.previewCoverage) {
                const lattice = buildLattice(
                    this.gridSampler(),
                    buffer.width,
                    buffer.height,
                    scaleX,
                    scaleY,
                    LATTICE_STEP
                );
                this.previewCoverage = latticeCoverage(buffer, lattice);
            }
            this.previewImage = this.render(buffer, scaleX, scaleY, this.previewCoverage);
        }
        const image = this.previewImage;
        if (!image) return;
        overlay.save();
        overlay.imageSmoothingEnabled = true;
        overlay.imageSmoothingQuality = 'high';
        overlay.drawImage(
            image.canvas,
            this.domain.x + image.rect.x / scaleX,
            this.domain.y + image.rect.y / scaleY,
            image.rect.width / scaleX,
            image.rect.height / scaleY
        );
        overlay.restore();
    }

    private drawWarpGrid(overlay: CanvasRenderingContext2D, zoom: number): void {
        const sampler = this.gridSampler();
        const { columns, rows } = this.grid;
        const { width, height } = this.domain;
        overlay.strokeStyle = FRAME_COLOR;
        overlay.beginPath();
        for (let row = 0; row <= rows; row++) {
            const y = (row / rows) * height;
            for (let step = 0; step <= columns * CURVE_SEGMENTS; step++) {
                const point = sampler.map((step / (columns * CURVE_SEGMENTS)) * width, y);
                if (step === 0) overlay.moveTo(point.x, point.y);
                else overlay.lineTo(point.x, point.y);
            }
        }
        for (let column = 0; column <= columns; column++) {
            const x = (column / columns) * width;
            for (let step = 0; step <= rows * CURVE_SEGMENTS; step++) {
                const point = sampler.map(x, (step / (rows * CURVE_SEGMENTS)) * height);
                if (step === 0) overlay.moveTo(point.x, point.y);
                else overlay.lineTo(point.x, point.y);
            }
        }
        overlay.stroke();

        const size = NODE_SIZE / zoom;
        for (const [index, node] of this.handles().entries()) {
            overlay.fillStyle = index === this.selected ? FRAME_COLOR : '#ffffff';
            overlay.fillRect(node.x - size / 2, node.y - size / 2, size, size);
            overlay.strokeRect(node.x - size / 2, node.y - size / 2, size, size);
        }
    }

    private drawPuppetMesh(overlay: CanvasRenderingContext2D): void {
        const puppet = this.puppet;
        if (!puppet) return;
        const { columns, rows, nodes } = this.grid;
        const stride = columns + 1;
        const line = (from: number, to: number) => {
            overlay.moveTo(nodes[from * 2], nodes[from * 2 + 1]);
            overlay.lineTo(nodes[to * 2], nodes[to * 2 + 1]);
        };
        overlay.strokeStyle = MESH_COLOR;
        overlay.beginPath();
        for (let row = 0; row < rows; row++) {
            for (let column = 0; column < columns; column++) {
                if (!puppet.isOccupied(column, row)) continue;
                const topLeft = row * stride + column;
                line(topLeft, topLeft + 1);
                line(topLeft, topLeft + stride);
                line(topLeft, topLeft + stride + 1);
                if (column === columns - 1 || !puppet.isOccupied(column + 1, row)) {
                    line(topLeft + 1, topLeft + stride + 1);
                }
                if (row === rows - 1 || !puppet.isOccupied(column, row + 1)) {
                    line(topLeft + stride, topLeft + stride + 1);
                }
            }
        }
        overlay.stroke();
    }

    private drawPins(overlay: CanvasRenderingContext2D, zoom: number): void {
        const radius = PIN_RADIUS / zoom;
        overlay.strokeStyle = PIN_STROKE;
        for (const [index, pin] of this.handles().entries()) {
            overlay.fillStyle = index === this.selected ? FRAME_COLOR : '#ffffff';
            overlay.beginPath();
            overlay.arc(pin.x, pin.y, radius, 0, Math.PI * 2);
            overlay.fill();
            overlay.stroke();
        }
    }
}
