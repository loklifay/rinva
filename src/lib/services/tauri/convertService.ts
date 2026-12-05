import { invoke } from '@tauri-apps/api/core';
import { reportOwnWrites } from '#lib/services/own-writes.js';
import type { ExistingDestination } from './fileService';

export interface ConvertOptions {
    sourcePath: string;
    destPath: string;
    existing: ExistingDestination;
    format: string;
    quality?: number;
    pngCompression?: number;
    backgroundColor?: string;
    /** Source frame or page index; the whole file when omitted. */
    frame?: number;
    svgWidth?: number;
    svgHeight?: number;
}

/**
 * `animation` is played by the WebView and paged, `pages` and `frames` are only paged. The frames
 * of a `sequence` (a HEIF or AVIF picture track) are counted but cannot be decoded one by one.
 */
export type FrameKind = 'single' | 'animation' | 'pages' | 'frames' | 'sequence';

export interface FrameInfo {
    frameCount: number;
    kind: FrameKind;
}

/** Frames the viewer and the conversion dialog can page through. */
export function pagedFrameCount(info: FrameInfo): number {
    return info.kind === 'sequence' ? 1 : info.frameCount;
}

export interface ConvertSource extends FrameInfo {
    /** Judged from the header: the background of a format without alpha may show through. */
    hasAlpha: boolean;
}

export interface FramePreview {
    dataUrl: string;
    /** The frame has a pixel that is not fully opaque. */
    transparent: boolean;
}

export interface TraceOptions {
    sourcePath: string;
    destPath: string;
    existing: ExistingDestination;
    colorMode?: 'color' | 'binary';
    hierarchical?: 'stacked' | 'cutout';
    filterSpeckle?: number;
    colorPrecision?: number;
    layerDifference?: number;
    cornerThreshold?: number;
    lengthThreshold?: number;
    spliceThreshold?: number;
    pathPrecision?: number;
}

export interface Converted {
    /** The chosen frame was ignored: the result replaced its own multi-frame source. */
    keptEveryFrame: boolean;
}

/** `requestId` is the cancellation key; animated WebP compression can run for a long time. */
export async function convertImage(requestId: number, options: ConvertOptions): Promise<Converted> {
    const converted = await invoke<Converted>('convert_image', { requestId, options });
    reportOwnWrites([options.destPath]);
    return converted;
}

export async function getFrameInfo(path: string): Promise<FrameInfo> {
    return await invoke<FrameInfo>('get_frame_info', { path });
}

export async function getConvertSource(path: string): Promise<ConvertSource> {
    return await invoke<ConvertSource>('get_convert_source', { path });
}

/** Downscaled frame. `requestId` cancels a preview that a newer one replaced. */
export async function getFramePreview(
    requestId: number,
    path: string,
    frameIndex: number,
    maxSize: number = 200
): Promise<FramePreview> {
    return await invoke<FramePreview>('get_frame_preview', {
        requestId,
        path,
        frameIndex,
        maxSize
    });
}

export async function traceToSvg(requestId: number, options: TraceOptions): Promise<void> {
    await invoke('trace_to_svg', { requestId, options });
    reportOwnWrites([options.destPath]);
}

export async function getSvgInfo(path: string): Promise<[number, number]> {
    return await invoke<[number, number]>('get_svg_info', { path });
}
