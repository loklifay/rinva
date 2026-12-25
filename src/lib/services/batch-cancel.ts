import { cancellation } from '#lib/errors.js';
import { logWarning } from '#lib/services/diagnostics.js';
import { cancelBatches } from '#lib/services/tauri/index.js';

/**
 * The backend outlives a WebView reload and remembers recent cancellations, so a reloaded page
 * starts past the ids of the previous one. The product stays a safe integer until 2249.
 */
const IDS_PER_MILLISECOND = 1024;

let nextId = Date.now() * IDS_PER_MILLISECOND;

const REMEMBERED_CANCELLATIONS = 1024;

/** Oldest first. */
const cancelledIds = new Set<number>();

/** One counter for all background work, matching the single cancellation registry in the backend. */
export function nextBatchId(): number {
    return nextId++;
}

/** Cancellation may fail harmlessly: the work can finish while the request is in flight over IPC. */
export function cancelBatch(...ids: number[]) {
    if (ids.length === 0) return;
    for (const id of ids) cancelledIds.add(id);
    for (const id of cancelledIds) {
        if (cancelledIds.size <= REMEMBERED_CANCELLATIONS) break;
        cancelledIds.delete(id);
    }
    cancelBatches(ids).catch((e) => {
        logWarning('Failed to cancel background batch', e);
    });
}

/**
 * Throws a cancellation if `id` was cancelled, even when its reply had already arrived. Called right
 * before the reply is written, with no `await` in between.
 */
export function ensureNotCancelled(id: number): void {
    if (cancelledIds.has(id)) throw cancellation();
}
