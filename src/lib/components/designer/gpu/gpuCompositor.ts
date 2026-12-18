import { designerStore } from '#lib/stores/designer.svelte.js';
import type { BlendMode, Layer, LayerStyle, PixelRect } from '#lib/types/designer.js';
import {
    clipShapeFor,
    compositeBounds,
    compositeUnitsOnto,
    createCompositePool,
    documentSource,
    layerContentFor,
    layerMaskFor,
    pruneLayerCaches,
    styleContextFor,
    styledLayerFor,
    type CompositeDamage,
    type CompositeSource,
    type ForeignFrame
} from '../canvasCompositor';
import { maskDensity, maskFeather } from '../maskProperties';
import { smartFiltersSuspended } from '../smartObjects';
import {
    compositeUnits,
    compositeWithCheckpoints,
    correctionPlacement,
    idOf,
    isVisibleAdjustment,
    maskRole,
    renderTree,
    unitRun,
    type Checkpoint,
    type CompositeUnit,
    type UnitRun
} from '../compositePlan';
import { layerBounds } from '../layerBounds';
import { bodyIsPlain, hasStyle } from '../layerStyles';
import { contentRevision } from '../cloneLayers';
import { context2d } from '../canvas2d';
import { grownRect, intersectRect, unionRect } from '../pixelRect';
import { atOrigin, type PlacedPixels } from '../placedPixels';
import { isVectorLayer } from '../vectorLayers';
import { GpuDevice, type Sampled, type Surface, type Uniform } from './gpuDevice';
import { cameraRawOnGpu, surfaceBlurOnGpu } from './gpuFilters';
import { GpuMemoryError } from './gpuMemory';
import { placeStyle } from './gpuStyle';
import { PLANE_PROGRAMS } from './gpuStylePlanes';
import { correctionOnGpu, unitCpuReason, type CpuReason, type GpuCorrection } from './gpuSupport';
import { blendModeCode } from './shaders';

/** Accumulated composite: each pass writes a new surface that replaces the previous one. */
interface Accumulator {
    surface: Surface;
}

/**
 * Layer pixel or mask texture and the source it was uploaded from. The texture covers `rect` of
 * the document; source pixels outside it are transparent.
 */
interface LayerTexture {
    texture: WebGLTexture;
    image: CanvasImageSource | null;
    rect: PixelRect;
    /** Where the whole source lies in the document. */
    whole: PixelRect;
    revision: string;
}

/**
 * Extra growth beyond the touched area when a stroke leaves a texture; without it a stroke from
 * the edge of an empty layer would reallocate the texture every frame.
 */
const GROWTH_MARGIN = 256;

function contains(outer: PixelRect, inner: PixelRect): boolean {
    return (
        inner.x >= outer.x &&
        inner.y >= outer.y &&
        inner.x + inner.width <= outer.x + outer.width &&
        inner.y + inner.height <= outer.y + outer.height
    );
}

function sameRect(a: PixelRect, b: PixelRect): boolean {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isEmpty(rect: PixelRect): boolean {
    return rect.width <= 0 || rect.height <= 0;
}

const EMPTY: PixelRect = { x: 0, y: 0, width: 0, height: 0 };

function rectUniform(rect: PixelRect): Uniform {
    return { ivec4: [rect.x, rect.y, rect.width, rect.height] };
}

/** Whether the unit contains anything the GPU hands to the canvas; such units get a checkpoint. */
function needsCpu(unit: CompositeUnit): boolean {
    const run = unitRun(unit);
    if (!run) return false;
    if (unitCpuReason(run)) return true;
    return run.kind === 'group' && run.units.some(needsCpu);
}

/**
 * WebGL2 executor of the composite plan, for the screen only. A unit the GPU cannot do is
 * composited by the canvas over pixels read back and returned as a texture.
 */
export class GpuCompositor {
    readonly device: GpuDevice;
    /** Why the canvas composited something in the last frame. */
    cpuReasons = new Set<CpuReason>();
    private textures = new Map<string, LayerTexture>();
    private checkpoints: Checkpoint<Surface>[] = [];
    private cpuPool = createCompositePool();
    private result: Surface | null = null;
    private source: CompositeSource = documentSource;
    private damaged = new Set<string>();
    /** Upload raster layers by their bounds; set for good after the first memory shortage. */
    private trimAll = false;

    constructor(device: GpuDevice) {
        this.device = device;
        device.warm('style');
        for (const name of PLANE_PROGRAMS) device.warm(name);
    }

    /**
     * Composites on the GPU and presents the damaged area. Throws `GpuMemoryError` if the
     * document exceeds the video memory limit even with layers trimmed.
     */
    render(
        width: number,
        height: number,
        options: { damage?: CompositeDamage; editing?: string; source?: CompositeSource } = {}
    ): void {
        try {
            this.renderFrame(width, height, options);
        } catch (error) {
            if (!(error instanceof GpuMemoryError) || this.trimAll) throw error;
            this.trimAll = true;
            this.unload();
            this.renderFrame(width, height, { ...options, damage: undefined });
        }
    }

    private renderFrame(
        width: number,
        height: number,
        options: { damage?: CompositeDamage; editing?: string; source?: CompositeSource }
    ): void {
        const { device } = this;
        const state = designerStore.state;
        pruneLayerCaches(this.cpuPool, state.layers);
        device.memory.beginFrame();
        if (device.width !== width || device.height !== height) this.forget();
        device.resize(width, height);
        if (width === 0 || height === 0) return;

        this.source = options.source ?? documentSource;
        const damage = this.result ? (options.damage ?? null) : null;
        const bounds = compositeBounds(damage, width, height, this.source.scale);
        if (!bounds) return;
        const { area, out } = bounds;
        device.area = area;
        this.damaged = new Set(damage?.layerIds ?? []);
        this.cpuReasons = new Set();

        const root: Accumulator = { surface: device.acquire() };
        device.clear(root.surface);
        const units = compositeUnits(renderTree(state.layers, state.layerGroups));
        const previous = this.checkpoints;
        this.checkpoints = compositeWithCheckpoints(
            {
                units,
                context: `${idOf(this.source)}|${width}x${height}|${idOf(state.globalLight)}`,
                damage,
                out,
                editing: options.editing ?? null,
                inspected: null,
                costly: (unit) => isVisibleAdjustment(unit) || needsCpu(unit),
                revisionOf: contentRevision
            },
            previous,
            {
                restore: (surface) => this.copyInto(root, surface),
                run: (slice) => this.runUnits(slice, root),
                store: (kept, rect) => {
                    const surface = kept ?? device.acquire();
                    device.pass(
                        'copy',
                        surface,
                        {
                            source: { texture: root.surface.texture },
                            sourceRect: rectUniform(this.wholeRect())
                        },
                        rect ?? area
                    );
                    return surface;
                }
            }
        );
        const retained = new Set(this.checkpoints.map((checkpoint) => checkpoint.image));
        for (const checkpoint of previous) {
            if (!retained.has(checkpoint.image)) device.release(checkpoint.image);
        }

        const frame = this.result ?? device.acquire();
        device.pass(
            'copy',
            frame,
            {
                source: { texture: root.surface.texture },
                sourceRect: rectUniform(this.wholeRect())
            },
            out
        );
        device.release(root.surface);
        this.result = frame;
        device.pass(
            'present',
            null,
            { source: { texture: frame.texture }, height: { int: height } },
            out,
            true
        );
        this.evictTextures(state.layers);
    }

    /** Last composite downscaled to `width`×`height`; the navigator and histograms read this. */
    thumbnail(width: number, height: number): OffscreenCanvas | null {
        const { device } = this;
        if (!this.result || width <= 0 || height <= 0) return null;
        const canvas = new OffscreenCanvas(width, height);
        const ctx = context2d(canvas, { willReadFrequently: true });
        const rect = { x: 0, y: 0, width, height };
        const planes: Surface[] = [];
        const plane = () => {
            const surface = device.plane(width, height, device.gl.RGBA8);
            planes.push(surface);
            return surface;
        };
        try {
            const small = plane();
            device.pass(
                'downscale',
                small,
                {
                    source: { texture: this.result.texture },
                    ratio: { vec2: [device.width / width, device.height / height] },
                    sourceSize: { ivec2: [device.width, device.height] }
                },
                rect
            );
            device.download(small, ctx, rect, plane());
            return canvas;
        } finally {
            for (const surface of planes) device.discard(surface);
        }
    }

    /** Straight colour of a last-composite pixel, for the Info panel and hover eyedropper. */
    pixel(x: number, y: number): Uint8ClampedArray | null {
        return this.result
            ? this.device.readStraight(this.result, { x, y, width: 1, height: 1 })
            : null;
    }

    /** Premultiplied bytes of the last composite, for comparison with the canvas composite. */
    readResult(rect: PixelRect): Uint8Array | null {
        return this.result ? this.device.readPremultiplied(this.result, rect) : null;
    }

    /** Drops textures and checkpoints after the context is recreated or the document is resized. */
    forget(): void {
        for (const texture of this.textures.values()) this.device.deleteTexture(texture.texture);
        this.textures.clear();
        for (const checkpoint of this.checkpoints) this.device.release(checkpoint.image);
        this.checkpoints = [];
        if (this.result) this.device.release(this.result);
        this.result = null;
    }

    /** Frees every document-sized buffer and keeps the programs. The next render starts afresh. */
    unload(): void {
        this.forget();
        this.device.resize(0, 0);
        this.cpuPool = createCompositePool();
    }

    private wholeRect(): PixelRect {
        return { x: 0, y: 0, width: this.device.width, height: this.device.height };
    }

    private whole(surface: Surface): Sampled {
        return this.device.whole(surface);
    }

    private swap(into: Accumulator, next: Surface): void {
        this.device.release(into.surface);
        into.surface = next;
    }

    private copyInto(into: Accumulator, from: Surface): void {
        const next = this.device.acquire();
        this.device.pass('copy', next, {
            source: { texture: from.texture },
            sourceRect: rectUniform(this.wholeRect())
        });
        this.swap(into, next);
    }

    private blend(into: Accumulator, source: Sampled, opacity: number, mode: BlendMode): void {
        const next = this.device.acquire();
        this.device.pass('blend', next, {
            base: { texture: into.surface.texture },
            source: { texture: source.texture },
            sourceRect: rectUniform(source.rect),
            mode: { int: blendModeCode(mode) },
            opacity: { float: opacity / 100 }
        });
        this.swap(into, next);
    }

    /** New surface: `source` multiplied by the mask coverage. */
    private masked(source: Sampled, masks: Sampled[]): Surface {
        const next = this.device.acquire();
        this.device.pass('mask', next, {
            source: { texture: source.texture },
            sourceRect: rectUniform(source.rect),
            ...this.maskUniforms(masks, source)
        });
        return next;
    }

    private maskUniforms(masks: Sampled[], fallback: Sampled): Record<string, Uniform> {
        const [first = fallback, second = fallback] = masks;
        return {
            mask0: { texture: first.texture },
            mask0Rect: rectUniform(first.rect),
            mask1: { texture: second.texture },
            mask1Rect: rectUniform(second.rect),
            masks: { int: masks.length }
        };
    }

    /**
     * Layer pixel or mask texture, re-uploaded only when pixels change. If a document-sized
     * texture does not fit, it covers only the layer bounds and grows on edits outside them,
     * copying old content on the GPU since the stroke buffer is valid only in the composite area.
     */
    private sampled(layer: Layer, kind: 'image' | 'mask' | 'shown', placed: PlacedPixels): Sampled {
        const key = `${layer.id}:${kind}`;
        const { image } = placed;
        const whole = {
            x: placed.x,
            y: placed.y,
            width: (image as { width: number }).width,
            height: (image as { height: number }).height
        };
        const revision = [
            contentRevision(layer.id),
            idOf(layer.text),
            idOf(layer.shape),
            idOf(layer.smart),
            idOf(layer.clone),
            Number(smartFiltersSuspended(layer.id)),
            maskDensity(layer),
            maskFeather(layer)
        ].join(':');
        const cached = this.textures.get(key);
        const sameSource = cached !== undefined && sameRect(cached.whole, whole);
        let texture: LayerTexture;
        if (cached && sameSource && this.damaged.has(layer.id)) {
            texture = cached;
            const region = intersectRect(this.device.area, whole);
            if (region) {
                if (!contains(texture.rect, region)) texture = this.grow(key, texture, region);
                this.load(texture, image, region);
            }
        } else if (cached && sameSource && cached.image === image && cached.revision === revision) {
            texture = cached;
        } else {
            const trimmable = kind === 'image' && image === layer.canvas && !isVectorLayer(layer);
            const freed = cached ? cached.rect.width * cached.rect.height * 4 : 0;
            const roomy =
                !this.trimAll && this.device.memory.fits(whole.width * whole.height * 4 - freed);
            const bounds = trimmable && !roomy ? layerBounds(layer) : whole;
            const rect = (bounds && intersectRect(bounds, whole)) ?? {
                ...EMPTY,
                x: whole.x,
                y: whole.y
            };
            texture = this.allocated(key, cached, rect, whole);
            this.load(texture, image, rect);
        }
        texture.image = image;
        texture.revision = revision;
        const kept = texture;
        this.device.memory.use(kept.texture, () => {
            if (this.textures.get(key) === kept) this.textures.delete(key);
            this.device.gl.deleteTexture(kept.texture);
        });
        return { texture: kept.texture, rect: kept.rect };
    }

    /** Texture for `rect`: the cached one if the size matches, otherwise a new one. */
    private allocated(
        key: string,
        cached: LayerTexture | undefined,
        rect: PixelRect,
        whole: PixelRect
    ): LayerTexture {
        if (cached && cached.rect.width === rect.width && cached.rect.height === rect.height) {
            cached.rect = rect;
            cached.whole = whole;
            return cached;
        }
        if (cached) this.dropTexture(key, cached);
        const created: LayerTexture = {
            texture: this.device.texture(rect.width, rect.height, this.device.gl.RGBA8),
            image: null,
            rect,
            whole,
            revision: ''
        };
        this.textures.set(key, created);
        return created;
    }

    /** Texture that also covers `region`, keeping the previous content. */
    private grow(key: string, texture: LayerTexture, region: PixelRect): LayerTexture {
        const wanted = grownRect(
            isEmpty(texture.rect) ? region : unionRect(texture.rect, region),
            GROWTH_MARGIN
        );
        const rect = intersectRect(wanted, texture.whole) ?? region;
        this.device.memory.hold(texture.texture);
        const created: LayerTexture = {
            texture: this.device.texture(rect.width, rect.height, this.device.gl.RGBA8),
            image: texture.image,
            rect,
            whole: texture.whole,
            revision: texture.revision
        };
        this.device.copyTexture(texture.texture, texture.rect, created.texture, rect, texture.rect);
        this.dropTexture(key, texture);
        this.textures.set(key, created);
        return created;
    }

    /** Uploads the source pixels in document `region` into the texture. */
    private load(texture: LayerTexture, image: CanvasImageSource, region: PixelRect): void {
        const { whole, rect } = texture;
        this.device.upload(
            texture.texture,
            image as TexImageSource,
            { ...region, x: region.x - whole.x, y: region.y - whole.y },
            { x: region.x - rect.x, y: region.y - rect.y }
        );
    }

    private dropTexture(key: string, texture: LayerTexture): void {
        if (this.textures.get(key) === texture) this.textures.delete(key);
        this.device.deleteTexture(texture.texture);
    }

    /** Mask that clips the layer, with density and feather already applied by the canvas. */
    private maskOf(layer: Layer): Sampled | null {
        const mask = layerMaskFor(this.foreignFrame(), layer);
        return mask ? this.sampled(layer, 'mask', { image: mask, x: 0, y: 0 }) : null;
    }

    /** Raw mask pixels, shown while the mask is being edited. */
    private shownMask(layer: Layer): Sampled | null {
        const mask = layer.maskVisible ? this.source.mask(layer, this.device.area) : null;
        return mask ? this.sampled(layer, 'shown', { image: mask, x: 0, y: 0 }) : null;
    }

    private foreignFrame(): ForeignFrame {
        const { device } = this;
        return {
            pool: this.cpuPool,
            source: this.source,
            w: device.width,
            h: device.height,
            area: device.area,
            damaged: this.damaged
        };
    }

    private evictTextures(layers: Layer[]): void {
        const visible = new Set(layers.filter((layer) => layer.visible).map((layer) => layer.id));
        for (const [key, texture] of this.textures) {
            if (!visible.has(key.slice(0, key.lastIndexOf(':')))) this.dropTexture(key, texture);
        }
    }

    /** Adjacent canvas units share one readback and upload, and the order of units is kept. */
    private runUnits(units: CompositeUnit[], into: Accumulator): void {
        let onCpu: CompositeUnit[] = [];
        const flush = () => {
            if (onCpu.length > 0) this.onCpu(into, onCpu);
            onCpu = [];
        };
        for (const unit of units) {
            const run = unitRun(unit);
            if (!run) continue;
            const reason =
                unitCpuReason(run) ?? (this.styleCompiling(run) ? ('style' as const) : null);
            if (reason) {
                this.cpuReasons.add(reason);
                onCpu.push(unit);
                continue;
            }
            flush();
            if (run.kind === 'group') this.group(into, run);
            else if (run.kind === 'adjustment') this.adjustmentRun(into, run.base, run.clipped);
            else this.clipRun(into, run.base, run.clipped);
        }
        flush();
    }

    /** Whether the unit needs the style shader that is still compiling in the background. */
    private styleCompiling(run: UnitRun): boolean {
        if (run.kind === 'group') return false;
        return [run.base, ...run.clipped].some(hasStyle) && !this.device.ready('style');
    }

    /** Units composited by the canvas over pixels read back from the GPU, in the same area. */
    private onCpu(into: Accumulator, units: CompositeUnit[]): void {
        const { device } = this;
        const ctx = device.cpuCanvas();
        if (!ctx) return;
        device.download(into.surface, ctx, device.area);
        compositeUnitsOnto(ctx, units, this.foreignFrame());
        device.upload(into.surface.texture, ctx.canvas, device.area);
    }

    /** Layer pixels under the mask, or the mask itself in mask edit mode; caller frees `owned`. */
    private content(layer: Layer): { content: Sampled; owned: Surface | null } | null {
        const pixels = layerContentFor(this.foreignFrame(), layer);
        if (!pixels) return null;
        const image = this.sampled(layer, 'image', pixels);
        const raw = this.shownMask(layer);
        const mask = raw ? null : this.maskOf(layer);
        const role = maskRole(layer, (raw ?? mask) !== null);
        if (role === 'shown' && raw) {
            const shown = this.device.acquire();
            this.device.pass('showMask', shown, {
                mask0: { texture: raw.texture },
                mask0Rect: rectUniform(raw.rect)
            });
            return { content: this.whole(shown), owned: shown };
        }
        if (role === 'clips' && mask) {
            const clipped = this.masked(image, [mask]);
            return { content: this.whole(clipped), owned: clipped };
        }
        return { content: image, owned: null };
    }

    /** Layer pixels under the mask and its style, if the layer is placed with a style. */
    private styled(layer: Layer): { content: PlacedPixels; style: LayerStyle } | null {
        if (!hasStyle(layer)) return null;
        const prepared = styledLayerFor(this.foreignFrame(), layer);
        return prepared?.style ? { content: prepared.content, style: prepared.style } : null;
    }

    /** Styled layer (`placeStyledLayer`); a clipped one replaces the base shape via a copy. */
    private drawStyled(
        into: Accumulator,
        layer: Layer,
        styled: { content: PlacedPixels; style: LayerStyle },
        shape: Sampled | null
    ): void {
        const { device } = this;
        const placed =
            layer.opacity > 0
                ? placeStyle(
                      device,
                      into.surface,
                      styled.content,
                      styled.style,
                      styleContextFor(this.foreignFrame()),
                      { exterior: true, interior: true },
                      {
                          mode: layer.blendMode,
                          opacity: layer.opacity / 100,
                          channels: styled.style.channels,
                          body: null
                      }
                  )
                : null;
        if (!shape) {
            if (placed) this.swap(into, placed);
            return;
        }
        const patch = placed ?? this.copyOf(into.surface);
        const next = device.acquire();
        device.pass('replace', next, {
            base: { texture: into.surface.texture },
            corrected: { texture: patch.texture },
            opacity: { float: 1 },
            ...this.maskUniforms([shape], this.whole(patch))
        });
        device.release(patch);
        this.swap(into, next);
    }

    private copyOf(surface: Surface): Surface {
        const copy = this.device.acquire();
        this.device.pass('copy', copy, {
            source: { texture: surface.texture },
            sourceRect: rectUniform(this.wholeRect())
        });
        return copy;
    }

    /** Styled clipping base, as `compositeClipRun`: body, clipped series, exterior effects. */
    private styledClipRun(
        into: Accumulator,
        base: Layer,
        clipped: Layer[],
        styled: { content: PlacedPixels; style: LayerStyle }
    ): void {
        const { device } = this;
        const { style } = styled;
        const context = styleContextFor(this.foreignFrame());
        const run: Accumulator = { surface: device.acquire() };
        device.clear(run.surface);
        if (bodyIsPlain(style)) {
            const prepared = this.content(base);
            if (!prepared) {
                device.release(run.surface);
                return;
            }
            device.pass('copy', run.surface, {
                source: { texture: prepared.content.texture },
                sourceRect: rectUniform(prepared.content.rect)
            });
            if (prepared.owned) device.release(prepared.owned);
        } else {
            const body = placeStyle(
                device,
                run.surface,
                styled.content,
                style,
                context,
                { exterior: false, interior: true },
                {
                    mode: 'normal',
                    opacity: 1,
                    channels: { red: true, green: true, blue: true },
                    body: null
                }
            );
            if (body) this.swap(run, body);
        }

        const pixels = layerContentFor(this.foreignFrame(), base);
        if (!pixels) {
            device.release(run.surface);
            return;
        }
        const shapeSurface = this.clipShapeOf(base, pixels);
        this.drawClipped(run, clipped, this.whole(shapeSurface));
        device.release(shapeSurface);

        const shapeCanvas = base.opacity > 0 ? clipShapeFor(this.foreignFrame(), base) : null;
        const placed =
            shapeCanvas &&
            placeStyle(
                device,
                into.surface,
                atOrigin(shapeCanvas),
                style,
                context,
                { exterior: true, interior: false },
                {
                    mode: base.blendMode,
                    opacity: base.opacity / 100,
                    channels: style.channels,
                    body: run.surface
                }
            );
        if (placed) this.swap(into, placed);
        device.release(run.surface);
    }

    private drawLayerInto(into: Accumulator, layer: Layer, shape: Sampled | null): void {
        const styled = this.styled(layer);
        if (styled) {
            this.drawStyled(into, layer, styled, shape);
            return;
        }
        const prepared = this.content(layer);
        if (!prepared) return;
        if (!shape) {
            this.blend(into, prepared.content, layer.opacity, layer.blendMode);
        } else {
            const clipped = this.masked(prepared.content, [shape]);
            this.blend(into, this.whole(clipped), layer.opacity, layer.blendMode);
            this.device.release(clipped);
        }
        if (prepared.owned) this.device.release(prepared.owned);
    }

    private clipRun(into: Accumulator, base: Layer, clipped: Layer[]): void {
        if (clipped.length === 0) {
            this.drawLayerInto(into, base, null);
            return;
        }
        const styled = this.styled(base);
        if (styled) {
            this.styledClipRun(into, base, clipped, styled);
            return;
        }
        const { device } = this;
        const pixels = layerContentFor(this.foreignFrame(), base);
        const prepared = this.content(base);
        if (!pixels || !prepared) return;

        const run: Accumulator = { surface: device.acquire() };
        device.pass('copy', run.surface, {
            source: { texture: prepared.content.texture },
            sourceRect: rectUniform(prepared.content.rect)
        });
        if (prepared.owned) device.release(prepared.owned);

        const shapeSurface = this.clipShapeOf(base, pixels);
        this.drawClipped(run, clipped, this.whole(shapeSurface));
        this.blend(into, this.whole(run.surface), base.opacity, base.blendMode);
        device.release(run.surface);
        device.release(shapeSurface);
    }

    private adjustmentRun(into: Accumulator, base: Layer, clipped: Layer[]): void {
        this.applyAdjustment(into, base, null);
        this.drawClipped(into, clipped, this.maskOf(base));
    }

    /** Clipped-series layers over the already composited base, trimmed to `shape`. */
    private drawClipped(into: Accumulator, clipped: Layer[], shape: Sampled | null): void {
        for (const layer of clipped) {
            if (layer.kind === 'adjustment') this.applyAdjustment(into, layer, shape);
            else this.drawLayerInto(into, layer, shape);
        }
    }

    /**
     * Clip shape of a raster base: its pixels under its mask. The caller releases the surface
     * after the last pass that reads it.
     */
    private clipShapeOf(base: Layer, pixels: PlacedPixels): Surface {
        const mask = this.maskOf(base);
        return this.masked(this.sampled(base, 'image', pixels), mask ? [mask] : []);
    }

    private applyAdjustment(into: Accumulator, layer: Layer, clipShape: Sampled | null): void {
        const correction = layer.adjustment && correctionOnGpu(layer.adjustment);
        if (!correction) return;
        const { device } = this;
        const patch = this.corrected(into.surface, correction);
        const coverage: Sampled[] = [];
        const mask = this.maskOf(layer);
        if (mask) coverage.push(mask);
        if (clipShape) coverage.push(clipShape);

        const placement = correctionPlacement(layer.blendMode);
        if (placement.kind !== 'blend') {
            const next = device.acquire();
            device.pass('replace', next, {
                base: { texture: into.surface.texture },
                corrected: { texture: patch.texture },
                opacity: { float: layer.opacity / 100 },
                dissolve: { int: placement.kind === 'dissolve' ? 1 : 0 },
                ...this.maskUniforms(coverage, this.whole(patch))
            });
            this.swap(into, next);
        } else {
            const covered = this.masked(this.whole(patch), coverage);
            this.blend(into, this.whole(covered), layer.opacity, placement.mode);
            device.release(covered);
        }
        device.release(patch);
    }

    /** New surface: the correction or blur of what is composited below the layer. */
    private corrected(source: Surface, correction: GpuCorrection): Surface {
        const { device } = this;
        const { gl } = device;
        if (correction.kind === 'adjust') {
            const table = device.texture(256, 1, gl.RGBA8);
            if (correction.table) {
                gl.bindTexture(gl.TEXTURE_2D, table);
                gl.texSubImage2D(
                    gl.TEXTURE_2D,
                    0,
                    0,
                    0,
                    256,
                    1,
                    gl.RGBA,
                    gl.UNSIGNED_BYTE,
                    correction.table
                );
            }
            const params = correction.params;
            const vec = (index: number): Uniform => ({
                vec4: [params[index], params[index + 1], params[index + 2], params[index + 3]]
            });
            const next = device.acquire();
            device.pass('adjust', next, {
                source: { texture: source.texture },
                table: { texture: table },
                kind: { int: correction.adjust },
                params0: vec(0),
                params1: vec(4),
                params2: vec(8),
                params3: vec(12)
            });
            device.deleteTexture(table);
            return next;
        }
        const { scale } = this.source;
        if (correction.kind === 'surfaceBlur') {
            return surfaceBlurOnGpu(
                device,
                source,
                Math.round(correction.radius * scale),
                correction.weights
            );
        }
        if (correction.kind === 'cameraRaw') {
            const { area } = device;
            const { canvasWidth, canvasHeight } = designerStore.state;
            return cameraRawOnGpu(
                device,
                source,
                correction.settings,
                { x: this.source.x + area.x / scale, y: this.source.y + area.y / scale, scale },
                { width: canvasWidth, height: canvasHeight }
            );
        }
        return this.blurred(source, correction.passes);
    }

    private blurred(
        source: Surface,
        passes: Extract<GpuCorrection, { kind: 'blur' }>['passes']
    ): Surface {
        const { device } = this;
        const { gl } = device;
        const area = device.area;
        const steps: { radius: number; kernel: Float64Array | null }[] = [];
        if (passes.kind === 'kernel') {
            const radius = (passes.kernel.length - 1) / 2;
            steps.push({ radius, kernel: passes.kernel }, { radius, kernel: passes.kernel });
        } else {
            for (const radius of passes.radii)
                steps.push({ radius, kernel: null }, { radius, kernel: null });
        }

        let kernelTexture: WebGLTexture | null = null;
        if (passes.kind === 'kernel') {
            kernelTexture = device.texture(passes.kernel.length, 1, gl.R32F);
            gl.bindTexture(gl.TEXTURE_2D, kernelTexture);
            gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                0,
                0,
                passes.kernel.length,
                1,
                gl.RED,
                gl.FLOAT,
                new Float32Array(passes.kernel)
            );
        }

        let current = source;
        let owned: Surface | null = null;
        steps.forEach((step, index) => {
            const next = device.acquire(true);
            device.pass('blur', next, {
                source: { texture: current.texture },
                kernel: { texture: kernelTexture ?? current.texture },
                area: rectUniform(area),
                axis: { ivec2: index % 2 === 0 ? [1, 0] : [0, 1] },
                radius: { int: step.radius },
                useKernel: { int: step.kernel ? 1 : 0 }
            });
            if (owned) device.release(owned);
            owned = next;
            current = next;
        });
        if (kernelTexture) device.deleteTexture(kernelTexture);

        const resolved = device.acquire();
        device.pass('blurResolve', resolved, { source: { texture: current.texture } });
        if (owned) device.release(owned);
        return resolved;
    }

    private group(into: Accumulator, run: Extract<UnitRun, { kind: 'group' }>): void {
        const { group, units, placement } = run;
        const { device } = this;
        if (placement === 'isolated' && group.blendMode !== 'pass-through') {
            const inner: Accumulator = { surface: device.acquire() };
            device.clear(inner.surface);
            this.runUnits(units, inner);
            this.blend(into, this.whole(inner.surface), group.opacity, group.blendMode);
            device.release(inner.surface);
            return;
        }
        if (placement === 'pass-through') {
            this.runUnits(units, into);
            return;
        }
        const before = device.acquire();
        device.pass('copy', before, {
            source: { texture: into.surface.texture },
            sourceRect: rectUniform(this.wholeRect())
        });
        this.runUnits(units, into);
        const next = device.acquire();
        device.pass('replace', next, {
            base: { texture: before.texture },
            corrected: { texture: into.surface.texture },
            opacity: { float: group.opacity / 100 },
            ...this.maskUniforms([], this.whole(before))
        });
        device.release(before);
        this.swap(into, next);
    }
}
