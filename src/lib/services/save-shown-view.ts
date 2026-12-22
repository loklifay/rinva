import { get } from 'svelte/store';
import { isFileExists } from '#lib/errors.js';
import { t } from '#lib/i18n/index.js';
import { fileNameOf } from '#lib/paths.js';
import { saveImageAs, type ExistingDestination } from '#lib/services/tauri/index.js';
import { confirm } from '#lib/stores/confirm.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';

export interface ShownView {
    rotation: number;
    flipHorizontal: boolean;
    flipVertical: boolean;
    inverted: boolean;
    frameIndex: number;
}

/**
 * If another program changed the file since it was shown, asks first: the view would be applied to
 * a picture the user has not seen. `false` means the user declined, and the new version is shown.
 */
export async function saveShownView(path: string, view: ShownView): Promise<boolean> {
    const revision = imageStore.shownRevision;
    const write = (existing: ExistingDestination) =>
        saveImageAs(
            path,
            path,
            existing,
            view.rotation,
            view.flipHorizontal,
            view.flipVertical,
            view.inverted,
            view.frameIndex
        );

    const saved = await imageStore.writeFrom(path, async () => {
        try {
            await write(revision === null ? 'overwrite' : { replace: revision });
        } catch (error) {
            if (!isFileExists(error)) throw error;
            if (!(await confirmNewVersion(path))) return null;
            await write('overwrite');
        }
        return path;
    });
    if (saved === null) imageStore.contentChanged(path);
    return saved !== null;
}

function confirmNewVersion(path: string): Promise<boolean> {
    const labels = get(t);
    return confirm({
        title: labels('fileTransfer.changedTitle'),
        message: labels('dialogs.changedSinceShown', { values: { name: fileNameOf(path) } }),
        confirmLabel: labels('dialogs.applyToNewVersion'),
        variant: 'primary',
        icon: 'alert',
        tone: 'contrast'
    });
}
