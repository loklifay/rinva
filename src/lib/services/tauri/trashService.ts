import { invoke } from '@tauri-apps/api/core';
import type { FileRevision } from './fileService';
import type { FileFailure } from './metadataService';

export interface DeletedImageInfo {
    originalPath: string;
    name: string;
    thumbnail: string;
    /** Second the deletion started. With `deletedAt` it identifies its recycle bin entry. */
    startedAt: number;
    deletedAt: number;
    size: number;
    /** Version deleted, `null` if it could not be read. */
    revision: FileRevision | null;
}

/** Another deletion of the same path is not restored in its place. */
export type DeletionRef = Pick<
    DeletedImageInfo,
    'originalPath' | 'startedAt' | 'deletedAt' | 'revision'
>;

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

export interface Restored {
    /** Version of the restored file, `null` if it could not be read. */
    revision: FileRevision | null;
    sidecarFailures: FileFailure[];
}

/**
 * Fails with `trash.nothingToRestore` when this deletion has left the recycle bin, and with
 * `file.exists` when the image would take over an `.xmp` that has appeared under its name.
 */
export async function restoreFromTrash(deletion: DeletionRef): Promise<Restored> {
    const { originalPath, startedAt, deletedAt, revision } = deletion;
    return await invoke<Restored>('restore_from_trash', {
        deletion: { originalPath, startedAt, deletedAt, revision }
    });
}

/** The whole deletion history; it persists across restarts. */
export async function getDeletedItems(): Promise<DeletedImageInfo[]> {
    return await invoke<DeletedImageInfo[]>('get_deleted_items');
}

/** Clears the deletion history. The files stay in the Windows recycle bin. */
export async function clearDeletedHistory(): Promise<void> {
    await invoke('clear_deleted_history');
}
