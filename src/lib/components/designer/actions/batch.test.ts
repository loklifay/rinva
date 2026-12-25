import { describe, it, expect, vi } from 'vitest';
import type { ConflictAnswer, ConflictQuestion } from '#lib/stores/conflict.svelte.js';
import type { PngBytes } from '#lib/types/designer.js';
import {
    batchTarget,
    runActionBatch,
    type ActionBatchDeps,
    type ActionBatchOptions,
    type BatchSaveArgs
} from './batch';
import { recordStep } from './steps';

vi.mock('#lib/i18n/index.js', () => ({
    t: { subscribe: () => () => {} },
    locale: { subscribe: () => () => {} }
}));

const EXISTS = { code: 'file.exists', params: { revision: 'occupant' }, detail: 'exists' };

const SOURCES = ['C:\\src\\a.jpg', 'C:\\src\\b.png', 'C:\\src\\c.jpg'];

const OPTIONS: ActionBatchOptions = {
    steps: [recordStep({ kind: 'flip', axis: 'horizontal' })],
    destination: { kind: 'suffix', suffix: '_edited' },
    format: 'source',
    quality: 80,
    onError: 'skip'
};

/**
 * In-memory batch backend: rendering returns the file index as bytes; saving refuses an
 * occupied name with `file.exists` unless asked to replace.
 */
function fakeBackend(occupied: string[] = [], answers: ConflictAnswer[] = []) {
    const files = new Set(occupied);
    const rendered: string[] = [];
    const saved: BatchSaveArgs[] = [];
    const failing = new Set<string>();
    let stopAfter: string | null = null;
    let stopped = false;
    let nextId = 1;

    const deps: ActionBatchDeps = {
        revision: async (source) => `v1 ${source}`,
        render: async (source) => {
            rendered.push(source);
            if (source === stopAfter) stopped = true;
            if (failing.has(source)) throw new Error(`cannot decode ${source}`);
            return new Uint8Array([SOURCES.indexOf(source)]) as PngBytes;
        },
        save: async (_png, args) => {
            if (args.existing === 'refuse' && files.has(args.path)) throw EXISTS;
            files.add(args.path);
            saved.push(args);
        },
        nextRequestId: () => nextId++,
        suggestName: async (target) =>
            target.slice(target.lastIndexOf('\\') + 1).replace('.', ' (2).'),
        trash: async (target) => {
            files.delete(target);
        },
        restore: async (target) => {
            files.add(target);
        },
        ask: async () => {
            const answer = answers.shift();
            if (!answer) throw new Error('more questions than answers');
            return answer;
        },
        stopped: () => stopped
    };

    return {
        deps,
        files,
        rendered,
        saved,
        failOn: (source: string) => failing.add(source),
        stopDuring: (source: string) => (stopAfter = source)
    };
}

describe('result name', () => {
    it('next to the source with a suffix, into a folder and over the source', () => {
        expect(batchTarget('C:\\src\\a.jpg', { kind: 'suffix', suffix: '_web' }, 'webp')).toBe(
            'C:\\src\\a_web.webp'
        );
        expect(batchTarget('C:\\src\\a.jpg', { kind: 'folder', folder: 'D:\\out' }, 'source')).toBe(
            'D:\\out\\a.jpg'
        );
        expect(batchTarget('C:\\src\\a.jpg', { kind: 'overwrite' }, 'png')).toBe('C:\\src\\a.jpg');
    });
});

describe('batch processing with an action', () => {
    it('writes each file with the source metadata and its own cancel key', async () => {
        const backend = fakeBackend();

        const outcome = await runActionBatch(SOURCES, OPTIONS, backend.deps);

        expect(outcome).toEqual({
            done: 3,
            skipped: 0,
            failed: [],
            cancelled: false,
            halted: null
        });
        expect(backend.saved).toEqual([
            {
                path: 'C:\\src\\a_edited.jpg',
                quality: 80,
                metadataFrom: 'C:\\src\\a.jpg',
                metadataRevision: 'v1 C:\\src\\a.jpg',
                existing: 'refuse',
                requestId: 1
            },
            {
                path: 'C:\\src\\b_edited.png',
                quality: 80,
                metadataFrom: 'C:\\src\\b.png',
                metadataRevision: 'v1 C:\\src\\b.png',
                existing: 'refuse',
                requestId: 2
            },
            {
                path: 'C:\\src\\c_edited.jpg',
                quality: 80,
                metadataFrom: 'C:\\src\\c.jpg',
                metadataRevision: 'v1 C:\\src\\c.jpg',
                existing: 'refuse',
                requestId: 3
            }
        ]);
    });

    it('a source replaced while its steps run is left alone and not asked about', async () => {
        const backend = fakeBackend(SOURCES);
        backend.deps.save = async () => {
            throw EXISTS;
        };

        const outcome = await runActionBatch(
            SOURCES.slice(0, 1),
            { ...OPTIONS, destination: { kind: 'overwrite' } },
            backend.deps
        );

        expect(outcome.done).toBe(0);
        expect(outcome.failed).toMatchObject([
            { source: SOURCES[0], error: { code: 'file.outdated', params: { name: 'a.jpg' } } }
        ]);
    });

    it('over the source it replaces only the version it opened, in the source format', async () => {
        const backend = fakeBackend(SOURCES);

        await runActionBatch(
            SOURCES.slice(0, 1),
            { ...OPTIONS, destination: { kind: 'overwrite' }, format: 'png' },
            backend.deps
        );

        expect(backend.saved).toMatchObject([
            {
                path: 'C:\\src\\a.jpg',
                existing: { replace: 'v1 C:\\src\\a.jpg' },
                metadataFrom: 'C:\\src\\a.jpg'
            }
        ]);
    });

    it('a taken name is resolved by the conflict dialog, and the document is not recomputed', async () => {
        const backend = fakeBackend(
            ['C:\\src\\a_edited.jpg'],
            [{ action: 'rename', newName: 'a_edited (2).jpg', applyToAll: false }]
        );

        const outcome = await runActionBatch(SOURCES.slice(0, 1), OPTIONS, backend.deps);

        expect(outcome.done).toBe(1);
        expect(backend.rendered).toEqual(['C:\\src\\a.jpg']);
        expect(backend.saved.map((args) => args.path)).toEqual(['C:\\src\\a_edited (2).jpg']);
    });

    it('a source still in the queue is not replaced by the result of an earlier one', async () => {
        const sources = ['C:\\src\\a.jpg', 'C:\\src\\a_edited.jpg'];
        const backend = fakeBackend(sources);
        const questions: ConflictQuestion[] = [];
        backend.deps.ask = async (question) => {
            questions.push(question);
            return { action: 'replace', applyToAll: true };
        };

        const outcome = await runActionBatch(sources, OPTIONS, backend.deps);

        expect(questions.map((question) => question.unprocessed)).toEqual([true]);
        expect(outcome.failed.map((failure) => failure.source)).toEqual([sources[0]]);
        expect(backend.saved.map((args) => args.path)).toEqual(['C:\\src\\a_edited_edited.jpg']);
    });

    it('a source already processed may be replaced', async () => {
        const sources = ['C:\\src\\a_edited.jpg', 'C:\\src\\a.jpg'];
        const backend = fakeBackend(sources, [{ action: 'replace', applyToAll: false }]);

        const outcome = await runActionBatch(sources, OPTIONS, backend.deps);

        expect(outcome.done).toBe(2);
        expect(backend.saved.map((args) => args.path)).toEqual([
            'C:\\src\\a_edited_edited.jpg',
            'C:\\src\\a_edited.jpg'
        ]);
    });

    it('with "skip" chosen, one failing file does not abort the batch', async () => {
        const backend = fakeBackend();
        backend.failOn(SOURCES[1]);

        const outcome = await runActionBatch(SOURCES, OPTIONS, backend.deps);

        expect(outcome.done).toBe(2);
        expect(outcome.failed.map((failure) => failure.source)).toEqual([SOURCES[1]]);
        expect(outcome.halted).toBeNull();
    });

    it('with "stop" chosen, the batch halts at the failing file', async () => {
        const backend = fakeBackend();
        backend.failOn(SOURCES[1]);

        const outcome = await runActionBatch(
            SOURCES,
            { ...OPTIONS, onError: 'stop' },
            backend.deps
        );

        expect(outcome.done).toBe(1);
        expect(outcome.halted?.source).toBe(SOURCES[1]);
        expect(outcome.cancelled).toBe(false);
        expect(backend.rendered).toEqual(SOURCES.slice(0, 2));
    });

    it('with "stop" chosen, a file that cannot be replaced halts the batch too', async () => {
        const backend = fakeBackend(
            ['C:\\src\\a_edited.jpg'],
            [{ action: 'replace', applyToAll: false }]
        );
        backend.deps.trash = async () => {
            throw new Error('no recycle bin');
        };

        const outcome = await runActionBatch(
            SOURCES,
            { ...OPTIONS, onError: 'stop' },
            backend.deps
        );

        expect(outcome).toMatchObject({ done: 0, cancelled: false });
        expect(outcome.halted?.source).toBe(SOURCES[0]);
        expect(backend.rendered).toEqual(SOURCES.slice(0, 1));
    });

    it('cancelling in the middle of a file writes neither it nor the rest', async () => {
        const backend = fakeBackend();
        backend.stopDuring(SOURCES[1]);

        const outcome = await runActionBatch(SOURCES, OPTIONS, backend.deps);

        expect(outcome.cancelled).toBe(true);
        expect(outcome.done).toBe(1);
        expect([...backend.files]).toEqual(['C:\\src\\a_edited.jpg']);
        expect(backend.rendered).toEqual(SOURCES.slice(0, 2));
    });
});
