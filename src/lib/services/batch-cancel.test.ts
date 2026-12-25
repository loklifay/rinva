import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('#lib/services/tauri/index.js', () => ({ cancelBatches: () => Promise.resolve() }));
vi.mock('#lib/services/diagnostics.js', () => ({ logWarning: () => {} }));

/** A fresh copy of the module, as after a WebView reload. */
async function loadPage(): Promise<typeof import('./batch-cancel')> {
    vi.resetModules();
    return await import('./batch-cancel');
}

describe('batch ids', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('a reloaded page does not reuse the ids of the previous one', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
        const before = await loadPage();
        const issued = Array.from({ length: 500 }, () => before.nextBatchId());

        vi.setSystemTime(new Date('2026-12-03T10:00:01Z'));
        const after = await loadPage();
        const first = after.nextBatchId();

        expect(first).toBeGreaterThan(Math.max(...issued));
        expect(Number.isSafeInteger(first)).toBe(true);
    });

    it('a reply is refused only for a cancelled id, however many were cancelled before', async () => {
        const { cancelBatch, ensureNotCancelled, nextBatchId } = await loadPage();
        cancelBatch(...Array.from({ length: 5000 }, () => nextBatchId()));
        const [kept, dropped] = [nextBatchId(), nextBatchId()];

        cancelBatch(dropped);

        expect(() => ensureNotCancelled(kept)).not.toThrow();
        expect(() => ensureNotCancelled(dropped)).toThrow(
            expect.objectContaining({ code: 'cancelled' })
        );
    });
});
