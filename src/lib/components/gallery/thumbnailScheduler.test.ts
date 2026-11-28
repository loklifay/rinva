import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    BOX_RATIO,
    createThumbnailScheduler,
    retryDelay,
    type SchedulerItem,
    type ThumbnailFailure
} from './thumbnailScheduler';
import type { ThumbDelivery, ThumbRequest } from '#lib/services/thumbnail-loader.js';

/** Tile whose center equals its ordinal, which makes priorities easy to read. */
function item(path: string, center: number): SchedulerItem {
    return { path, fileSize: 100, modified: 1, center };
}

function delivery(path: string, size: number): ThumbDelivery {
    return { path, url: `blob:${path}`, size, width: 10, height: 20 };
}

describe('thumbnail scheduler', () => {
    let clock = 0;
    let failures: Map<string, ThumbnailFailure>;
    let delivered: Map<string, number>;
    let requests: { entries: ThumbRequest[]; size: number; box: number }[];
    let reconciled: { size: number; wanted: string[] }[];
    let batches: ThumbDelivery[][];
    let activity: number;
    let visible: { items: SchedulerItem[]; size: number; center: number };
    let onReady: (delivery: ThumbDelivery) => void;
    let onFailed: (path: string, error?: string) => void;

    function build() {
        return createThumbnailScheduler({
            delivered: (path, size) => delivered.get(path) === size,
            failures,
            request: (entries, size, box, ready, failed) => {
                requests.push({ entries, size, box });
                onReady = ready;
                onFailed = failed;
            },
            reconcile: (size, wanted) => reconciled.push({ size, wanted: [...wanted] }),
            onDeliveries: (batch) => batches.push(batch),
            onActivity: () => activity++,
            visible: () => visible,
            now: () => clock
        });
    }

    beforeEach(() => {
        vi.useFakeTimers();
        clock = 0;
        failures = new Map();
        delivered = new Map();
        requests = [];
        reconciled = [];
        batches = [];
        activity = 0;
        visible = { items: [], size: 0, center: 0 };
        onReady = () => {};
        onFailed = () => {};
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('requests only what is not yet available at the needed size', () => {
        delivered.set('b', 256);
        const scheduler = build();

        scheduler.schedule([item('a', 0), item('b', 10), item('c', 20)], 256, 0);

        expect(requests).toHaveLength(1);
        expect(requests[0].entries.map((entry) => entry.path)).toEqual(['a', 'c']);
    });

    it('a smaller preview is requested again', () => {
        delivered.set('a', 256);
        const scheduler = build();

        scheduler.schedule([item('a', 0)], 512, 0);

        expect(requests[0].entries.map((entry) => entry.path)).toEqual(['a']);
    });

    it('priority is the distance to the middle of the screen', () => {
        const scheduler = build();

        scheduler.schedule([item('a', 0), item('b', 100), item('c', 300)], 256, 100);

        expect(requests[0].entries.map((entry) => entry.priority)).toEqual([100, 0, 200]);
    });

    it('the box is stretched in height to three times the thumbnail side', () => {
        const scheduler = build();

        scheduler.schedule([item('a', 0)], 256, 0);

        expect(requests[0].box).toBe(256 * BOX_RATIO);
    });

    it('the loader is told about everything visible, including what is already delivered', () => {
        delivered.set('b', 256);
        const scheduler = build();

        scheduler.schedule([item('a', 0), item('b', 10)], 256, 0);

        expect(reconciled).toEqual([{ size: 256, wanted: ['a', 'b'] }]);
    });

    it('a zero size produces neither requests nor reconciliation', () => {
        const scheduler = build();

        scheduler.schedule([item('a', 0)], 0, 0);

        expect(requests).toHaveLength(0);
        expect(reconciled).toHaveLength(0);
    });

    it('an empty result does not trigger the folder warm-up', () => {
        delivered.set('a', 256);
        const scheduler = build();

        scheduler.schedule([item('a', 0)], 256, 0);

        expect(activity).toBe(0);
    });

    describe('pause after a failure', () => {
        it('doubles and hits the ceiling', () => {
            expect(retryDelay(1)).toBe(2000);
            expect(retryDelay(2)).toBe(4000);
            expect(retryDelay(3)).toBe(8000);
            expect(retryDelay(20)).toBe(60000);
        });

        it('a failed tile is not requested again until the pause ends', () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);
            onFailed('a');

            clock += 1000;
            scheduler.schedule([item('a', 0)], 256, 0);

            expect(requests).toHaveLength(1);
        });

        it('after the pause the tile is requested and the attempt counter is kept', () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);
            onFailed('a');

            clock += retryDelay(1);
            scheduler.schedule([item('a', 0)], 256, 0);

            expect(requests).toHaveLength(2);
            expect(failures.get('a')).toEqual({ at: clock, attempts: 1 });
        });

        it('a re-requested tile is not requested a second time before a new pause', () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);
            onFailed('a');
            clock += retryDelay(1);
            scheduler.schedule([item('a', 0)], 256, 0);

            scheduler.schedule([item('a', 0)], 256, 0);

            expect(requests).toHaveLength(2);
        });

        it('a successful delivery resets the attempt counter', () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);
            onFailed('a');

            onReady(delivery('a', 256));

            expect(failures.has('a')).toBe(false);
        });

        it('the alarm re-requests a stationary grid on its own', () => {
            const scheduler = build();
            visible = { items: [item('a', 0)], size: 256, center: 0 };
            scheduler.schedule(visible.items, 256, 0);
            onFailed('a');

            clock += retryDelay(1);
            vi.advanceTimersByTime(retryDelay(1));

            expect(requests).toHaveLength(2);
        });

        it('a fresh failure moves the alarm to an earlier time', () => {
            failures.set('a', { at: 0, attempts: 5 });
            const scheduler = build();
            visible = { items: [item('a', 0), item('b', 10)], size: 256, center: 0 };
            scheduler.schedule(visible.items, 256, 0);
            onFailed('b');

            clock += retryDelay(1);
            vi.advanceTimersByTime(retryDelay(1));

            expect(requests.map((request) => request.entries.map((entry) => entry.path))).toEqual([
                ['b'],
                ['b']
            ]);
        });

        it('a repeated failure extends the pause instead of restarting it', () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);
            onFailed('a');
            clock += retryDelay(1);
            scheduler.schedule([item('a', 0)], 256, 0);
            onFailed('a');

            expect(failures.get('a')?.attempts).toBe(2);
            clock += retryDelay(1);
            scheduler.schedule([item('a', 0)], 256, 0);
            expect(requests).toHaveLength(2);
        });
    });

    describe('deliveries', () => {
        it('are merged into one batch per microtask', async () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0), item('b', 10)], 256, 0);

            onReady(delivery('a', 256));
            onReady(delivery('b', 256));
            await Promise.resolve();

            expect(batches).toHaveLength(1);
            expect(batches[0].map((d) => d.path)).toEqual(['a', 'b']);
        });

        it('do not reach the owner after a stop', async () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);

            onReady(delivery('a', 256));
            scheduler.stop();
            await Promise.resolve();

            expect(batches).toHaveLength(0);
        });

        it('a folder change discards the accumulated deliveries', async () => {
            const scheduler = build();
            scheduler.schedule([item('a', 0)], 256, 0);

            onReady(delivery('a', 256));
            scheduler.reset();
            await Promise.resolve();

            expect(batches).toHaveLength(0);
        });
    });

    it('a stop clears the alarm', () => {
        const scheduler = build();
        visible = { items: [item('a', 0)], size: 256, center: 0 };
        scheduler.schedule(visible.items, 256, 0);
        onFailed('a');

        scheduler.stop();
        clock += retryDelay(1);
        vi.advanceTimersByTime(retryDelay(1));

        expect(requests).toHaveLength(1);
    });
});
