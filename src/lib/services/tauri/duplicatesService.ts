import { invoke } from '@tauri-apps/api/core';
import type { DuplicateHashMethod } from '#lib/types/index.js';
import type { FileRevision } from './fileService';
import type { FileFailure } from './metadataService';

/** Candidate file as sent by the backend; previews are requested separately. */
export interface DuplicateImage {
    path: string;
    name: string;
    size: number;
    /** Modification time in Unix seconds. */
    modified: number;
    width: number;
    height: number;
    isBest: boolean;
    /** Place in the group from the copy to keep (0) onwards, ranked by the backend. */
    rank: number;
    /** The version the scan compared. Deletion refuses a file replaced or edited since. */
    revision: FileRevision;
    /** Opaque content generation, which deletion checks together with the version. */
    epoch: string;
    /** Versions of the sidecars, which deletion takes along and checks the same way. */
    sidecars: { fullName: FileRevision | null; baseName: FileRevision | null };
}

/** `pixels` means the decoded rasters are identical, so the copy is safe to delete unreviewed. */
export type DuplicateMatchType = 'exact' | 'pixels' | 'similar';

export interface DuplicateGroup {
    id: number;
    images: DuplicateImage[];
    matchType: DuplicateMatchType;
    similarity: number;
}

export interface DuplicateScan {
    groups: DuplicateGroup[];
    unreadFolders: number;
}

export type ScanPhase = 'scanning' | 'hashing' | 'comparing' | 'verifying' | 'done';

export interface ScanProgress {
    phase: ScanPhase;
    current: number;
    total: number;
}

export interface ScanRequest {
    directory: string;
    includeSubfolders: boolean;
    hashMethod: DuplicateHashMethod;
    similarityThreshold: number;
    minFileSize: number;
}

export const DUPLICATE_PROGRESS_EVENT = 'duplicate-progress';

/** `requestId` is the cancellation key. */
export async function scanDuplicates(
    requestId: number,
    request: ScanRequest
): Promise<DuplicateScan> {
    return await invoke<DuplicateScan>('scan_duplicates', { requestId, request });
}

export interface DeleteDuplicatesOutcome {
    /** Copies that could not be deleted; empty when all were deleted. */
    failed: string[];
    /** Copies to delete or to keep that changed or disappeared since the scan. */
    outdated: string[];
    /** Copies left in place because no up-to-date copy of their group would remain. */
    withheld: string[];
    /** Sidecars of deleted copies that were left in place. */
    sidecarFailures: FileFailure[];
}

export type DuplicateCopy = Pick<DuplicateImage, 'path' | 'revision' | 'epoch' | 'sidecars'>;

export interface GroupDeletion {
    keep: DuplicateCopy[];
    delete: DuplicateCopy[];
}

export async function deleteDuplicates(groups: GroupDeletion[]): Promise<DeleteDuplicatesOutcome> {
    return await invoke<DeleteDuplicatesOutcome>('delete_duplicates', { groups });
}
