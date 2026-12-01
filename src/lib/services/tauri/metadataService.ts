import { invoke } from '@tauri-apps/api/core';
import type { BackendError } from '#lib/errors.js';

/** Photo captions: read from XMP, IPTC IIM and EXIF together, written to XMP. */
export interface ImageMetadata {
    title: string;
    description: string;
    creators: string[];
    keywords: string[];
    copyright: string;
    headline: string;
    instructions: string;
    city: string;
    state: string;
    country: string;
    credit: string;
    source: string;
}

/** Empty captions: the editor's initial state and the result of a failed read. */
export function emptyMetadata(): ImageMetadata {
    return {
        title: '',
        description: '',
        creators: [],
        keywords: [],
        copyright: '',
        headline: '',
        instructions: '',
        city: '',
        state: '',
        country: '',
        credit: '',
        source: ''
    };
}

/** All fields are empty, so the panel has nothing to show. */
export function isMetadataEmpty(metadata: ImageMetadata): boolean {
    return Object.values(metadata).every((value) =>
        Array.isArray(value) ? value.length === 0 : value === ''
    );
}

export async function getMetadata(path: string): Promise<ImageMetadata> {
    return await invoke<ImageMetadata>('get_metadata', { path });
}

/** Writes only the patched fields over the captions the file has at the moment of the write. */
export async function setMetadata(path: string, patch: MetadataPatch): Promise<void> {
    return await invoke('set_metadata', { path, patch });
}

/**
 * Edit of a list that may differ between files of a batch: every file ends up with the
 * `add` values and none with the `remove` values; other values are kept.
 */
export interface ListEdit {
    add: string[];
    remove: string[];
}

/** Caption edit for one file or a batch. A missing or `null` field is left untouched. */
export interface MetadataPatch {
    title?: string | null;
    description?: string | null;
    creators?: ListEdit | null;
    keywords?: ListEdit | null;
    copyright?: string | null;
    headline?: string | null;
    instructions?: string | null;
    city?: string | null;
    state?: string | null;
    country?: string | null;
    credit?: string | null;
    source?: string | null;
}

/** A file the batch edit did not change, with the command error as the reason. */
export interface FileFailure {
    path: string;
    error: BackendError;
}

/**
 * What a batch edit command did with its chunk. Paths in neither list were not attempted: the
 * batch was cancelled before reaching them.
 */
export interface BatchEditOutcome {
    written: string[];
    failures: FileFailure[];
    cancelled: boolean;
}

export async function getMetadataBatch(
    requestId: number,
    paths: string[]
): Promise<ImageMetadata[]> {
    return await invoke<ImageMetadata[]>('get_metadata_batch', { requestId, paths });
}

export async function updateMetadata(
    requestId: number,
    paths: string[],
    patch: MetadataPatch
): Promise<BatchEditOutcome> {
    return await invoke<BatchEditOutcome>('update_metadata', { requestId, paths, patch });
}
