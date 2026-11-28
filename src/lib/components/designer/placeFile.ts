import { loadImage } from '#lib/services/tauri/index.js';
import { isReadableExtension, readableExtensions } from '#lib/services/extensions.js';
import type { DialogFilter } from '#lib/services/extensions.js';
import { convertToBase64, loadImageElement } from './imageLoader';

/** Place-file dialog filters: the formats the viewer opens. */
export async function placeFileFilters(label: string): Promise<DialogFilter[]> {
    return [{ name: label, extensions: await readableExtensions() }];
}

export async function isPlaceableFile(path: string): Promise<boolean> {
    const ext = path.split('.').pop() ?? '';
    return ext !== path && (await isReadableExtension(ext));
}

/** Decodes like the viewer, from a data URL; an asset URL would taint the canvas. */
export async function decodeFileImage(path: string): Promise<HTMLImageElement> {
    const image = await loadImage(path);
    const source = await convertToBase64(image.data, path);
    return new Promise((resolve, reject) => {
        loadImageElement(source, resolve, () => reject(new Error(`cannot decode ${path}`)));
    });
}
