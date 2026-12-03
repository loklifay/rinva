import { describe, it, expect } from 'vitest';
import type { PngBytes } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { createDesignerClipboard, type SystemClipboard } from './clipboard.svelte';

installFakeCanvas();

const BOUNDS = { x: 0, y: 0, width: 4, height: 4 };

/** A system clipboard whose sequence grows with every write, ours or another app's. */
function fakeSystem() {
    const system = {
        sequenceNumber: 1,
        written: [] as number[],
        copyOutside() {
            system.sequenceNumber += 1;
        },
        clipboard: {
            write: async (png: PngBytes) => {
                system.written.push(png[0]);
                system.sequenceNumber += 1;
                return system.sequenceNumber;
            },
            sequence: async () => system.sequenceNumber
        } satisfies SystemClipboard
    };
    return system;
}

function png(marker: number): PngBytes {
    return new Uint8Array([marker]);
}

describe('designer clipboard', () => {
    it('pastes its own copy until something is copied outside', async () => {
        const system = fakeSystem();
        const clipboard = createDesignerClipboard(system.clipboard);
        const canvas = new OffscreenCanvas(4, 4);

        clipboard.copy(canvas, BOUNDS, Promise.resolve(png(1)));

        expect((await clipboard.current())?.canvas).toBe(canvas);
        system.copyOutside();
        expect(await clipboard.current()).toBeNull();
    });

    it('writes the latest of quick copies to the system clipboard last', async () => {
        const system = fakeSystem();
        const clipboard = createDesignerClipboard(system.clipboard);
        let finishFirst: (bytes: PngBytes) => void = () => {};
        const first = new Promise<PngBytes>((resolve) => (finishFirst = resolve));
        const latest = new OffscreenCanvas(4, 4);

        clipboard.copy(new OffscreenCanvas(4, 4), BOUNDS, first);
        await Promise.resolve();
        clipboard.copy(latest, BOUNDS, Promise.resolve(png(2)));
        finishFirst(png(1));

        expect((await clipboard.current())?.canvas).toBe(latest);
        expect(system.written.at(-1)).toBe(2);
    });

    it('keeps its own copy when the system clipboard cannot be written', async () => {
        const system = fakeSystem();
        const clipboard = createDesignerClipboard({
            ...system.clipboard,
            write: () => Promise.reject(new Error('clipboard is held by another app'))
        });
        const canvas = new OffscreenCanvas(4, 4);

        clipboard.copy(canvas, BOUNDS, Promise.resolve(png(1)));

        expect((await clipboard.current())?.canvas).toBe(canvas);
        system.copyOutside();
        expect(await clipboard.current()).toBeNull();
    });
});
