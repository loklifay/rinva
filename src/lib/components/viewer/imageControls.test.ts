import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ImageControls from './ImageControls.svelte';
import { imageStore } from '#lib/stores/image.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';

// jsdom lacks matchMedia, which `svelte/motion` queries on load, and ResizeObserver.
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
    class InertObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: InertObserver });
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

describe('zoom widgets of the toolbar', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        settingsStore.state.toolbar.center = [
            { id: 'zoomValue', visible: true },
            { id: 'zoomSlider', visible: true }
        ];
        imageStore.state.vector = true;
        instance = mount(ImageControls, { target, props: { actions: {}, hasImage: true } });
        flushSync();
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
        imageStore.clear();
        imageStore.resetZoom();
    });

    function enter(value?: string) {
        (target.querySelector('.zoom-value') as HTMLButtonElement).click();
        flushSync();
        const field = target.querySelector('.zoom-input') as HTMLInputElement;
        if (value !== undefined) {
            field.value = value;
            field.dispatchEvent(new Event('input'));
        }
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        flushSync();
    }

    it('confirming the shown value of a vector leaves its zoom alone', () => {
        imageStore.setZoom(10.004);
        flushSync();

        enter();

        expect(imageStore.state.zoom).toBe(10.004);
    });

    it('the field and the slider share the limit of the wheel', () => {
        enter('99999');

        expect(imageStore.state.zoom).toBe(64);
        expect(target.querySelector<HTMLInputElement>('.zoom-slider')?.max).toBe('6400');
    });
});
