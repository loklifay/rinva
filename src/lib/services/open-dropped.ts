import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { isArchivePath, isReadableExtension } from '#lib/services/extensions.js';
import { isDirectory } from '#lib/services/tauri/index.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

function extensionOf(path: string): string {
    return path.split('.').pop()?.toLowerCase() || '';
}

async function showCurrentImage() {
    const current = galleryStore.currentImage;
    if (current) await imageStore.load(current.path);
}

/** A later open made while the paths are checked wins over the drop. */
export async function openDropped(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const intent = galleryStore.claimOpen();
    const [path] = paths;
    const isFolder = await isDirectory(path);
    if (!galleryStore.isLatestOpen(intent)) return;

    if (isFolder) {
        if (!(await galleryStore.openDirectory(path))) return;
        await showCurrentImage();
        toast.success(get(t)('toast.folderOpened'));
        return;
    }
    if (paths.length > 1) {
        await openDroppedFiles(paths, intent);
        return;
    }

    const extension = extensionOf(path);
    const supported = (await isReadableExtension(extension)) || (await isArchivePath(path));
    if (!galleryStore.isLatestOpen(intent)) return;
    if (!supported) {
        toast.warning(get(t)('toast.unsupportedFormat', { values: { ext: extension } }));
        return;
    }
    await galleryStore.openFile(path);
    await showCurrentImage();
}

/** Only dropped files are navigable, unsupported ones are skipped silently. */
async function openDroppedFiles(paths: readonly string[], intent: number): Promise<void> {
    const readable = await Promise.all(paths.map((path) => isReadableExtension(extensionOf(path))));
    if (!galleryStore.isLatestOpen(intent)) return;

    const supported = paths.filter((_, index) => readable[index]);
    if (supported.length === 0) {
        toast.warning(get(t)('toast.unsupportedFormat', { values: { ext: '' } }));
        return;
    }

    const opened = await galleryStore.openPaths(supported);
    await showCurrentImage();
    if (opened > 0) toast.success(get(t)('toast.filesOpened', { values: { count: opened } }));
}
