import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { fileNameOf } from '#lib/paths.js';
import type { FileFailure } from '#lib/services/tauri/index.js';
import { toast } from '#lib/stores/toast.svelte.js';

export type SidecarProblem = 'leftBehind' | 'notTrashed' | 'notRestored';

const MESSAGES: Record<SidecarProblem, string> = {
    leftBehind: 'fileTransfer.sidecarLeftBehind',
    notTrashed: 'fileTransfer.sidecarNotTrashed',
    notRestored: 'fileTransfer.sidecarNotRestored'
};

const NAMES_SHOWN = 3;

export function listNames(names: readonly string[]): string {
    if (names.length <= NAMES_SHOWN) return names.join(', ');
    return get(t)('fileTransfer.sidecarNamesMore', {
        values: {
            names: names.slice(0, NAMES_SHOWN).join(', '),
            count: names.length - NAMES_SHOWN
        }
    });
}

function showWarning(problem: SidecarProblem, failures: readonly FileFailure[]): void {
    if (failures.length === 0) return;
    toast.warning(
        get(t)(MESSAGES[problem], {
            values: {
                count: failures.length,
                names: listNames(failures.map((failure) => fileNameOf(failure.path)))
            }
        })
    );
}

/** Sidecar failures of one batch, shown as one toast per problem kind. */
export class SidecarWarnings {
    readonly #failures = new Map<SidecarProblem, FileFailure[]>();

    add(problem: SidecarProblem, failures: readonly FileFailure[]): void {
        if (failures.length === 0) return;
        const collected = this.#failures.get(problem) ?? [];
        collected.push(...failures);
        this.#failures.set(problem, collected);
    }

    show(): void {
        for (const [problem, failures] of this.#failures) showWarning(problem, failures);
        this.#failures.clear();
    }
}

/**
 * The image operation succeeded but its `.xmp` sidecar did not follow. Within a batch
 * the failure accumulates in `batch`.
 */
export function warnSidecarFailures(
    problem: SidecarProblem,
    failures: readonly FileFailure[],
    batch?: SidecarWarnings
): void {
    if (batch) batch.add(problem, failures);
    else showWarning(problem, failures);
}
