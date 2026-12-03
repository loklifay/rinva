import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColorTrackerState } from './colorTracking.svelte';

const { getPixelColor } = vi.hoisted(() => ({
    getPixelColor: vi.fn<() => Promise<[number, number, number, number]>>()
}));

vi.mock('#lib/services/tauri/imageService.js', () => ({
    getPixelColor,
    releasePixelSampling: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/services/batch-cancel.js', () => ({
    cancelBatch: vi.fn(),
    nextBatchId: (() => {
        let id = 0;
        return () => ++id;
    })()
}));

import { createColorTracker } from './colorTracking.svelte';

const STATE: ColorTrackerState = {
    imagePath: 'a.png',
    geometry: {
        imageWidth: 100,
        imageHeight: 100,
        containerWidth: 100,
        containerHeight: 100,
        containerLeft: 0,
        containerTop: 0,
        fitMode: 'contain',
        zoom: 1,
        panX: 0,
        panY: 0
    },
    transform: { rotation: 0, flipHorizontal: false, flipVertical: false },
    inverted: false,
    frameIndex: 0,
    enabled: true
};

function deferredColor() {
    let resolve!: (color: [number, number, number, number]) => void;
    getPixelColor.mockImplementationOnce(
        () =>
            new Promise((done) => {
                resolve = done;
            })
    );
    return (color: [number, number, number, number]) => resolve(color);
}

describe('color tracker', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
            setTimeout(() => callback(performance.now()), 16)
        );
        vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
        getPixelColor.mockReset();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('a request from a closed session does not free the slot of the next session', async () => {
        const tracker = createColorTracker();
        const resolveOld = deferredColor();
        const resolveNew = deferredColor();
        getPixelColor.mockResolvedValue([1, 2, 3, 255]);

        tracker.sync(STATE);
        tracker.setPointer(10, 10);
        await vi.advanceTimersByTimeAsync(100);
        tracker.cleanup();

        tracker.sync(STATE);
        tracker.setPointer(10, 10);
        await vi.advanceTimersByTimeAsync(100);
        tracker.setPointer(20, 20);

        resolveOld([9, 9, 9, 255]);
        await vi.advanceTimersByTimeAsync(100);
        expect(getPixelColor).toHaveBeenCalledTimes(2);
        expect(tracker.currentColor).toBeNull();

        resolveNew([4, 5, 6, 255]);
        await vi.advanceTimersByTimeAsync(100);
        expect(getPixelColor).toHaveBeenCalledTimes(3);
        expect(tracker.currentColor).toEqual({ r: 1, g: 2, b: 3, a: 255 });
    });
});
