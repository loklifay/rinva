import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { reportOwnWrites } from '#lib/services/own-writes.js';
import type { Affine, ContentMoveMode, PngBytes } from '#lib/types/designer.js';
import type { InferenceDevice, LocalModelType } from '#lib/types/settings.js';
import type { ExistingDestination, FileRevision } from './fileService';

/**
 * Bridge to the designer commands. Each takes a binary envelope
 * `[u32 LE JSON length][JSON params][image bytes]` and returns raw bytes. Selections are
 * not sent; the caller applies the shape.
 */

export interface FillRegionPayload {
    x: number;
    y: number;
    tolerance: number;
    contiguous: boolean;
    /** Width of line gaps the fill does not leak through; 0 disables. */
    gap: number;
    /** Pixels the fill extends under the line. */
    expand: number;
}

/**
 * Fill coverage: one byte per pixel inside the `width` x `height` rectangle whose corner is
 * (`x`, `y`). An empty fill is a zero-size rectangle.
 */
export interface FillCoverage {
    x: number;
    y: number;
    width: number;
    height: number;
    alpha: Uint8Array;
}

export interface ColorizePayload {
    /** Width of line gaps the color does not leak through. */
    gap: number;
}

export interface Colorized {
    /** Document-sized RGBA, opaque wherever a hint reached. A view into the reply, not a copy. */
    pixels: Uint8ClampedArray<ArrayBuffer>;
    /** Hint colors as `#rrggbb`, in order of first appearance. */
    colors: string[];
}

/** Metadata carry-over shared by save and measure so the measured size matches the saved file. */
export interface CarriedMetadata {
    /** Source whose ICC, EXIF and XMP go into the result. */
    metadataFrom?: string;
    /**
     * Version of `metadataFrom` the pixels came from. A save fails with `file.outdated` if the
     * source changed since, a measurement counts no metadata.
     */
    metadataRevision?: FileRevision;
    /** Drops capture coordinates from `metadataFrom` (EXIF GPS and `exif:GPS*` in XMP). */
    stripGps?: boolean;
    /** Drops place names from `metadataFrom` (city, country, IPTC locations in XMP). */
    stripPlaceNames?: boolean;
}

export interface SavePayload extends CarriedMetadata {
    path: string;
    format: string | null;
    quality: number | null;
    existing: ExistingDestination;
    /** Cancellation key (`cancelBatch`). */
    requestId?: number;
}

/** Builds the envelope directly in the final buffer, without an intermediate copy of all layers. */
function packCall(args: object, parts: readonly PngBytes[]): PngBytes {
    const json = new TextEncoder().encode(JSON.stringify(args));
    const tailLength = parts.reduce((total, part) => total + part.length, 0);
    const payload = new Uint8Array(4 + json.length + tailLength);
    new DataView(payload.buffer).setUint32(0, json.length, true);
    payload.set(json, 4);
    let at = 4 + json.length;
    for (const part of parts) {
        payload.set(part, at);
        at += part.length;
    }
    return payload;
}

async function callWithImage(
    command: string,
    args: object,
    parts: readonly PngBytes[]
): Promise<PngBytes> {
    const result = await invoke<ArrayBuffer>(command, packCall(args, parts));
    return new Uint8Array(result);
}

function pixelBytes(image: ImageData): PngBytes {
    return new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
}

/** Parsed reply JSON and a copy-free view of the trailing bytes. */
function splitReply(reply: ArrayBuffer): { header: unknown; tail: Uint8Array<ArrayBuffer> } {
    const bytes = new Uint8Array(reply);
    if (bytes.length < 4) throw new Error('Reply is shorter than its header');
    const jsonLength = new DataView(reply).getUint32(0, true);
    const at = 4 + jsonLength;
    if (at > bytes.length) throw new Error('Reply is shorter than its parameters');
    const header: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(4, at)));
    return { header, tail: bytes.subarray(at) };
}

/**
 * The sample is sent as raw RGBA because PNG encoding would take longer than the fill.
 * Only the coverage comes back; the caller paints it.
 */
export async function fillRegion(
    sample: ImageData,
    args: FillRegionPayload
): Promise<FillCoverage> {
    const reply = await invoke<ArrayBuffer>(
        'fill_region',
        packCall({ ...args, width: sample.width, height: sample.height }, [pixelBytes(sample)])
    );
    const { header, tail } = splitReply(reply);
    const rect = header as Omit<FillCoverage, 'alpha'>;
    if (tail.length !== rect.width * rect.height) {
        throw new Error('Fill coverage does not match its declared size');
    }
    return { ...rect, alpha: tail };
}

/** Line art and hints of equal size are sent back to back as raw RGBA. */
export async function colorizeLineart(
    lineart: ImageData,
    hints: ImageData,
    args: ColorizePayload
): Promise<Colorized> {
    const reply = await invoke<ArrayBuffer>(
        'colorize_lineart',
        packCall({ ...args, width: lineart.width, height: lineart.height }, [
            pixelBytes(lineart),
            pixelBytes(hints)
        ])
    );
    const { header, tail } = splitReply(reply);
    if (tail.length !== lineart.width * lineart.height * 4) {
        throw new Error('Colorized pixels do not match the line art size');
    }
    return {
        pixels: new Uint8ClampedArray(tail.buffer, tail.byteOffset, tail.byteLength),
        colors: (header as { colors: string[] }).colors
    };
}

export interface SelectObjectPayload {
    requestId: number;
    modelType: LocalModelType;
    customModelPath: string | null;
    device: InferenceDevice;
}

/** Returns a PNG with the mask in alpha; fails with `pluginUnavailable` without the ONNX plugin. */
export function selectObjectMask(png: PngBytes, args: SelectObjectPayload): Promise<PngBytes> {
    return callWithImage('select_object', args, [png]);
}

export type FillSampling = 'auto' | 'nearby' | 'wholeLayer' | 'region';

export type FillColorAdaptation = 'none' | 'default' | 'high' | 'veryHigh';

/** `low`/`medium`/`high` are +-10, +-20 and +-35 degrees; `full` is 90, 180 and 270 degrees. */
export type FillRotationAdaptation = 'none' | 'low' | 'medium' | 'high' | 'full';

export interface ContentAwareFillPayload {
    /** Key for progress events and cancellation. */
    requestId: number;
    sampling: FillSampling;
    colorAdaptation: FillColorAdaptation;
    rotationAdaptation: FillRotationAdaptation;
    /** Also search samples scaled down to 0.8 and up to 1.25. */
    scale: boolean;
    mirror: boolean;
    /** Pixels to grow the selection by before filling. */
    expand: number;
    /** Sampling region mask; only for the "from region" mode. */
    region?: PngBytes;
    /** Flattened document; only for the "sample all layers" mode. */
    composite?: PngBytes;
}

/** Payload of the `content-fill-progress` event. */
export interface ContentFillProgress {
    requestId: number;
    percent: number;
}

/** Image, fill mask, region mask and flattened document are sent back to back; lengths mark the boundaries. */
export function contentAwareFill(
    png: PngBytes,
    mask: PngBytes,
    options: ContentAwareFillPayload
): Promise<PngBytes> {
    const { region, composite, ...args } = options;
    const parts = [png, mask, region ?? new Uint8Array(), composite ?? new Uint8Array()];
    return callWithImage(
        'content_aware_fill',
        {
            ...args,
            imageLen: png.length,
            maskLen: mask.length,
            regionLen: region?.length ?? 0
        },
        parts
    );
}

export interface RemoveObjectPayload {
    /** Key for `content-fill-progress` events and cancellation. */
    requestId: number;
    /** Selection mask; the hole does not extend beyond it. */
    selection?: PngBytes;
    /** Flattened document; only for "sample all layers". */
    composite?: PngBytes;
}

/**
 * Layer, stroke, selection and flattened document back to back. Stroke and selection are
 * opaque grayscale images; the backend closes the outlined region.
 */
export function removeObject(
    png: PngBytes,
    stroke: PngBytes,
    options: RemoveObjectPayload
): Promise<PngBytes> {
    const { requestId, selection, composite } = options;
    const parts = [png, stroke, selection ?? new Uint8Array(), composite ?? new Uint8Array()];
    return callWithImage(
        'remove_object',
        {
            requestId,
            imageLen: png.length,
            maskLen: stroke.length,
            selectionLen: selection?.length ?? 0
        },
        parts
    );
}

/** The event goes to all windows, so it is filtered by `requestId`. `share` is 0 to 1. */
export function watchContentFillProgress(
    requestId: number,
    onProgress: (share: number) => void
): Promise<UnlistenFn> {
    return listen<ContentFillProgress>('content-fill-progress', (event) => {
        if (event.payload.requestId === requestId) onProgress(event.payload.percent / 100);
    });
}

export interface ContentAwareMovePayload {
    /** Key for progress events and cancellation. */
    requestId: number;
    /**
     * Where the selection moves: maps a document point before the move to its point
     * after, in `CanvasRenderingContext2D.transform` order.
     */
    matrix: Affine;
    mode: ContentMoveMode;
    /** "Structure", 1 to 7. */
    structure: number;
    /** "Color", 0 to 10. */
    color: number;
}

/** The layer and selection mask are sent as two PNGs back to back, split at `imageLen`. */
export function contentAwareMove(
    png: PngBytes,
    mask: PngBytes,
    args: ContentAwareMovePayload
): Promise<PngBytes> {
    return callWithImage('content_aware_move', { ...args, imageLen: png.length }, [png, mask]);
}

export interface ContentAwareScalePayload {
    /** Key for `content-fill-progress` events and cancellation. */
    requestId: number;
    width: number;
    height: number;
    /** Share of the resize done by seams, 0 to 100 %. */
    amount: number;
    /** Protection: one byte per source pixel; 255 means no seam passes through. */
    protect?: Uint8Array<ArrayBuffer>;
    protectSkin: boolean;
}

/**
 * The source is sent as raw RGBA followed by one protection byte per pixel. A preview is
 * requested on every handle release, and PNG encoding would take longer than the compute.
 */
export async function contentAwareScale(
    source: ImageData,
    options: ContentAwareScalePayload
): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const { requestId, width, height, amount, protect, protectSkin } = options;
    const reply = await invoke<ArrayBuffer>(
        'content_aware_scale_layer',
        packCall(
            {
                requestId,
                width: source.width,
                height: source.height,
                targetWidth: width,
                targetHeight: height,
                amount: Math.round(Math.min(100, Math.max(0, amount))),
                protect: protect !== undefined,
                protectSkin
            },
            protect ? [pixelBytes(source), protect] : [pixelBytes(source)]
        )
    );
    if (reply.byteLength !== width * height * 4) {
        throw new Error('Scaled pixels do not match the requested size');
    }
    return new Uint8ClampedArray(reply);
}

/** Returns the version written, `null` if the file is saved but its version could not be read. */
export async function saveDesignerImage(
    png: PngBytes,
    args: SavePayload
): Promise<FileRevision | null> {
    const written = await invoke<FileRevision | null>('save_designer_image', packCall(args, [png]));
    reportOwnWrites([args.path]);
    return written;
}

export interface MeasurePayload extends CarriedMetadata {
    /** Extension without the dot: `png`, `jpg`, `webp`. */
    format: string;
    /** JPEG quality; for WebP, lossy compression when set and lossless when `null`. */
    quality: number | null;
}

/**
 * Size in bytes of the file a save would produce. `png: null` measures the image kept under
 * `source.key` again, and `null` comes back when the backend needs the bytes.
 */
export function measureDesignerImage(
    source: { key: string; png: PngBytes | null },
    args: MeasurePayload
): Promise<number | null> {
    return invoke<number | null>(
        'measure_designer_image',
        packCall({ ...args, source: source.key }, source.png ? [source.png] : [])
    );
}

/** Frees the image {@link measureDesignerImage} keeps. */
export function releaseDesignerMeasure(): Promise<void> {
    return invoke('release_designer_measure');
}

export interface TimelapseStart {
    /** Recording id; frames, finish and abort refer to it. */
    id: number;
    path: string;
    /** Applied when the recording is published, not when it begins. */
    existing: ExistingDestination;
    format: 'gif' | 'apng';
    width: number;
    height: number;
    /** Number of frames to come; APNG stores it in the header. */
    frames: number;
}

/** Frames are encoded as they arrive; the file takes its final name in [`finishTimelapse`]. */
export async function beginTimelapse(start: TimelapseStart): Promise<void> {
    await invoke('begin_timelapse', { start });
}

/** A frame is non-premultiplied RGBA of the timelapse size, as `getImageData` returns it. */
export async function addTimelapseFrame(
    id: number,
    delayMs: number,
    rgba: Uint8ClampedArray<ArrayBuffer>
): Promise<void> {
    const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    await invoke('add_timelapse_frame', packCall({ id, delayMs }, [bytes]));
}

/** Where the recording was published and its size in bytes. */
export interface PublishedTimelapse {
    /** The chosen path, or the first free `name (N).ext` if the name was taken meanwhile. */
    path: string;
    size: number;
    /** The chosen name was taken during the recording, so `path` is a numbered sibling. */
    renamed: boolean;
}

export async function finishTimelapse(id: number): Promise<PublishedTimelapse> {
    const published = await invoke<PublishedTimelapse>('finish_timelapse', { id });
    reportOwnWrites([published.path]);
    return published;
}

/** Abandons the recording: the partial file is removed and the destination is untouched. */
export async function abortTimelapse(id: number): Promise<void> {
    await invoke('abort_timelapse', { id });
}

export interface ProjectBlob {
    name: string;
    bytes: PngBytes;
}

/**
 * Document description as JSON followed by layers and masks; the lengths in `blobs` mark
 * the boundaries. The backend does not parse the description schema; it belongs to the frontend.
 */
function packProject(args: object, blobs: ProjectBlob[]): PngBytes {
    return packCall(
        { ...args, blobs: blobs.map((blob) => ({ name: blob.name, len: blob.bytes.length })) },
        blobs.map((blob) => blob.bytes)
    );
}

/**
 * Layer bytes are views into the reply, not copies, to avoid doubling peak memory.
 * Lengths are checked explicitly because `subarray` silently truncates past the end.
 */
function unpackProjectReply(reply: ArrayBuffer): { manifest: unknown; blobs: ProjectBlob[] } {
    const { header, tail } = splitReply(reply);
    const { manifest, blobs } = header as {
        manifest: unknown;
        blobs: { name: string; len: number }[];
    };

    let at = 0;
    const views = blobs.map((blob) => {
        const end = at + blob.len;
        if (end > tail.length) throw new Error('Project reply is shorter than its blobs');
        const view = tail.subarray(at, end);
        at = end;
        return { name: blob.name, bytes: view };
    });
    if (at !== tail.length) throw new Error('Project reply is longer than its blobs');
    return { manifest, blobs: views };
}

/** Returns the version written, `null` if it is unknown. */
export async function saveDesignerProject(
    path: string,
    existing: ExistingDestination,
    manifest: unknown,
    blobs: ProjectBlob[]
): Promise<FileRevision | null> {
    return await invoke<FileRevision | null>(
        'save_designer_project',
        packProject({ path, existing, manifest }, blobs)
    );
}

export async function loadDesignerProject(
    path: string
): Promise<{ manifest: unknown; blobs: ProjectBlob[] }> {
    return unpackProjectReply(await invoke<ArrayBuffer>('load_designer_project', { path }));
}

/** `id` names immutable bytes; a blob already stored in the recovery draft is not sent again. */
export interface RecoveryBlob extends ProjectBlob {
    id: string;
}

/**
 * Bytes are sent only for surfaces missing from `stored`. Resolves to the surfaces the
 * backend could not find; while that list is non-empty the draft is not written.
 */
export function saveDesignerRecovery(
    manifest: unknown,
    blobs: RecoveryBlob[],
    stored: ReadonlySet<string>
): Promise<string[]> {
    const sent = new Map<string, PngBytes>();
    for (const blob of blobs) {
        if (!stored.has(blob.id)) sent.set(blob.id, blob.bytes);
    }
    return invoke<string[]>(
        'save_designer_recovery',
        packCall(
            {
                manifest,
                surfaces: blobs.map((blob) => ({
                    name: blob.name,
                    id: blob.id,
                    len: blob.bytes.length
                })),
                sent: [...sent.keys()]
            },
            [...sent.values()]
        )
    );
}

export async function loadDesignerRecovery(): Promise<{ manifest: unknown; blobs: ProjectBlob[] }> {
    return unpackProjectReply(await invoke<ArrayBuffer>('load_designer_recovery'));
}

let physicalMemory: Promise<number | null> | undefined;

/** `null` when the system did not report a size or the command failed. */
export function physicalMemoryBytes(): Promise<number | null> {
    physicalMemory ??= invoke<number | null>('physical_memory_bytes').catch(() => null);
    return physicalMemory;
}

/**
 * Epoch milliseconds when the draft to offer was written, `null` without one. With no draft the
 * oldest one set aside becomes the draft.
 */
export function designerRecoverySavedAt(): Promise<number | null> {
    return invoke<number | null>('designer_recovery_saved_at');
}

export async function clearDesignerRecovery(): Promise<void> {
    await invoke('clear_designer_recovery');
}

/**
 * Fails without moving anything when the aside slots are taken. An `unopened` draft is offered
 * after the others. Returns whether there was a draft.
 */
export function setAsideDesignerRecovery(unopened: boolean): Promise<boolean> {
    return invoke<boolean>('set_aside_designer_recovery', { unopened });
}

/** Patterns and brush tips in the project container; the manifest is `null` until first saved. */
export async function saveDesignerLibrary(manifest: unknown, blobs: ProjectBlob[]): Promise<void> {
    await invoke('save_designer_library', packProject({ manifest }, blobs));
}

export async function loadDesignerLibrary(): Promise<{ manifest: unknown; blobs: ProjectBlob[] }> {
    return unpackProjectReply(await invoke<ArrayBuffer>('load_designer_library'));
}
