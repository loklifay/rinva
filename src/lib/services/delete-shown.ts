import { get } from 'svelte/store';
import { errorText, isFileOutdated, unknownVersion } from '#lib/errors.js';
import { t } from '#lib/i18n/index.js';
import { destinationRevision, type FileRevision } from '#lib/services/tauri/index.js';
import { deleteToTrash, restoreDeleted } from '#lib/services/trash.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { historyStore } from '#lib/stores/history.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import type { DeletionRef } from '#lib/stores/trash.svelte.js';

let deleting = false;

/**
 * Does nothing while the frame is still loading or another delete runs. A file that failed to load
 * is deleted too.
 */
export async function deleteShownImage(onBusy: (busy: boolean) => void): Promise<void> {
    const path = galleryStore.currentImage?.path;
    if (!path || deleting) return;
    const shown = imageStore.shows(path);
    if (!shown && !imageStore.failedToLoad(path)) return;
    const shownRevision = shown ? imageStore.shownRevision : null;

    deleting = true;
    onBusy(true);
    try {
        const expected = shownRevision ?? (await destinationRevision(path).catch(() => null));
        await deleteWithUndo(path, expected ?? undefined);
    } catch (e) {
        reportFailure(e);
        if (isFileOutdated(e)) imageStore.contentChanged(path);
    } finally {
        deleting = false;
        onBusy(false);
    }
}

/** Redo deletes only the file undo restored, and the next undo restores that deletion. */
async function deleteWithUndo(path: string, expected: FileRevision | undefined): Promise<void> {
    let deletion = await deleteAndShowNext(path, expected);
    let restored: FileRevision | null = null;

    const historyId = historyStore.push({
        type: 'delete',
        undo: async () => {
            restored = await restoreDeleted(deletion);
        },
        redo: async () => {
            try {
                if (restored === null) throw unknownVersion(path);
                deletion = await deleteAndShowNext(path, restored);
            } catch (e) {
                reportFailure(e);
                throw e;
            }
        }
    });

    const translate = get(t);
    toast.success(translate('toast.movedToTrash'), {
        action: {
            icon: 'undo',
            label: translate('actions.undo'),
            run: async () => {
                await historyStore.undoEntry(historyId);
            }
        }
    });
}

async function deleteAndShowNext(
    path: string,
    expected: FileRevision | undefined
): Promise<DeletionRef> {
    const deletion = await deleteToTrash(path, { expected });
    galleryStore.removeImage(path);
    const next = galleryStore.currentImage;
    if (next) await imageStore.load(next.path);
    else imageStore.clear();
    return deletion;
}

function reportFailure(error: unknown) {
    toast.error(`${get(t)('toast.deleteFailed')}: ${errorText(error)}`);
}
