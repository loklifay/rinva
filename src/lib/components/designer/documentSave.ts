import type { CarriedMetadata, SavePayload } from '#lib/services/tauri/index.js';

export type DocumentWrite =
    { kind: 'save' } | { kind: 'export'; keepGps: boolean; keepPlaceNames: boolean };

/**
 * Metadata source for image writes and the export size probe: the document file (`imagePath`).
 * Export strips GPS and place names unless settings keep them.
 */
export function carriedMetadata(imagePath: string | null, write: DocumentWrite): CarriedMetadata {
    if (imagePath === null) return {};
    const carried: CarriedMetadata = { metadataFrom: imagePath };
    if (write.kind === 'export' && !write.keepGps) carried.stripGps = true;
    if (write.kind === 'export' && !write.keepPlaceNames) carried.stripPlaceNames = true;
    return carried;
}

export function documentSavePayload(
    imagePath: string | null,
    path: string,
    write: DocumentWrite,
    quality: number | null = null
): Omit<SavePayload, 'existing'> {
    return { path, format: null, quality, ...carriedMetadata(imagePath, write) };
}
