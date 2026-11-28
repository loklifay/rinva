import { describe, it, expect, vi } from 'vitest';
import type { Component } from 'svelte';

vi.mock('#lib/services/diagnostics.js', () => ({ logError: vi.fn() }));

import { lazyComponent } from './lazyComponent.svelte';

const Modal = (() => {}) as unknown as Component<never>;

describe('lazy component', () => {
    it('after a load failure the next attempt loads again', async () => {
        const loader = vi
            .fn<() => Promise<{ default: Component<never> }>>()
            .mockRejectedValueOnce(new Error('chunk failed'))
            .mockResolvedValueOnce({ default: Modal });
        const lazy = lazyComponent(loader);

        expect(await lazy.ensure()).toBe(false);
        expect(lazy.component).toBeNull();

        expect(await lazy.ensure()).toBe(true);
        expect(lazy.component).toBe(Modal);
        expect(loader).toHaveBeenCalledTimes(2);
    });

    it('prefetch and opening during a load wait for a single import', async () => {
        const loader = vi
            .fn<() => Promise<{ default: Component<never> }>>()
            .mockResolvedValue({ default: Modal });
        const lazy = lazyComponent(loader);

        const [prefetched, opened] = await Promise.all([lazy.ensure(), lazy.ensure()]);
        await lazy.ensure();

        expect(prefetched && opened).toBe(true);
        expect(loader).toHaveBeenCalledTimes(1);
    });
});
