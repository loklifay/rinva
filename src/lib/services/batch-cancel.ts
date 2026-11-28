import { logWarning } from '#lib/services/diagnostics.js';
import { cancelBatches } from '#lib/services/tauri/index.js';

let nextId = 1;

/** One counter for all background work, matching the single cancellation registry in the backend. */
export function nextBatchId(): number {
    return nextId++;
}

/** Cancellation may fail harmlessly: the work can finish while the request is in flight over IPC. */
export function cancelBatch(...ids: number[]) {
    if (ids.length === 0) return;
    cancelBatches(ids).catch((e) => {
        logWarning('Failed to cancel background batch', e);
    });
}
