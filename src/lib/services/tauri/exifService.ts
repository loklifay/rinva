import { invoke } from '@tauri-apps/api/core';
import { reportOwnWrites } from '#lib/services/own-writes.js';
import type { ExifData, BasicExifInfo, ExifWriteData } from '#lib/types/index.js';
import type { FileFailure } from './metadataService';

export async function getExif(path: string): Promise<ExifData> {
    return await invoke<ExifData>('get_exif', { path });
}

export async function getBasicExif(path: string): Promise<BasicExifInfo> {
    return await invoke<BasicExifInfo>('get_basic_exif', { path });
}

/**
 * Capture dates of a batch of files, in path order, as `YYYY-MM-DDTHH:MM:SS` without a
 * time zone, which `new Date` parses as local time. `null` when EXIF has no date.
 */
export async function getCaptureDatesBatch(
    requestId: number,
    paths: string[]
): Promise<(string | null)[]> {
    return await invoke<(string | null)[]>('get_capture_dates_batch', { requestId, paths });
}

export async function setExif(path: string, data: ExifWriteData): Promise<void> {
    await invoke('set_exif', { path, data });
    reportOwnWrites([path]);
}

/** How to compute the new capture date. Dates use the EXIF format `YYYY:MM:DD hh:mm:ss`. */
export type DateChange =
    { mode: 'set'; value: string } | { mode: 'shift'; seconds: number } | { mode: 'fromModified' };

/** Capture date before and after the change, in EXIF format; `null` when absent. */
export interface DatePreview {
    before: string | null;
    after: string | null;
}

export async function previewDateTaken(path: string, change: DateChange): Promise<DatePreview> {
    return await invoke<DatePreview>('preview_date_taken', { path, change });
}

/** A whole-chunk failure, including a cancel mid-chunk, does not say which files were already rewritten. */
export async function updateDateTaken(
    requestId: number,
    paths: string[],
    change: DateChange
): Promise<FileFailure[]> {
    let failures: FileFailure[];
    try {
        failures = await invoke<FileFailure[]>('update_date_taken', { requestId, paths, change });
    } catch (e) {
        reportOwnWrites(paths);
        throw e;
    }
    const failed = new Set(failures.map((failure) => failure.path));
    reportOwnWrites(paths.filter((path) => !failed.has(path)));
    return failures;
}
