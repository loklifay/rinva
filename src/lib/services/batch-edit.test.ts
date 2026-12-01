import { describe, it, expect, vi } from 'vitest';
import type { FileFailure } from '#lib/services/tauri/index.js';
import { createBatchEdit } from './batch-edit';

const cancelled = vi.hoisted((): number[] => []);

vi.mock('#lib/services/batch-cancel.js', () => {
    let next = 1;
    return {
        nextBatchId: () => next++,
        cancelBatch: (...ids: number[]) => cancelled.push(...ids)
    };
});

function paths(count: number): string[] {
    return Array.from({ length: count }, (_, index) => `C:/photos/${index}.jpg`);
}

describe('batch editing in chunks', () => {
    it('walks the selection in chunks and collects failures', async () => {
        const batch = createBatchEdit();
        const chunks: number[] = [];
        const progress: number[] = [];

        const result = await batch.run(
            paths(20),
            async (_, chunk) => {
                chunks.push(chunk.length);
                return {
                    written: chunk.filter((path) => !path.endsWith('/3.jpg')),
                    failures: chunk
                        .filter((path) => path.endsWith('/3.jpg'))
                        .map((path): FileFailure => ({
                            path,
                            error: { code: 'file.accessDenied', params: {}, detail: '' }
                        })),
                    cancelled: false
                };
            },
            (done) => progress.push(done)
        );

        expect(chunks).toEqual([16, 4]);
        expect(progress).toEqual([16, 20]);
        expect(result).toEqual({
            done: 20,
            failures: [
                {
                    path: 'C:/photos/3.jpg',
                    error: { code: 'file.accessDenied', params: {}, detail: '' }
                }
            ],
            cancelled: false
        });
    });

    it('a failure of the whole command is recorded against every file of the chunk', async () => {
        const batch = createBatchEdit();

        const result = await batch.run(
            paths(2),
            async () => {
                throw new Error('ipc down');
            },
            () => {}
        );

        expect(result.failures.map((failure) => failure.error.code)).toEqual([
            'internal',
            'internal'
        ]);
    });

    it('cancellation aborts the running chunk, counts its handled files and sends no further ones', async () => {
        const batch = createBatchEdit();
        let calls = 0;
        const failure: FileFailure = {
            path: 'C:/photos/1.jpg',
            error: { code: 'file.accessDenied', params: {}, detail: '' }
        };

        const result = await batch.run(
            paths(40),
            async (requestId) => {
                calls++;
                batch.cancel();
                expect(cancelled).toContain(requestId);
                return { written: ['C:/photos/0.jpg'], failures: [failure], cancelled: true };
            },
            () => {}
        );

        expect(calls).toBe(1);
        expect(result).toEqual({ done: 2, failures: [failure], cancelled: true });
    });

    it('a chunk the backend reports as cancelled stops the queue', async () => {
        const batch = createBatchEdit();
        let calls = 0;

        const result = await batch.run(
            paths(40),
            async () => {
                calls++;
                return { written: [], failures: [], cancelled: true };
            },
            () => {}
        );

        expect(calls).toBe(1);
        expect(result).toEqual({ done: 0, failures: [], cancelled: true });
    });
});
