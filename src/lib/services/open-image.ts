import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { errorText } from '#lib/errors.js';
import { openClipboardImage } from '#lib/services/tauri/index.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import type { ImageEntry } from '#lib/types/index.js';

/** Returns `false` when the folder listing does not contain the file (stale listing). */
export function openImage(path: string): boolean {
    if (!galleryStore.goToPath(path)) return false;
    void imageStore.load(path);
    return true;
}

export function openImageInViewer(path: string): boolean {
    if (!openImage(path)) return false;
    settingsStore.setViewMode('viewer');
    return true;
}

/** A file opened while the clipboard is still being read wins over the paste. */
export async function openFromClipboard(): Promise<void> {
    const intent = galleryStore.claimOpen();
    let entry: ImageEntry;
    try {
        entry = await openClipboardImage();
    } catch (e) {
        if (galleryStore.isLatestOpen(intent)) {
            toast.error(`${get(t)('toast.pasteFailed')}: ${errorText(e)}`);
        }
        return;
    }
    if (!galleryStore.isLatestOpen(intent)) return;
    galleryStore.openClipboard(entry);
    settingsStore.setViewMode('viewer');
    await imageStore.load(entry.path);
}
