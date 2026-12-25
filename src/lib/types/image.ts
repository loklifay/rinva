import type { FileRevision } from '#lib/services/tauri/fileService.js';

export interface ImageEntry {
    path: string;
    name: string;
    extension: string;
    size: number;
    modified: number;
    /** Unix seconds, zero where the file system does not keep a creation time. */
    created: number;
    isRaw: boolean;
    /** A ZIP or CBZ archive; shown as a folder in the gallery and skipped by viewer browsing. */
    isArchive: boolean;
}

export interface ImageData {
    data: string;
    width: number;
    height: number;
    format: string;
    vector: boolean;
    /** Version the frame was read from, absent or `null` if unknown. */
    revision?: FileRevision | null;
    /** The file exceeds the side limit, so the frame holds less detail than the file. */
    downscaled?: boolean;
}

export interface ThumbnailResult {
    path: string;
    data: string;
    width?: number;
    height?: number;
    success: boolean;
    error?: string;
    /** Dropped on cancel; the file is fine and must be requested again. */
    cancelled?: boolean;
    /** Edited just now and possibly still being written; request again later. */
    deferred?: boolean;
}

export type FitMode = 'contain' | 'cover' | 'actual' | 'width' | 'height';
