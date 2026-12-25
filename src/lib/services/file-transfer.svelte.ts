import { get } from 'svelte/store';
import { open, save, type SaveDialogOptions } from '@tauri-apps/plugin-dialog';
import { t } from '#lib/i18n/index.js';
import { errorText, unknownVersion } from '#lib/errors.js';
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
import { deleteToTrash, offerLeftInTrash } from '#lib/services/trash.js';
import { askConflict, type ConflictOperation } from '#lib/stores/conflict.svelte.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { trashStore, type DeletionRef } from '#lib/stores/trash.svelte.js';
import { fileNameOf, joinPath, samePath, withFileName } from '#lib/paths.js';
import {
    runTransfer,
    type TransferDeps,
    type TransferDone,
    type TransferFailure,
    type TransferStep
} from './transfer';

export type TransferMode = 'copy' | 'move';

/**
 * Replaced files go to the trash. Each path keeps a stack of deletions, since it can be replaced
 * more than once in a batch and restores run newest first.
 */
export function replacedFiles(batch?: SidecarWarnings): ReplacedFiles {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- not rendered
    const deletions = new Map<string, DeletionRef[]>();
    const lastDeletion = (target: string) => deletions.get(target)?.at(-1);
    const restore: ReplacedFiles['restore'] = async (target, restoreBatch = batch) => {
        const deletion = lastDeletion(target);
        if (!deletion) throw new Error(`No deletion of ${target} to restore`);
        const revision = await trashStore.restoreItem(deletion, restoreBatch);
        deletions.get(target)?.pop();
        return revision;
    };
    const offerStranded: ReplacedFiles['offerStranded'] = (targets) =>
        offerLeftInTrash(targets.map(lastDeletion).filter((deletion) => deletion !== undefined));
    return {
        trash: async (target, expected) => {
            const deletion = await deleteToTrash(target, { batch, expected });
            deletions.set(target, [...(deletions.get(target) ?? []), deletion]);
        },
        restore,
        restoreAll: async (targets, restoreBatch) => {
            const returned: ReturnedFile[] = [];
            const stranded: string[] = [];
            for (const target of [...targets].reverse()) {
                try {
                    returned.unshift({ target, revision: await restore(target, restoreBatch) });
                } catch {
                    stranded.push(target);
                }
            }
            offerStranded(stranded);
            return returned;
        },
        offerStranded
    };
}

interface ReturnedFile {
    target: string;
    /** Version of the restored file, `null` if it could not be read. */
    revision: FileRevision | null;
}

interface ReplacedFiles extends Pick<TransferDeps, 'trash'> {
    restore(target: string, batch?: SidecarWarnings): Promise<FileRevision | null>;
    /**
     * Restores files given in replacement order, each on its own, and offers the ones left in the
     * trash again. Returns the restored ones in the same order.
     */
    restoreAll(targets: readonly string[], batch?: SidecarWarnings): Promise<ReturnedFile[]>;
    /** Reports files that a failed step left in the trash, with a retry. */
    offerStranded(targets: readonly string[]): void;
}

export function strandedIn(failed: readonly TransferFailure[]): string[] {
    return failed.flatMap(({ stranded }) => stranded);
}

/**
 * Undoes a transfer, moving a copy that replaced a file aside before restoring the original. A
 * result changed by another program stops the undo with `file.outdated`. `revisions` is keyed by
 * source, since two steps can publish under one target.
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
            const revision = revisions.get(item.source);
            if (mode === 'move') {
                const moved = await moveFile(item.target, item.source, revision);
                sidecarWarnings.add('leftBehind', moved.sidecarFailures);
                await replaced.restoreAll(item.replaced, sidecarWarnings);
            } else if (item.replaced.length > 0) {
                const aside = withFileName(item.target, await suggestFreeName(item.target));
                const moved = await moveFile(item.target, aside, revision);
                sidecarWarnings.add('leftBehind', moved.sidecarFailures);
                await replaced.restoreAll(item.replaced, sidecarWarnings);
                if (moved.revision === null) throw unknownVersion(aside);
                await deleteToTrash(aside, { ...trashOptions, expected: moved.revision });
            } else {
                await deleteToTrash(item.target, { ...trashOptions, expected: revision });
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
                    if (moved.revision) revisions.set(source, moved.revision);
                    return target;
                }
                const copy = samePath(source, target)
                    ? await duplicateFile(source)
                    : await copyFile(source, target);
                if (copy.revision) revisions.set(source, copy.revision);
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
        const undo = {
            icon: 'undo',
            label: translate('actions.undo'),
            run: () => undoTransfer(done, mode, revisions, replaced)
        } as const;
        // Without the version of every result, undo could take another program's file.
        const undoable = done.every(({ source }) => revisions.has(source));
        toast.success(
            translate(key, { values: { count: done.length } }),
            undoable ? { action: undo } : undefined
        );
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
        replaced.offerStranded(strandedIn(failed));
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
 * cancelled. Files in the way go to the trash through `replaced`.
 */
async function performResolvingConflict(
    step: TransferStep,
    operation: ConflictOperation,
    perform: TransferDeps['perform'],
    replaced = replacedFiles()
): Promise<TransferDone | null> {
    const outcome = await runTransfer([step], {
        operation,
        perform,
        suggestName: suggestFreeName,
        ...replaced,
        ask: askConflict
    });

    const [failure] = outcome.failed;
    if (failure) {
        replaced.offerStranded(failure.stranded);
        throw failure.error;
    }
    return outcome.done.at(0) ?? null;
}

/** A finished rename. Undo and redo act only on the versions the previous step left. */
export interface FileRename {
    path: string;
    /** Files in the way went to the trash. Undo brings them back. */
    replaced: boolean;
    undo(): Promise<void>;
    redo(): Promise<void>;
}

export async function renameResolvingConflict(
    path: string,
    newName: string
): Promise<FileRename | null> {
    const replaced = replacedFiles();
    let revision: FileRevision | null = null;
    const rename = async (source: string, target: string, expected?: FileRevision) => {
        const renamed = await renameFile(source, fileNameOf(target), expected);
        revision = renamed.revision;
        return renamed.path;
    };
    const done = await performResolvingConflict(
        { source: path, target: withFileName(path, newName) },
        'rename',
        (source, target) => rename(source, target),
        replaced
    );
    if (!done) return null;
    const renameBack = async (source: string, target: string) => {
        if (revision === null) throw unknownVersion(source);
        await rename(source, target, revision);
    };

    const newPath = done.target;
    let returned: ReturnedFile[] = [];
    return {
        path: newPath,
        replaced: done.replaced.length > 0,
        undo: async () => {
            await renameBack(newPath, path);
            returned = await replaced.restoreAll(done.replaced);
        },
        redo: async () => {
            const trashed: string[] = [];
            try {
                for (const { target, revision } of returned) {
                    if (revision === null) throw unknownVersion(target);
                    await replaced.trash(target, revision);
                    trashed.push(target);
                }
                await renameBack(path, newPath);
            } catch (error) {
                const untouched = returned.slice(trashed.length);
                returned = [...(await replaced.restoreAll(trashed)), ...untouched];
                throw error;
            }
        }
    };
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
    write: (target: string, existing: ExistingDestination) => Promise<unknown>,
    operation: ConflictOperation = 'save'
): Promise<string | null> {
    const done = await performResolvingConflict(
        { source, target: destination.path },
        operation,
        async (_source, target) => {
            await write(
                target,
                samePath(target, destination.path) ? destination.existing : 'refuse'
            );
            return target;
        }
    );
    return done?.target ?? null;
}
