import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { flushSync, mount, unmount } from 'svelte';
import AboutModal from './AboutModal.svelte';

// Before imports: `svelte/motion` queries matchMedia on load and jsdom lacks it.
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
    }
}));

vi.mock('#lib/services/tauri/index.js', () => ({
    openUrl: () => Promise.resolve()
}));

describe('About dialog', () => {
    let instance: Record<string, unknown> | undefined;

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render(open: boolean) {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(AboutModal, { target, props: { open } });
        flushSync();
        return target;
    }

    it('shows the app icon from a file that exists in static', () => {
        const target = render(true);
        const source = target.querySelector('.about-logo')?.getAttribute('src') ?? '';

        expect(source).not.toBe('');
        expect(existsSync(resolve('static', basename(source)))).toBe(true);
    });
});
