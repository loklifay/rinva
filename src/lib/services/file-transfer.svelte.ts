import { get } from 'svelte/store';
import { open, save, type SaveDialogOptions } from '@tauri-apps/plugin-dialog';
import { t } from '#lib/i18n/index.js';
import { errorText } from '#lib/errors.js';
import {
    copyFile,
    destinationRevision,
    duplicateFile,
    moveFile,
    renameFile,
    suggestFreeName,
    type ExistingDestination,
    type FileRevision
} from '#lib/services/tauri/index.js';
import { SidecarWarnings } from '#lib/services/sidecar-warnings.js';
import { BatchRun } from '#lib/services/batch-run.svelte.js';
import { deleteToTrash } from '#lib/services/trash.js';
import { askConflict, type ConflictOperation } from '#lib/stores/conflict.svelte.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { trashStore, type DeletionRef } from '#lib/stores/trash.svelte.js';
import { fileNameOf, joinPath, samePath, withFileName } from '#lib/paths.js';
import { runTransfer, type TransferDeps, type TransferDone, type TransferStep } from './transfer';

export type TransferMode = 'copy' | 'move';

/**
 * Replaced files go to the trash. Each path keeps a stack of deletions, since it can be replaced
 * more than once in a batch and restores run newest first.
 */
export function replacedFiles(batch?: SidecarWarnings): ReplacedFiles {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- not rendered
    const deletions = new Map<string, DeletionRef[]>();
    return {
        trash: async (target) => {
            const deletion = await deleteToTrash(target, { batch });
            deletions.set(target, [...(deletions.get(target) ?? []), deletion]);
        },
        restore: async (target, restoreBatch = batch) => {
            const deletion = deletions.get(target)?.at(-1);
            if (!deletion) throw new Error(`No deletion of ${target} to restore`);
            await trashStore.restoreItem(deletion, restoreBatch);
            deletions.get(target)?.pop();
        }
    };
}

interface ReplacedFiles extends Pick<TransferDeps, 'trash'> {
    restore(target: string, batch?: SidecarWarnings): Promise<void>;
}

/**
 * Undoes a transfer. A copy that replaced a file is first moved to a free name, so the
 * original can be restored from the trash to its path. Each result is touched only while it is
 * still the version the transfer produced (`revisions`, by target); a replaced or edited one
 * stops the undo with `file.outdated`.
 */
async function undoTransfer(
    done: readonly TransferDone[],
    mode: TransferMode,
    revisions: ReadonlyMap<string, FileRevision>,
    replaced: ReplacedFiles
): Promise<void> {
    const sidecarWarnings = new SidecarWarnings();
    const trashOptions = { withPreview: false, batch: sidecarWarnings };
    try {
        for (const item of [...done].reverse()) {
            const revision = revisions.get(item.target);
            if (mode === 'move') {
                const moved = await moveFile(item.target, item.source, revision);
                sidecarWarnings.add('leftBehind', moved.sidecarFailures);
            } else if (item.replaced.length > 0) {
                const aside = withFileName(item.target, await suggestFreeName(item.target));
                const moved = await moveFile(item.target, aside, revision);
                sidecarWarnings.add('leftBehind', moved.sidecarFailures);
                await deleteToTrash(aside, { ...trashOptions, expected: moved.revision });
            } else {
                await deleteToTrash(item.target, { ...trashOptions, expected: revision });
            }
            for (const path of [...item.replaced].reverse()) {
                await replaced.restore(path, sidecarWarnings);
            }
        }
        toast.info(get(t)('toast.undone'));
    } catch (e) {
        toast.error(`${get(t)('fileTransfer.undoFailed')}: ${errorText(e)}`);
    } finally {
        sidecarWarnings.show();
        await galleryStore.syncDirectory();
    }
}

/**
 * Copies or moves files into a folder, asking about each name collision. A copy into the
 * same folder duplicates the file; a move into the same folder does nothing.
 */
export async function transferFiles(
    paths: readonly string[],
    destination: string,
    mode: TransferMode
): Promise<void> {
    const translate = get(t);
    const steps = paths
        .map((source) => ({ source, target: joinPath(destination, fileNameOf(source)) }))
        .filter((step) => mode === 'copy' || !samePath(step.source, step.target));
    if (steps.length === 0) return;

    settingsStore.addRecentDestination(destination);
    const run = new BatchRun();
    run.start(
        steps.length,
        translate(mode === 'copy' ? 'fileTransfer.copying' : 'fileTransfer.moving')
    );

    const sidecarWarnings = new SidecarWarnings();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read only by the undo action
    const revisions = new Map<string, FileRevision>();
    const replaced = replacedFiles(sidecarWarnings);
    let outcome;
    try {
        outcome = await runTransfer(steps, {
            operation: mode,
            perform: async (source, target) => {
                if (mode === 'move') {
                    const moved = await moveFile(source, target);
                    sidecarWarnings.add('leftBehind', moved.sidecarFailures);
                    revisions.set(target, moved.revision);
                    return target;
                }
                const copy = samePath(source, target)
                    ? await duplicateFile(source)
                    : await copyFile(source, target);
                revisions.set(copy.path, copy.revision);
                return copy.path;
            },
            suggestName: suggestFreeName,
            ...replaced,
            ask: askConflict,
            stopped: () => run.cancelled,
            onProgress: (done) => {
                run.progress = done;
            }
        });
    } finally {
        run.finish();
    }

    await galleryStore.syncDirectory();

    const { done, skipped, failed } = outcome;
    if (done.length > 0) {
        const key = mode === 'copy' ? 'fileTransfer.copied' : 'toast.filesMoved';
        toast.success(translate(key, { values: { count: done.length } }), {
            action: {
                icon: 'undo',
                label: translate('actions.undo'),
                run: () => undoTransfer(done, mode, revisions, replaced)
            }
        });
    }
    sidecarWarnings.show();
    if (skipped > 0) {
        toast.info(translate('fileTransfer.skipped', { values: { count: skipped } }));
    }
    if (failed.length > 0) {
        toast.error(
            translate('fileTransfer.failed', {
                values: { count: failed.length, error: errorText(failed[0].error) }
            })
        );
    }
}

export async function chooseDestination(): Promise<string | null> {
    const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: settingsStore.state.recentDestinations[0]
    });
    return typeof selected === 'string' ? selected : null;
}

export async function transferToChosenFolder(
    paths: readonly string[],
    mode: TransferMode
): Promise<void> {
    const destination = await chooseDestination();
    if (destination) await transferFiles(paths, destination, mode);
}

export async function duplicateFiles(paths: readonly string[]): Promise<void> {
    const translate = get(t);
    const created: string[] = [];
    let failure: unknown = null;

    for (const path of paths) {
        try {
            created.push((await duplicateFile(path)).path);
        } catch (e) {
            failure = e;
        }
    }

    if (created.length > 0) {
        await galleryStore.syncDirectory();
        toast.success(
            created.length === 1
                ? translate('fileTransfer.duplicated', {
                      values: { name: fileNameOf(created[0]) }
                  })
                : translate('fileTransfer.copied', { values: { count: created.length } })
        );
    }
    if (failure !== null) {
        toast.error(`${translate('fileTransfer.duplicateFailed')}: ${errorText(failure)}`);
    }
}

/**
 * Runs one operation, asking about a name collision. Returns `null` if the user skipped or
 * cancelled. `replaced` means the previous file went to the trash.
 */
async function performResolvingConflict(
    step: TransferStep,
    operation: ConflictOperation,
    perform: TransferDeps['perform']
): Promise<{ path: string; replaced: boolean } | null> {
    const outcome = await runTransfer([step], {
        operation,
        perform,
        suggestName: suggestFreeName,
        ...replacedFiles(),
        ask: askConflict
    });

    const [failure] = outcome.failed;
    if (failure) throw failure.error;
    const [done] = outcome.done;
    return done ? { path: done.target, replaced: done.replaced.length > 0 } : null;
}

export async function renameResolvingConflict(
    path: string,
    newName: string
): Promise<{ path: string; replaced: boolean } | null> {
    return await performResolvingConflict(
        { source: path, target: withFileName(path, newName) },
        'rename',
        (source, target) => renameFile(source, fileNameOf(target))
    );
}

/** A name to write under and what the write does with a file already there. */
export interface SaveTarget {
    path: string;
    existing: ExistingDestination;
}

/**
 * Shows the system save dialog. The file under the chosen name is identified as soon as the
 * dialog closes: the dialog's consent to replace covers that version only.
 */
export async function chooseSaveTarget(options: SaveDialogOptions): Promise<SaveTarget | null> {
    const path = await save(options);
    if (!path) return null;
    const revision = await destinationRevision(path);
    return { path, existing: revision === null ? 'refuse' : { replace: revision } };
}

/**
 * Writes under a name from the save dialog, which confirms only the image it asked about. Any
 * other file there fails with `file.exists` and is asked about.
 */
export async function writeResolvingConflict(
    source: string,
    destination: SaveTarget,
    write: (target: string, existing: ExistingDestination) => Promise<unknown>
): Promise<string | null> {
    const done = await performResolvingConflict(
        { source, target: destination.path },
        'save',
        async (_source, target) => {
            await write(
                target,
                samePath(target, destination.path) ? destination.existing : 'refuse'
            );
            return target;
        }
    );
    return done?.path ?? null;
}
