import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FrameBar from './FrameBar.svelte';
import { imageStore } from '#lib/stores/image.svelte.js';

vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: {
        subscribe: (cb: (v: string) => void) => {
            cb('en');
            return () => {};
        }
    }
}));

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    loadImage: async () => ({ data: 'page 1', width: 10, height: 10, format: 'tiff' }),
    getFrameInfo: async () => ({ frameCount: 3, kind: 'pages' }),
    loadImageFrame: () => new Promise(() => {}),
    cancelBatches: async () => {}
}));

describe('frame bar', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(async () => {
        target = document.createElement('div');
        document.body.append(target);
        await imageStore.load('C:/a/scan.tiff');
        await vi.waitFor(() => expect(imageStore.state.frameCount).toBe(3));
        instance = mount(FrameBar, { target });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        imageStore.clear();
    });

    function button(label: string): HTMLButtonElement {
        return target.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
    }

    it('a step can be taken back before its frame arrives', () => {
        button('frames.next').click();
        flushSync();

        expect(button('frames.previous').disabled).toBe(false);
        expect(target.querySelector('.frame-counter')?.textContent).toContain('1 / 3');

        button('frames.previous').click();
        flushSync();
        expect(imageStore.requestedFrame.frameIndex).toBe(0);
        expect(button('frames.previous').disabled).toBe(true);
    });
});
