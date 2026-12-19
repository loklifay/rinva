import { invoke, Channel } from '@tauri-apps/api/core';
import type { ImageData, ThumbnailResult } from '#lib/types/index.js';
import { withAssetSrc } from './asset';

/**
 * `requestId` comes from `nextBatchId()`. `cancelBatch` uses it to abort a stale load before
 * decoding, which then fails with `cancelled`. `rebuild` skips a ready render that the WebView
 * failed to show.
 */
export async function loadImage(
    path: string,
    requestId?: number,
    rebuild: boolean = false
): Promise<ImageData> {
    return withAssetSrc(await invoke<ImageData>('load_image', { path, requestId, rebuild }));
}

/**
 * An animation frame or document page. Frame 0 of a browser format goes to the WebView as a file
 * that plays itself, unless `still` is set. `requestId` is as in {@link loadImage}.
 */
export async function loadImageFrame(
    path: string,
    frameIndex: number,
    applyProfile: boolean = true,
    requestId?: number,
    still: boolean = false
): Promise<ImageData> {
    return withAssetSrc(
        await invoke<ImageData>('load_image_frame', {
            path,
            frameIndex,
            applyProfile,
            still,
            requestId
        })
    );
}

/** The frame's embedded ICC profile, if it is applied on display. */
export interface ColorProfileInfo {
    /** Name from the `desc` tag. */
    description: string | null;
    /** Whether the frame can be shown without the profile. */
    switchable: boolean;
}

export function getColorProfile(path: string): Promise<ColorProfileInfo | null> {
    return invoke<ColorProfileInfo | null>('get_color_profile', { path });
}

export async function loadImagesBatch(
    requestId: number,
    paths: string[]
): Promise<[string, ImageData | null][]> {
    const results = await invoke<[string, ImageData | null][]>('load_images_batch', {
        requestId,
        paths
    });

    for (const [, imageData] of results) {
        if (imageData) withAssetSrc(imageData);
    }

    return results;
}

/** `requestId` is as in {@link loadImage}. */
export async function transformImage(
    path: string,
    rotation: number,
    flipHorizontal: boolean,
    flipVertical: boolean,
    invert: boolean = false,
    frame: number = 0,
    applyProfile: boolean = true,
    requestId?: number
): Promise<ImageData> {
    return withAssetSrc(
        await invoke<ImageData>('transform_image', {
            path,
            rotation,
            flipHorizontal,
            flipVertical,
            invert,
            frame,
            applyProfile,
            requestId
        })
    );
}

/** A parsed stream message; `done` marks the last one. */
export interface ThumbnailEnvelope {
    results: ThumbnailResult[];
    done: boolean;
}

function blobType(bytes: Uint8Array): string {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) return 'image/png';
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46)
        return 'image/webp';
    return 'image/jpeg';
}

/**
 * Envelope: `[u32 count]`, then per entry `[u32 path_len][path][u8 status]` and a body:
 * 1 ok `[u32 w][u32 h][u32 len][bytes]`, 2 error `[u32 len][utf8]`, 3 dropped, 4 deferred.
 * Ends with `[u8 final]`. The caller owns the blob URLs of ok entries.
 */
export function parseThumbnailEnvelope(buf: ArrayBuffer): ThumbnailEnvelope {
    const view = new DataView(buf);
    const decoder = new TextDecoder();
    let off = 0;
    const count = view.getUint32(off, true);
    off += 4;
    const results: ThumbnailResult[] = [];
    for (let i = 0; i < count; i++) {
        const pathLen = view.getUint32(off, true);
        off += 4;
        const path = decoder.decode(new Uint8Array(buf, off, pathLen));
        off += pathLen;
        const status = view.getUint8(off);
        off += 1;
        if (status === 1) {
            const width = view.getUint32(off, true);
            const height = view.getUint32(off + 4, true);
            off += 8;
            const dataLen = view.getUint32(off, true);
            off += 4;
            const bytes = new Uint8Array(buf, off, dataLen);
            const blob = new Blob([bytes], { type: blobType(bytes) });
            off += dataLen;
            results.push({ path, data: URL.createObjectURL(blob), width, height, success: true });
        } else if (status === 2) {
            const msgLen = view.getUint32(off, true);
            off += 4;
            const error = decoder.decode(new Uint8Array(buf, off, msgLen));
            off += msgLen;
            results.push({ path, data: '', success: false, error });
        } else if (status === 3) {
            results.push({ path, data: '', success: false, cancelled: true });
        } else if (status === 4) {
            results.push({ path, data: '', success: false, deferred: true });
        } else {
            throw new Error(`Unknown thumbnail envelope status ${status} at offset ${off - 1}`);
        }
    }
    return { results, done: view.getUint8(off) === 1 };
}

export async function generateThumbnail(
    path: string,
    width: number,
    height: number
): Promise<ThumbnailResult> {
    const buf = await invoke<ArrayBuffer>('generate_thumbnail', { path, width, height });
    return parseThumbnailEnvelope(buf).results[0];
}

/** A file with what the listing already knows about it; the cache key is derived from this. */
export interface ThumbSource {
    path: string;
    fileSize: number;
    modified: number;
}

/**
 * Cache lookup plus generation of misses in one command; batches arrive on the channel in
 * `entries` order. Only `done` ends the stream: channel messages can arrive after the
 * promise resolves.
 */
export async function streamThumbnails(
    requestId: number,
    entries: ThumbSource[],
    width: number,
    height: number,
    onResults: (results: ThumbnailResult[], done: boolean) => void
): Promise<void> {
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = (buf) => {
        const envelope = parseThumbnailEnvelope(buf);
        onResults(envelope.results, envelope.done);
    };

    await invoke('stream_thumbnails', {
        requestId,
        entries,
        width,
        height,
        onThumbnails: channel
    });
}

/**
 * Warms the thumbnail cache; bytes stay in redb and do not cross IPC. Resolves to the
 * number of thumbnails generated.
 */
export async function warmThumbnails(
    requestId: number,
    entries: ThumbSource[],
    width: number,
    height: number
): Promise<number> {
    return await invoke<number>('warm_thumbnails', { requestId, entries, width, height });
}

/** Cancels background batch work by request id. */
export async function cancelBatches(ids: number[]): Promise<void> {
    await invoke('cancel_batches', { ids });
}

/** Whether the disk thumbnail cache works; when false, thumbnails are regenerated every time. */
export async function isThumbCacheAvailable(): Promise<boolean> {
    return await invoke<boolean>('is_thumb_cache_available');
}

/** Deletes the disk thumbnail cache and resolves to the bytes freed, `null` without a disk cache. */
export async function clearThumbCache(): Promise<number | null> {
    return await invoke<number | null>('clear_thumb_cache');
}

export async function volumeHasSeekPenalty(path: string): Promise<boolean> {
    return await invoke<boolean>('volume_has_seek_penalty', { path });
}

export interface DimensionsResult {
    path: string;
    width: number;
    height: number;
}

export async function probeImageDimensions(
    requestId: number,
    entries: ThumbSource[]
): Promise<DimensionsResult[]> {
    return await invoke<DimensionsResult[]>('probe_image_dimensions', { requestId, entries });
}

/**
 * `requestId` comes from `nextBatchId()`; `cancelBatch` uses it to drop a stale request
 * before decoding, which then fails with `cancelled`.
 */
export async function getPixelColor(
    path: string,
    x: number,
    y: number,
    frame: number = 0,
    requestId?: number
): Promise<[number, number, number, number]> {
    return await invoke<[number, number, number, number]>('get_pixel_color', {
        path,
        x,
        y,
        frame,
        requestId
    });
}

/** The color picker is closed; the backend releases the frames it held for it. */
export async function releasePixelSampling(): Promise<void> {
    await invoke('release_pixel_sampling');
}
