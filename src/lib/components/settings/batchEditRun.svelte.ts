import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { createBatchEdit, type BatchEditResult } from '#lib/services/batch-edit.js';
import { BatchRun } from '#lib/services/batch-run.svelte.js';
import type { BatchEditOutcome, FileFailure } from '#lib/services/tauri/index.js';

/** Batch write for a window; progress and cancel use the shared panel, failures stay local. */
export function createBatchEditRun() {
    const batch = createBatchEdit();
    const progress = new BatchRun();
    let failures = $state<FileFailure[]>([]);

    return {
        get running() {
            return progress.running;
        },
        get failures() {
            return failures;
        },

        clearFailures() {
            failures = [];
        },

        async run(
            paths: readonly string[],
            work: (requestId: number, chunk: string[]) => Promise<BatchEditOutcome>
        ): Promise<BatchEditResult> {
            failures = [];
            progress.start(paths.length, get(t)('batch.writing'), () => batch.cancel());
            try {
                const result = await batch.run(paths, work, (count) => {
                    progress.progress = count;
                });
                failures = result.failures;
                return result;
            } finally {
                progress.finish();
            }
        }
    };
}

/** Shows the batch result toast and returns the number of files written. */
export function announceBatchResult(result: BatchEditResult): number {
    const translate = get(t);
    const updated = result.done - result.failures.length;
    if (result.cancelled) {
        toast.info(translate('batch.cancelled', { values: { count: result.done } }));
    } else if (updated > 0) {
        toast.success(translate('batch.saved', { values: { count: updated } }));
    }
    return updated;
}
