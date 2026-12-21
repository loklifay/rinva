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
    /** Copies replaced or edited since the scan, left in place. */
    outdated: string[];
    /** Sidecars of deleted copies that were left in place. */
    sidecarFailures: FileFailure[];
}

export async function deleteDuplicates(
    copies: Pick<DuplicateImage, 'path' | 'revision'>[]
): Promise<DeleteDuplicatesOutcome> {
    return await invoke<DeleteDuplicatesOutcome>('delete_duplicates', { copies });
}
