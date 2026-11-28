import { applyFilter } from './apply';
import type { FilterJob, FilterReply } from './offThread';

/** Worker for spatial filters. The buffer is transferred both ways, never copied. */
const scope = globalThis as unknown as {
    onmessage: ((event: MessageEvent<FilterJob>) => void) | null;
    postMessage(message: FilterReply, transfer: Transferable[]): void;
};

scope.onmessage = ({ data: job }) => {
    const pixels = new Uint8ClampedArray(job.buffer);
    try {
        applyFilter(
            { data: pixels, width: job.width, height: job.height },
            job.filter,
            job.frame,
            job.document
        );
        scope.postMessage({ id: job.id, buffer: job.buffer }, [job.buffer]);
    } catch (error) {
        scope.postMessage({ id: job.id, error: String(error) }, []);
    }
};
