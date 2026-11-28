import { describe, it, expect, beforeEach, vi } from 'vitest';
import { activeRuns, BatchRun } from './batch-run.svelte';

const cancelled: number[] = [];

vi.mock('./batch-cancel.js', () => ({
    cancelBatch: (...ids: number[]) => cancelled.push(...ids)
}));

describe('batch window run', () => {
    beforeEach(() => {
        cancelled.length = 0;
    });

    it('a repeated start begins with clean progress and without the previous cancellation', () => {
        const run = new BatchRun();
        run.start(3, 'first');
        run.progress = 2;
        run.succeeded = 1;
        run.failed = 1;
        run.cancel();
        run.finish();

        run.start(5, 'second');

        expect(run.cancelled).toBe(false);
        expect([
            run.running,
            run.label,
            run.progress,
            run.total,
            run.succeeded,
            run.failed
        ]).toEqual([true, 'second', 0, 5, 0, 0]);
        run.finish();
    });

    it('cancellation aborts the backend requests that are running now, and only those', async () => {
        const run = new BatchRun();
        run.start(3, 'batch');
        let release = () => {};
        const finished = run.track(7, () => Promise.resolve());
        const running = run.track(8, () => new Promise<void>((resolve) => (release = resolve)));
        await finished;

        run.cancel();
        release();
        await running;
        run.cancel();
        run.finish();

        expect(cancelled).toEqual([8]);
    });

    it('the banner sees the run from start to end, and only once', () => {
        const run = new BatchRun();

        run.start(2, 'batch');
        run.start(2, 'batch');
        expect(activeRuns.list).toEqual([run]);

        run.finish();
        expect(activeRuns.list).toEqual([]);
    });
});
