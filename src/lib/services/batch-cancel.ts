import { logWarning } from '#lib/services/diagnostics.js';
import { cancelBatches } from '#lib/services/tauri/index.js';

/**
 * The backend outlives a WebView reload and remembers recent cancellations, so a reloaded page
 * starts past the ids of the previous one. The product stays a safe integer until 2249.
 */
const IDS_PER_MILLISECOND = 1024;

let nextId = Date.now() * IDS_PER_MILLISECOND;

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
