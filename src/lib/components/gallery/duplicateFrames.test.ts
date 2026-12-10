import { describe, it, expect, vi } from 'vitest';
import { createFrameLoader, warmPaths } from './duplicateFrames';

/** A backend reply the test resolves manually, so the order of replies is under its control. */
function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

function harness() {
    const reads = new Map<string, ReturnType<typeof deferred<string>>>();
    const readOrder: string[] = [];
    const cancelled: number[] = [];
    const decoded: string[] = [];
    let id = 0;
    const loader = createFrameLoader<string, string>({
        read: (path) => {
            const reply = deferred<string>();
            reads.set(path, reply);
            readOrder.push(path);
            return reply.promise;
        },
        decode: async (path, data) => {
            decoded.push(path);
            return `decoded ${data}`;
        },
        nextId: () => ++id,
        cancel: (requestId) => cancelled.push(requestId),
        onError: vi.fn()
    });
    return { loader, reads, readOrder, cancelled, decoded };
}

async function settle() {
    for (let round = 0; round < 5; round++) await Promise.resolve();
}

describe('duplicate frames', () => {
    it('reads two frames at a time and lets the shown copy jump the queue', async () => {
        const { loader, reads, readOrder } = harness();
        for (const path of ['a', 'b', 'c', 'd']) void loader.request(path);
        void loader.request('e', true);

        expect(readOrder).toEqual(['a', 'b']);
        reads.get('a')?.resolve('a');
        await settle();

        expect(readOrder).toEqual(['a', 'b', 'e']);
    });

    it('a released frame leaves the queue without a read', async () => {
        const { loader, reads, readOrder } = harness();
        for (const path of ['a', 'b', 'c']) void loader.request(path);

        loader.retain(new Set(['a', 'b']));
        reads.get('a')?.resolve('a');
        reads.get('b')?.resolve('b');
        await settle();

        expect(readOrder).toEqual(['a', 'b']);
    });

    it('a released frame cancels its read and a late reply is not decoded', async () => {
        const { loader, reads, cancelled, decoded } = harness();
        const frame = loader.request('a');

        loader.retain(new Set());
        reads.get('a')?.resolve('a');

        expect(await frame).toBeNull();
        expect(cancelled).toEqual([1]);
        expect(decoded).toEqual([]);
    });

    it('closing the viewer cancels every read', async () => {
        const { loader, cancelled } = harness();
        void loader.request('a');
        void loader.request('b');

        loader.dispose();

        expect(cancelled).toEqual([1, 2]);
    });

    it('returning to a released frame reads it again under a new id', async () => {
        const { loader, reads, readOrder, cancelled } = harness();
        void loader.request('a');
        loader.retain(new Set());
        reads.get('a')?.resolve('a');
        await settle();

        const frame = loader.request('a', true);
        reads.get('a')?.resolve('a');

        expect(await frame).toBe('decoded a');
        expect(readOrder).toEqual(['a', 'a']);
        expect(cancelled).toEqual([1]);
    });
});

describe('frames worth holding', () => {
    const groups = [
        { images: [{ path: 'p1' }, { path: 'p2' }, { path: 'p3' }] },
        {
            images: [
                { path: 'a1' },
                { path: 'a2' },
                { path: 'a3', isBest: true },
                { path: 'a4' },
                { path: 'a5' },
                { path: 'a6' }
            ]
        },
        { images: [{ path: 'n1' }, { path: 'n2' }, { path: 'n3' }] }
    ];

    it('are the shown copy, the best one, its neighbours and the start of the next groups', () => {
        expect(warmPaths(groups, 1, 0)).toEqual(['a1', 'a3', 'a2', 'a6', 'n1', 'n2', 'p1', 'p2']);
    });

    it('a large group is not read whole', () => {
        expect(warmPaths(groups, 1, 4)).not.toContain('a1');
    });
});
