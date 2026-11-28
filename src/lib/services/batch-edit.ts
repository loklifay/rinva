import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { isBackendError, isCancelled, type BackendError } from '#lib/errors.js';
import { getErrorMessage } from '#lib/utils.js';
import type { FileFailure } from '#lib/services/tauri/index.js';

/** Edit commands emit no progress events, so work is chunked to drive the progress bar. */
const CHUNK_SIZE = 16;

export interface BatchEditResult {
    /** Files the backend processed, whether they succeeded or failed. */
    done: number;
    failures: FileFailure[];
    cancelled: boolean;
}

function asBackendError(error: unknown): BackendError {
    if (isBackendError(error)) return error;
    return { code: 'internal', params: {}, detail: getErrorMessage(error) };
}

/**
 * Cancel stops both the chunk queue and the chunk running in the backend, which checks
 * the flag before each file.
 */
export function createBatchEdit() {
    let cancelled = false;
    let running: number | null = null;

    return {
        async run(
            paths: readonly string[],
            work: (requestId: number, chunk: string[]) => Promise<FileFailure[]>,
            onProgress: (done: number) => void
        ): Promise<BatchEditResult> {
            cancelled = false;
            const failures: FileFailure[] = [];
            let done = 0;

            for (let start = 0; start < paths.length && !cancelled; start += CHUNK_SIZE) {
                const chunk = paths.slice(start, start + CHUNK_SIZE);
                const requestId = nextBatchId();
                running = requestId;
                try {
                    failures.push(...(await work(requestId, chunk)));
                } catch (e) {
                    if (isCancelled(e)) {
                        cancelled = true;
                        break;
                    }
                    const error = asBackendError(e);
                    failures.push(...chunk.map((path) => ({ path, error })));
                } finally {
                    running = null;
                }
                done += chunk.length;
                onProgress(done);
            }

            return { done, failures, cancelled };
        },

        cancel() {
            cancelled = true;
            if (running !== null) cancelBatch(running);
        }
    };
}
