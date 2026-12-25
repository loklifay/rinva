import { get } from 'svelte/store';
import { isFileExists } from '#lib/errors.js';
import { t } from '#lib/i18n/index.js';
import { fileNameOf } from '#lib/paths.js';
import {
    destinationRevision,
    saveImageAs,
    type ExistingDestination,
    type FileRevision
} from '#lib/services/tauri/index.js';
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
 * Asks before writing over any version but the shown one. `false` means the user declined, and the
 * new version is shown.
 */
export async function saveShownView(path: string, view: ShownView): Promise<boolean> {
    const shownRevision = imageStore.shownRevision;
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
        let accepted: FileRevision | null = shownRevision;
        for (;;) {
            let found: FileRevision | null = null;
            if (accepted !== null) {
                try {
                    await write({ replace: accepted });
                    return path;
                } catch (error) {
                    if (!isFileExists(error)) throw error;
                    found = error.params.revision ?? null;
                }
            }
            // Read before the question, which covers only this version.
            found ??= await destinationRevision(path);
            if (found === null) {
                await write('refuse');
                return path;
            }
            if (!(await confirmNewVersion(path))) return null;
            accepted = found;
        }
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
