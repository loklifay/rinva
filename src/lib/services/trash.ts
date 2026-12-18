import { listNames, SidecarWarnings } from '#lib/services/sidecar-warnings.js';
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
 * Restores every deletion on its own, since they are independent: one failure, such as a taken
 * name, does not stop the rest. Returns the failed ones and the first error.
 */
async function restoreEach(
    deletions: readonly DeletionRef[]
): Promise<{ failed: DeletionRef[]; error: unknown }> {
    const sidecarWarnings = new SidecarWarnings();
    const failed: DeletionRef[] = [];
    let error: unknown;
    try {
        for (const deletion of deletions) {
            try {
                await trashStore.restoreItem(deletion, sidecarWarnings);
            } catch (e) {
                failed.push(deletion);
                error ??= e;
            }
        }
        await showRestored(deletions.filter((deletion) => !failed.includes(deletion)));
    } finally {
        sidecarWarnings.show();
    }
    return { failed, error };
}

/** Only the restored files are checked, since rereading a large folder delays their return. */
async function showRestored(deletions: readonly DeletionRef[]): Promise<void> {
    if (deletions.length === 0) return;
    const paths = deletions.map(({ originalPath }) => originalPath);
    await galleryStore.syncOwnWrites(paths);
    galleryStore.returnToRestored(paths);
}

/** Returns `false` when the deletion history is empty. */
export async function restoreLastDeletion(): Promise<boolean> {
    const item = await trashStore.restoreLast();
    if (!item) return false;
    await showRestored([item]);
    return true;
}

export async function restoreDeletion(deletion: DeletionRef): Promise<FileRevision | null> {
    const revision = await trashStore.restoreItem(deletion);
    await showRestored([deletion]);
    return revision;
}

/**
 * {@link restoreDeletion} for undo: a failure is shown here and rethrown so the undo history does
 * not treat a failed restore as success.
 */
export async function restoreDeleted(deletion: DeletionRef): Promise<FileRevision | null> {
    try {
        return await restoreDeletion(deletion);
    } catch (error) {
        toast.error(`${get(t)('trash.restoreFailed')}: ${errorText(error)}`);
        throw error;
    }
}

/** Names files that a failed operation left in the trash and offers to restore them. */
export function offerLeftInTrash(deletions: readonly DeletionRef[]): void {
    if (deletions.length === 0) return;
    const translate = get(t);
    toast.error(
        translate('trash.leftInTrash', {
            values: {
                count: deletions.length,
                names: listNames(deletions.map(({ originalPath }) => originalPath))
            }
        }),
        {
            action: {
                icon: 'refresh',
                label: translate('trash.restoreRetry'),
                run: () => undoBatchDeletion(deletions)
            }
        }
    );
}

/**
 * Undo of a batch deletion outside the history: the files that did not come back are offered
 * again from the error toast.
 */
export async function undoBatchDeletion(deletions: readonly DeletionRef[]): Promise<void> {
    const { failed, error } = await restoreEach(deletions);
    if (failed.length === 0) return;
    const translate = get(t);
    toast.error(
        translate('trash.restoreFailedCount', {
            values: { count: failed.length, error: errorText(error) }
        }),
        {
            action: {
                icon: 'refresh',
                label: translate('trash.restoreRetry'),
                run: () => undoBatchDeletion(failed)
            }
        }
    );
}
