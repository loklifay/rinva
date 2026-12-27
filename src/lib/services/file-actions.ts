import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { dismissToast, toast } from '#lib/stores/toast.svelte.js';
import { errorText } from '#lib/errors.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { withFileName } from '#lib/paths.js';
import { deleteToTrash, restoreDeleted } from '#lib/services/trash.js';
import {
    copyFilesToClipboard,
    copyImageToClipboard,
    copyToClipboard,
    cutFilesToClipboard,
    openInExplorer,
    openWithChooser,
    type ClipboardCopySettings,
    type FileRevision
} from '#lib/services/tauri/index.js';

async function announce(action: () => Promise<void>, successKey: string, failureKey: string) {
    const translate = get(t);
    try {
        await action();
        toast.success(translate(successKey));
    } catch (e) {
        toast.error(`${translate(failureKey)}: ${errorText(e)}`);
    }
}

function copySettings(): ClipboardCopySettings {
    const { anonymizeCopyName, copyFormat, copyWebpQuality, copyWebpFormats, copyWebpOnlySmaller } =
        settingsStore.state.behavior;
    return {
        anonymizeCopyName,
        copyFormat,
        copyWebpQuality,
        copyWebpFormats: [...copyWebpFormats],
        copyWebpOnlySmaller
    };
}

export function copyImageWithToast(path: string): Promise<void> {
    return announce(
        () => copyImageToClipboard(path, copySettings()),
        'toast.copiedToClipboard',
        'toast.copyFailed'
    );
}

/** Re-encoding many files takes long, and until it ends a paste gives the old clipboard. */
const COPY_NOTICE_DELAY = 500;

export async function copyFilesWithToast(paths: readonly string[]): Promise<void> {
    const translate = get(t);
    const values = { count: paths.length };
    let notice: number | null = null;
    const delay = setTimeout(() => {
        notice = toast.info(translate('toast.copyingFiles', { values }), { duration: 0 });
    }, COPY_NOTICE_DELAY);
    try {
        await copyFilesToClipboard(paths, copySettings());
        toast.success(translate('toast.copiedFilesToClipboard', { values }));
    } catch (e) {
        toast.error(`${translate('toast.copyFailed')}: ${errorText(e)}`);
    } finally {
        clearTimeout(delay);
        if (notice !== null) dismissToast(notice);
    }
}

/** Cuts the files for pasting in Explorer, which moves them. */
export async function cutFilesWithToast(paths: readonly string[]): Promise<void> {
    const translate = get(t);
    try {
        await cutFilesToClipboard(paths, settingsStore.state.behavior.cutWithSidecars);
        toast.success(translate('toast.filesCut', { values: { count: paths.length } }));
    } catch (e) {
        toast.error(`${translate('toast.cutFailed')}: ${errorText(e)}`);
    }
}

export function copyPathWithToast(path: string): Promise<void> {
    return announce(() => copyToClipboard(path), 'toast.pathCopied', 'toast.copyFailed');
}

/** Silent on success and on cancelling the app chooser. */
export async function openWithChooserReporting(path: string): Promise<void> {
    const translate = get(t);
    try {
        await openWithChooser(path);
    } catch (e) {
        toast.error(`${translate('toast.openFailed')}: ${errorText(e)}`);
    }
}

/** Returns whether the delete succeeded. `expected` refuses another version of the file. */
export async function deleteImageToTrashWithToast(
    path: string,
    expected?: FileRevision
): Promise<boolean> {
    const translate = get(t);
    try {
        const info = await deleteToTrash(path, { expected });
        galleryStore.removeImage(path);
        toast.success(translate('toast.movedToTrash'), {
            action: {
                icon: 'undo',
                label: translate('actions.undo'),
                run: async () => {
                    await restoreDeleted(info);
                }
            }
        });
        return true;
    } catch (e) {
        toast.error(`${translate('toast.deleteFailed')}: ${errorText(e)}`);
        return false;
    }
}

/**
 * Save dialog suggestion: `name` in the current image's folder. A cache copy (archive, clipboard)
 * gets the bare name, so the dialog keeps its last folder.
 */
export function besideCurrentImage(name: string): string {
    const image = galleryStore.currentImage;
    if (!image || galleryStore.readOnly) return name;
    return withFileName(image.path, name);
}

export async function revealInExplorerReporting(path: string): Promise<void> {
    const translate = get(t);
    try {
        await openInExplorer(path);
    } catch (e) {
        toast.error(`${translate('toast.openExplorerFailed')}: ${errorText(e)}`);
    }
}
