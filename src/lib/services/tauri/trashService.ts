import { invoke } from '@tauri-apps/api/core';
import type { FileRevision } from './fileService';
import type { FileFailure } from './metadataService';

export interface DeletedImageInfo {
    originalPath: string;
    name: string;
    thumbnail: string;
    deletedAt: number;
    size: number;
}

/** Result of deleting or restoring an image; `sidecarFailures` are sidecars that did not follow it. */
export interface TrashOutcome {
    item: DeletedImageInfo;
    sidecarFailures: FileFailure[];
}

/**
 * Moves the file to the recycle bin and records it in the undo history. With `expected`, a file
 * that is no longer that version fails with `file.outdated`.
 */
export async function deleteWithRestoreInfo(
    path: string,
    thumbnail: string,
    maxItems: number,
    expected?: FileRevision
): Promise<TrashOutcome> {
    return await invoke<TrashOutcome>('delete_with_restore_info', {
        path,
        thumbnail,
        maxItems,
        expected: expected ?? null
    });
}

export async function restoreLastDeleted(): Promise<TrashOutcome> {
    return await invoke<TrashOutcome>('restore_last_deleted');
}

/** Returns the sidecars that were not restored. */
export async function restoreFromTrash(originalPath: string): Promise<FileFailure[]> {
    return await invoke<FileFailure[]>('restore_from_trash', { originalPath });
}

/** The whole deletion history; it persists across restarts. */
export async function getDeletedItems(): Promise<DeletedImageInfo[]> {
    return await invoke<DeletedImageInfo[]>('get_deleted_items');
}

/** Clears the deletion history. The files stay in the Windows recycle bin. */
export async function clearDeletedHistory(): Promise<void> {
    await invoke('clear_deleted_history');
}
