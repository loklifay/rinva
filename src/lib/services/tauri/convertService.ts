import { invoke } from '@tauri-apps/api/core';
import { reportOwnWrites } from '#lib/services/own-writes.js';

export interface ConvertOptions {
    sourcePath: string;
    destPath: string;
    /**
     * When `destPath` already exists: `replace` means the system dialog confirmed the
     * replacement and covers only a file present when the conversion starts; `refuse` fails
     * with `file.exists` so the conflict dialog can ask.
     */
    existing: 'replace' | 'refuse';
    format: string;
    quality?: number;
    pngCompression?: number;
    backgroundColor?: string;
    /** Source frame or page index; the whole file when omitted. */
    frame?: number;
    svgWidth?: number;
    svgHeight?: number;
}

export type FrameKind = 'single' | 'animation' | 'pages';

export interface FrameInfo {
    frameCount: number;
    kind: FrameKind;
}

export interface TraceOptions {
    sourcePath: string;
    destPath: string;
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

/** `requestId` is the cancellation key; animated WebP compression can run for a long time. */
export async function convertImage(requestId: number, options: ConvertOptions): Promise<void> {
    await invoke('convert_image', { requestId, options });
    reportOwnWrites([options.destPath]);
}

export async function getFrameInfo(path: string): Promise<FrameInfo> {
    return await invoke<FrameInfo>('get_frame_info', { path });
}

/** Downscaled frame as a data URL. */
export async function getFramePreview(
    path: string,
    frameIndex: number,
    maxSize: number = 200
): Promise<string> {
    return await invoke<string>('get_frame_preview', {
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
