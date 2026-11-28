import {
    getArchiveExtensions,
    getSupportedExtensions,
    getTypeNames,
    getWritableExtensions
} from '#lib/services/tauri/index.js';

/**
 * Extension lists come from the backend so they cannot drift from it. The cache is
 * app-wide because the lists do not change at runtime.
 */
let readable: Promise<string[]> | null = null;
let writable: Promise<string[]> | null = null;
let archives: Promise<string[]> | null = null;
let types: Promise<Map<string, string>> | null = null;

/** A rejected promise is dropped so one startup failure is not cached until restart. */
function memoize<T>(load: () => Promise<T>, forget: () => void): Promise<T> {
    return load().catch((e) => {
        forget();
        throw e;
    });
}

export function readableExtensions(): Promise<string[]> {
    readable ??= memoize(getSupportedExtensions, () => {
        readable = null;
    });
    return readable;
}

export function archiveExtensions(): Promise<string[]> {
    archives ??= memoize(getArchiveExtensions, () => {
        archives = null;
    });
    return archives;
}

/** Whether the path opens as a folder of images rather than as a single image. */
export async function isArchivePath(path: string): Promise<boolean> {
    const dot = path.lastIndexOf('.');
    if (dot < 0) return false;
    return (await archiveExtensions()).includes(path.slice(dot + 1).toLowerCase());
}

export function writableExtensions(): Promise<string[]> {
    writable ??= memoize(getWritableExtensions, () => {
        writable = null;
    });
    return writable;
}

/** Localized type names by extension, as in Explorer's "Type" column. */
export function typeNames(): Promise<Map<string, string>> {
    types ??= memoize(
        async () => {
            const extensions = await readableExtensions();
            const names = await getTypeNames(extensions);
            return new Map(extensions.map((extension, i) => [extension, names[i] ?? '']));
        },
        () => {
            types = null;
        }
    );
    return types;
}

export interface DialogFilter {
    name: string;
    extensions: string[];
}

/** Open-dialog filter: readable formats plus archives. */
export async function openImageFilters(label: string): Promise<DialogFilter[]> {
    const [images, archives_] = await Promise.all([readableExtensions(), archiveExtensions()]);
    return [{ name: label, extensions: [...images, ...archives_] }];
}

/**
 * Save-dialog filter: one combined entry plus one per format, so the dialog sets the
 * extension when the file type changes.
 */
export async function saveImageFilters(label: string): Promise<DialogFilter[]> {
    const extensions = await writableExtensions();
    const groups = new Map<string, string[]>();

    for (const ext of extensions) {
        const name = formatLabel(ext);
        const group = groups.get(name);
        if (group) group.push(ext);
        else groups.set(name, [ext]);
    }

    return [
        { name: label, extensions },
        ...[...groups].map(([name, exts]) => ({ name, extensions: exts }))
    ];
}

function formatLabel(ext: string): string {
    switch (ext) {
        case 'jpg':
        case 'jpeg':
            return 'JPEG';
        case 'tif':
        case 'tiff':
            return 'TIFF';
        case 'ico':
            return 'ICO';
        case 'webp':
            return 'WebP';
        default:
            return ext.toUpperCase();
    }
}

export async function isReadableExtension(ext: string): Promise<boolean> {
    return (await readableExtensions()).includes(ext.toLowerCase());
}
