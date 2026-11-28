import { describe, it, expect, vi, afterEach } from 'vitest';
import { flushSync } from 'svelte';
import { loadOnImageChange } from './imageLoad.svelte';

describe('designer image loading', () => {
    let cleanup: (() => void) | null = null;

    afterEach(() => {
        cleanup?.();
        cleanup = null;
    });

    function gallery() {
        const state = $state({ files: ['b.png'], index: 0, ready: true });
        const load = vi.fn(() => void state.files.length);
        cleanup = $effect.root(() => {
            loadOnImageChange(
                () => state.ready,
                () => `data:${state.files[state.index]}`,
                () => state.files[state.index],
                load
            );
        });
        flushSync();
        return { state, load };
    }

    it('a new file in the folder does not reload the open image', () => {
        const { state, load } = gallery();
        expect(load).toHaveBeenCalledTimes(1);

        state.files = ['a.png', ...state.files];
        state.index = 1;
        flushSync();

        expect(load).toHaveBeenCalledTimes(1);
    });

    it('switching the image loads it', () => {
        const { state, load } = gallery();
        state.files = ['a.png', ...state.files];
        flushSync();

        expect(load).toHaveBeenCalledTimes(2);
    });

    it('does not load before the canvas is ready, loads once after', () => {
        const { state, load } = gallery();
        load.mockClear();
        state.ready = false;
        state.files = ['c.png'];
        flushSync();
        expect(load).not.toHaveBeenCalled();

        state.ready = true;
        flushSync();
        expect(load).toHaveBeenCalledTimes(1);
    });
});
