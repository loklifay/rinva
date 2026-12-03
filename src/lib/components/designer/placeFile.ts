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

/**
 * Decodes like the viewer, from a data URL; an asset URL would taint the canvas. `admit` sees the
 * size before the pixels are read and rejects the file by returning `false`.
 */
export async function decodeFileImage(
    path: string,
    admit: (width: number, height: number) => boolean = () => true
): Promise<HTMLImageElement> {
    const image = await loadImage(path);
    if (!admit(image.width, image.height)) {
        throw new Error(`${path} (${image.width}×${image.height}) does not fit the memory budget`);
    }
    const source = await convertToBase64(image.data, path);
    return new Promise((resolve, reject) => {
        loadImageElement(source, resolve, () => reject(new Error(`cannot decode ${path}`)));
    });
}
