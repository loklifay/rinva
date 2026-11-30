import { SidecarWarnings } from '#lib/services/sidecar-warnings.js';
import { generateThumbnail, type FileRevision } from '#lib/services/tauri/index.js';
import { discardThumbUrl } from '#lib/services/thumbnail-cache.js';
import { errorText } from '#lib/errors.js';
import { t } from '#lib/i18n/index.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { trashStore, type DeletedImageInfo, type DeletionRef } from '#lib/stores/trash.svelte.js';
import { get } from 'svelte/store';

/** The trash preview is stored as a data: URL because a blob URL dies on WebView reload. */
async function blobUrlToDataUrl(url: string): Promise<string> {
    const blob = await (await fetch(url)).blob();
    return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}

/**
 * Moves a file to the trash with a history preview; a preview failure does not abort the
 * delete. `withPreview: false` is for batches. `expected` refuses another version of the file.
 */
export async function deleteToTrash(
    path: string,
    options?: { withPreview?: boolean; batch?: SidecarWarnings; expected?: FileRevision }
): Promise<DeletedImageInfo> {
    let thumbnail = '';

    if (options?.withPreview !== false) {
        try {
            const thumbResult = await generateThumbnail(path, 150, 150);
            if (thumbResult.data) {
                thumbnail = await blobUrlToDataUrl(thumbResult.data);
                discardThumbUrl(thumbResult.data);
            }
        } catch {}
    }

    return await trashStore.addDeletedItem(
        path,
        thumbnail,
        settingsStore.state.trash.maxItems,
        options?.batch,
        options?.expected
    );
}

/**
 * A failure is shown here and rethrown so the undo history does not treat a failed
 * restore as success.
 */
export async function restoreDeleted(deletions: readonly DeletionRef[]): Promise<void> {
    const sidecarWarnings = new SidecarWarnings();
    try {
        for (const deletion of deletions) {
            await trashStore.restoreItem(deletion, sidecarWarnings);
        }
        await galleryStore.syncDirectory();
    } catch (e) {
        toast.error(`${get(t)('trash.restoreFailed')}: ${errorText(e)}`);
        throw e;
    } finally {
        sidecarWarnings.show();
    }
}
