import { isFileOutdated } from '#lib/errors.js';
import type { CarriedMetadata, FileRevision, SavePayload } from '#lib/services/tauri/index.js';

export type DocumentWrite =
    { kind: 'save' } | { kind: 'export'; keepGps: boolean; keepPlaceNames: boolean };

/** The document's file and the version its pixels came from, `null` if unknown. */
export interface DocumentSource {
    path: string;
    revision: FileRevision | null;
}

/**
 * Metadata source for image writes and the export size probe: the document file. Export strips
 * GPS and place names unless settings keep them.
 */
export function carriedMetadata(
    source: DocumentSource | null,
    write: DocumentWrite
): CarriedMetadata {
    if (source === null) return {};
    const carried: CarriedMetadata = { metadataFrom: source.path };
    if (source.revision !== null) carried.metadataRevision = source.revision;
    if (write.kind === 'export' && !write.keepGps) carried.stripGps = true;
    if (write.kind === 'export' && !write.keepPlaceNames) carried.stripPlaceNames = true;
    return carried;
}

export function documentSavePayload(
    source: DocumentSource | null,
    path: string,
    write: DocumentWrite,
    quality: number | null = null
): Omit<SavePayload, 'existing'> {
    return { path, format: null, quality, ...carriedMetadata(source, write) };
}

/**
 * When another program replaced the file, whose metadata would describe another picture, the result
 * goes without metadata and `metadataLost` is set.
 */
export async function writeDocumentImage(
    payload: SavePayload,
    write: (payload: SavePayload) => Promise<FileRevision | null>
): Promise<{ file: FileRevision | null; metadataLost: boolean }> {
    try {
        return { file: await write(payload), metadataLost: false };
    } catch (error) {
        if (!isFileOutdated(error) || payload.metadataFrom === undefined) throw error;
        const { path, format, quality, existing, requestId } = payload;
        const file = await write({ path, format, quality, existing, requestId });
        return { file, metadataLost: true };
    }
}
