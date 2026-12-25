import {
    isCancelled,
    isFileExists,
    isFileOutdated,
    isSidecarShared,
    type BackendError
} from '#lib/errors.js';
import { fileNameOf, samePath, withFileName } from '#lib/paths.js';
import type { FileRevision } from '#lib/services/tauri/index.js';
import type {
    ConflictAnswer,
    ConflictOperation,
    ConflictQuestion
} from '#lib/stores/conflict.svelte.js';

export interface TransferStep {
    source: string;
    target: string;
}

export interface TransferDeps {
    operation: ConflictOperation;
    /**
     * The operation, failing with `file.exists` or `file.sidecarShared`. Returns the final path.
     */
    perform(source: string, target: string): Promise<string>;
    suggestName(target: string): Promise<string>;
    /** Fails with `file.outdated` if the file at `target` is not `expected`. */
    trash(target: string, expected: FileRevision): Promise<void>;
    restore(target: string): Promise<unknown>;
    ask(question: ConflictQuestion): Promise<ConflictAnswer>;
    /** Whether a later step still has to read `occupied`. */
    stillNeeded?(occupied: string): boolean;
    onProgress?(done: number, total: number): void;
    stopped?(): boolean;
    /** The first entry in `failed` starts no further steps. */
    stopOnFailure?: boolean;
    /**
     * More than one only for CPU-bound operations; parallel copies on an HDD slow each other down.
     */
    concurrency?: number;
}

export interface TransferDone {
    source: string;
    target: string;
    /** Occupied files this step sent to the trash, in replacement order. */
    replaced: string[];
}

export interface TransferFailure {
    source: string;
    error: unknown;
    /** Files replaced for this step that could not be restored from the trash. */
    stranded: string[];
}

export interface TransferOutcome {
    done: TransferDone[];
    skipped: number;
    failed: TransferFailure[];
    cancelled: boolean;
}

type StandingAnswer = 'replace' | 'skip' | 'rename';

/** The target's `.xmp` sidecar can be the occupied file; the backend names it in the `name` param. */
function occupiedPath(target: string, { params }: BackendError): string {
    return params.name ? withFileName(target, params.name) : target;
}

interface Conflict {
    /** The file in the way: the occupant of the name, or the image the sidecar would be shared with. */
    occupied: string;
    /** Version the user is asked about. Without it nothing is replaced. */
    revision?: FileRevision;
    /** Why "Replace" cannot resolve the conflict, shown by the question. */
    irreplaceable?: Pick<ConflictQuestion, 'sharedSidecar' | 'folder' | 'unprocessed'>;
}

/** `null` when the failure is not a question for the user. */
function conflictOf(target: string, error: unknown): Conflict | null {
    if (isFileExists(error)) {
        const occupied = occupiedPath(target, error);
        if (error.params.folder) return { occupied, irreplaceable: { folder: true } };
        return { occupied, revision: error.params.revision };
    }
    if (isSidecarShared(error)) {
        return {
            occupied: occupiedPath(target, error),
            irreplaceable: { sharedSidecar: error.params.sidecar ?? '' }
        };
    }
    return null;
}

/**
 * Runs file operations; an occupied name is detected from the operation's own failure and
 * asked about. A failed step restores replaced files. With `concurrency` above one,
 * questions stay sequential and `done` is in completion order.
 */
export async function runTransfer(
    steps: readonly TransferStep[],
    deps: TransferDeps
): Promise<TransferOutcome> {
    const outcome: TransferOutcome = { done: [], skipped: 0, failed: [], cancelled: false };
    let standing: StandingAnswer | null = null;
    let questions: Promise<unknown> = Promise.resolve();
    let next = 0;
    let finished = 0;

    /**
     * `null` when the batch was cancelled while the question waited in the queue. `askAgain` means
     * a standing "Replace" does not cover this occupant.
     */
    const resolveConflict = (
        index: number,
        source: string,
        target: string,
        conflict: Conflict,
        askAgain: boolean
    ): Promise<{ action: StandingAnswer; newName: string | null } | null> => {
        const answer = questions.then(async () => {
            if (outcome.cancelled) return null;
            const replaceable = conflict.irreplaceable === undefined && !askAgain;
            if (standing && (replaceable || standing !== 'replace')) {
                return { action: standing, newName: null };
            }
            const reply = await deps.ask({
                source,
                target: conflict.occupied,
                operation: deps.operation,
                suggestedName: await deps.suggestName(target).catch(() => fileNameOf(target)),
                batch: index < steps.length - 1,
                ...conflict.irreplaceable
            });
            if (reply.action === 'cancel') {
                outcome.cancelled = true;
                return null;
            }
            if (reply.applyToAll) standing = reply.action;
            return {
                action: reply.action,
                newName: reply.action === 'rename' ? reply.newName : null
            };
        });
        questions = answer.catch(() => {});
        return answer;
    };

    const halted = () => deps.stopOnFailure === true && outcome.failed.length > 0;

    const worker = async (): Promise<void> => {
        while (!outcome.cancelled && !halted() && next < steps.length) {
            if (deps.stopped?.()) {
                outcome.cancelled = true;
                return;
            }
            const index = next++;
            if (!(await runStep(index, steps[index]))) {
                outcome.cancelled = true;
                return;
            }
            finished += 1;
            deps.onProgress?.(finished, steps.length);
        }
    };

    /** `false` when this step aborted the whole batch. */
    const runStep = async (index: number, step: TransferStep): Promise<boolean> => {
        let target = step.target;
        const replaced: string[] = [];
        let askAgain = false;
        /** Already repeated once for an occupant without a version. */
        let repeated = false;

        /** Restores replaced files from the trash so neither the old nor the new file is lost. */
        const abandon = async (error?: unknown): Promise<void> => {
            const stranded: string[] = [];
            let restoreError: unknown;
            for (const path of [...replaced].reverse()) {
                try {
                    await deps.restore(path);
                } catch (e) {
                    stranded.push(path);
                    restoreError = e;
                }
            }
            if (error !== undefined || stranded.length > 0) {
                outcome.failed.push({
                    source: step.source,
                    error: error ?? restoreError,
                    stranded
                });
            }
        };

        for (;;) {
            // Another parallel step may have cancelled the batch while this one awaited `trash`.
            if (outcome.cancelled || deps.stopped?.()) {
                await abandon();
                return false;
            }
            let conflict: Conflict;
            let failure: unknown;
            try {
                const final = await deps.perform(step.source, target);
                outcome.done.push({ source: step.source, target: final, replaced });
                break;
            } catch (error) {
                if (isCancelled(error)) {
                    await abandon();
                    return false;
                }
                const found = conflictOf(target, error);
                if (
                    !found ||
                    (repeated && !found.irreplaceable && found.revision === undefined) ||
                    replaced.some((path) => samePath(path, found.occupied))
                ) {
                    await abandon(error);
                    break;
                }
                conflict = found;
                failure = error;
            }
            const { occupied } = conflict;
            if (deps.stillNeeded?.(occupied)) conflict.irreplaceable ??= { unprocessed: true };

            const answer = await resolveConflict(index, step.source, target, conflict, askAgain);
            askAgain = false;
            if (!answer) {
                await abandon();
                return false;
            }
            const { action, newName } = answer;

            if (action === 'skip') {
                await abandon();
                outcome.skipped += 1;
                break;
            }
            if (action === 'rename') {
                try {
                    target = withFileName(target, newName ?? (await deps.suggestName(target)));
                    await abandon();
                    replaced.length = 0;
                    repeated = false;
                    continue;
                } catch (error) {
                    await abandon(error);
                    break;
                }
            }
            if (conflict.irreplaceable) {
                await abandon(failure);
                break;
            }
            if (conflict.revision === undefined) {
                repeated = true;
                askAgain = true;
                continue;
            }
            try {
                await deps.trash(occupied, conflict.revision);
                replaced.push(occupied);
                repeated = false;
            } catch (error) {
                if (isFileOutdated(error)) {
                    askAgain = true;
                    continue;
                }
                await abandon(error);
                break;
            }
        }
        return true;
    };

    const workers = Math.max(1, Math.min(deps.concurrency ?? 1, steps.length));
    await Promise.all(Array.from({ length: workers }, worker));
    return outcome;
}
