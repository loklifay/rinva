import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { contentAwareScale } from '#lib/services/tauri/index.js';
import { isCancelled } from '#lib/errors.js';
import { logError } from '#lib/services/diagnostics.js';
import type { PixelRect, SelectionMask, ToolOptions } from '#lib/types/designer.js';

/** Long side of the preview; a downscaled copy answers in tens of ms even for 4000 × 3000. */
const PREVIEW_SIDE = 800;

interface ScaleSettings {
    amount: number;
    protectId: string;
    skin: boolean;
}

type Surface = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function settingsOf(options: ToolOptions): ScaleSettings {
    return {
        amount: options.contentAwareAmount,
        protectId: options.contentAwareProtect,
        skin: options.contentAwareSkin
    };
}

export function scaledSize(width: number, height: number): { width: number; height: number } {
    return {
        width: Math.max(1, Math.round(Math.abs(width))),
        height: Math.max(1, Math.round(Math.abs(height)))
    };
}

/** Source and result shrink by one factor so seams keep the full-resolution proportions. */
export function previewSizes(
    source: { width: number; height: number },
    target: { width: number; height: number }
): { source: { width: number; height: number }; target: { width: number; height: number } } {
    const scale = Math.max(
        1,
        Math.max(source.width, source.height, target.width, target.height) / PREVIEW_SIDE
    );
    const side = (value: number) => Math.max(1, Math.round(value / scale));
    return {
        source: { width: side(source.width), height: side(source.height) },
        target: { width: side(target.width), height: side(target.height) }
    };
}

/** A stale preview is stretched to the frame until a new one arrives, so the picture holds. */
export class ContentAwareSession {
    readonly source: OffscreenCanvas;
    readonly origin: PixelRect;
    private readonly savedMask: (id: string) => SelectionMask | null;
    private preview: OffscreenCanvas | null = null;
    private pending: number | null = null;
    private requested: string | null = null;
    private settings: ScaleSettings;

    private constructor(
        source: OffscreenCanvas,
        origin: PixelRect,
        options: ToolOptions,
        savedMask: (id: string) => SelectionMask | null
    ) {
        this.source = source;
        this.origin = origin;
        this.savedMask = savedMask;
        this.settings = settingsOf(options);
    }

    /** The protection mask is read on demand via `savedMask`; the choice can change mid-session. */
    static create(
        piece: OffscreenCanvas,
        bounds: PixelRect,
        domain: PixelRect,
        options: ToolOptions,
        savedMask: (id: string) => SelectionMask | null
    ): ContentAwareSession | null {
        const source = new OffscreenCanvas(domain.width, domain.height);
        const target = source.getContext('2d');
        if (!target) return null;
        target.drawImage(piece, bounds.x - domain.x, bounds.y - domain.y);
        return new ContentAwareSession(source, { ...domain }, options, savedMask);
    }

    /** `true` if the preview must be recomputed. */
    syncOptions(options: ToolOptions): boolean {
        const next = settingsOf(options);
        const changed =
            next.amount !== this.settings.amount ||
            next.protectId !== this.settings.protectId ||
            next.skin !== this.settings.skin;
        this.settings = next;
        if (changed) this.requested = null;
        return changed;
    }

    /** Cancels a still-running request; repeating the same size and settings requests nothing. */
    requestPreview(width: number, height: number, onReady: () => void): void {
        const size = scaledSize(width, height);
        const key = `${size.width}×${size.height}`;
        if (key === this.requested) return;
        this.requested = key;
        this.cancelPending();

        if (size.width === this.source.width && size.height === this.source.height) {
            this.preview = null;
            onReady();
            return;
        }

        const sizes = previewSizes(this.source, size);
        const source = readPixels(this.source, sizes.source.width, sizes.source.height);
        if (!source) return;
        const requestId = nextBatchId();
        this.pending = requestId;
        contentAwareScale(source, {
            requestId,
            width: sizes.target.width,
            height: sizes.target.height,
            amount: this.settings.amount,
            protect: this.protectMask(sizes.source.width, sizes.source.height),
            protectSkin: this.settings.skin
        })
            .then((pixels) => {
                if (this.pending !== requestId) return;
                this.pending = null;
                this.preview = toCanvas(pixels, sizes.target.width, sizes.target.height);
                onReady();
            })
            .catch((error: unknown) => {
                if (this.pending !== requestId) return;
                this.pending = null;
                this.requested = null;
                if (!isCancelled(error)) logError('Content-aware scale preview failed', error);
            });
    }

    async scale(width: number, height: number, requestId: number): Promise<OffscreenCanvas> {
        this.cancelPending();
        const size = scaledSize(width, height);
        const source = readPixels(this.source, this.source.width, this.source.height);
        if (!source) throw new Error('Failed to read the content-aware scale source');
        const pixels = await contentAwareScale(source, {
            requestId,
            width: size.width,
            height: size.height,
            amount: this.settings.amount,
            protect: this.protectMask(this.source.width, this.source.height),
            protectSkin: this.settings.skin
        });
        const result = toCanvas(pixels, size.width, size.height);
        if (!result) throw new Error('Failed to place the content-aware scale result');
        return result;
    }

    paint(target: Surface, rect: { x: number; y: number; width: number; height: number }): void {
        target.save();
        target.imageSmoothingEnabled = true;
        target.imageSmoothingQuality = 'high';
        target.drawImage(this.preview ?? this.source, rect.x, rect.y, rect.width, rect.height);
        target.restore();
    }

    dispose(): void {
        this.cancelPending();
    }

    private cancelPending(): void {
        if (this.pending !== null) cancelBatch(this.pending);
        this.pending = null;
    }

    /** `undefined` when there is no protection or the saved selection was deleted. */
    private protectMask(width: number, height: number): Uint8Array<ArrayBuffer> | undefined {
        const mask = this.settings.protectId ? this.savedMask(this.settings.protectId) : null;
        if (!mask) return undefined;
        const { origin } = this;
        const out = new Uint8Array(width * height);
        for (let y = 0; y < height; y++) {
            const sourceY = origin.y + Math.floor(((y + 0.5) * origin.height) / height);
            if (sourceY < 0 || sourceY >= mask.height) continue;
            for (let x = 0; x < width; x++) {
                const sourceX = origin.x + Math.floor(((x + 0.5) * origin.width) / width);
                if (sourceX < 0 || sourceX >= mask.width) continue;
                out[y * width + x] = mask.data[sourceY * mask.width + sourceX];
            }
        }
        return out;
    }
}

function readPixels(source: OffscreenCanvas, width: number, height: number): ImageData | null {
    const canvas = new OffscreenCanvas(width, height);
    const target = canvas.getContext('2d', { willReadFrequently: true });
    if (!target) return null;
    target.imageSmoothingEnabled = true;
    target.imageSmoothingQuality = 'high';
    target.drawImage(source, 0, 0, width, height);
    return target.getImageData(0, 0, width, height);
}

function toCanvas(
    pixels: Uint8ClampedArray<ArrayBuffer>,
    width: number,
    height: number
): OffscreenCanvas | null {
    const canvas = new OffscreenCanvas(width, height);
    const target = canvas.getContext('2d');
    if (!target) return null;
    const image = target.createImageData(width, height);
    image.data.set(pixels);
    target.putImageData(image, 0, 0);
    return canvas;
}
