import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Slideshow from './Slideshow.svelte';

// jsdom lacks matchMedia, which `svelte/motion` queries on module load.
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

const PATHS = ['C:/photos/a.jpg', 'C:/photos/b.jpg', 'C:/photos/c.jpg'];
let position = 0;

vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: {
        get currentImage() {
            return { path: PATHS[position] };
        },
        get navigable() {
            return { position: position + 1, count: PATHS.length };
        },
        get navigableImages() {
            return PATHS.map((path) => ({ path }));
        },
        peek: (step: number) => {
            const next = position + step;
            return next >= 0 && next < PATHS.length ? { path: PATHS[next] } : null;
        },
        next: () => {
            position += 1;
        },
        prev: () => {
            position -= 1;
        },
        goToPath: () => false
    }
}));

vi.mock('#lib/stores/settings.svelte.js', () => ({
    settingsStore: {
        state: {
            slideshow: { interval: 60000, transition: 'none', loopSlideshow: false, shuffle: false }
        },
        setSlideshowShuffle: () => {}
    }
}));

/** Each load yields a new Blob URL, like the real decoder. */
let loads = 0;
vi.mock('#lib/services/tauri/index.js', () => ({
    generateThumbnail: async (path: string) => ({ data: `blob:${path}#${++loads}` }),
    setKeepAwake: async () => {}
}));

describe('slideshow', () => {
    let instance: Record<string, unknown> | undefined;
    let revoke: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        position = 0;
        loads = 0;
        revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        vi.unstubAllGlobals();
        document.body.innerHTML = '';
    });

    function render() {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(Slideshow, { target, props: { onExit: () => {} } });
        flushSync();
        return target;
    }

    function shownSlide(): string | null | undefined {
        return document.querySelector<HTMLImageElement>('.slide.current')?.getAttribute('src');
    }

    /* A warmed slide is untracked before it reaches the screen; if URL cleanup runs in between,
       an already revoked URL gets displayed. */
    it('does not hand out a warmed-up slide while it is transitioning onto the screen', async () => {
        render();
        await vi.waitFor(() => expect(loads).toBe(2));
        await vi.waitFor(() => expect(shownSlide()).toBe('blob:C:/photos/a.jpg#1'));

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
        await vi.waitFor(() => expect(shownSlide()).toBe('blob:C:/photos/b.jpg#2'));

        expect(revoke).not.toHaveBeenCalledWith('blob:C:/photos/b.jpg#2');
    });

    describe('auto-advance', () => {
        let hidden = false;

        beforeEach(() => {
            hidden = false;
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
            Reflect.deleteProperty(document, 'hidden');
        });

        it('does not move the gallery after the show closes during the first decode', async () => {
            render();
            if (instance) unmount(instance);
            instance = undefined;
            await vi.waitFor(() => expect(loads).toBe(1));

            await vi.advanceTimersByTimeAsync(120000);

            expect(position).toBe(0);
        });

        it('does not restart the timer when a step finishes while the window is minimized', async () => {
            render();
            await vi.waitFor(() => expect(shownSlide()).toBe('blob:C:/photos/a.jpg#1'));

            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
            hidden = true;
            document.dispatchEvent(new Event('visibilitychange'));
            await vi.waitFor(() => expect(shownSlide()).toMatch(/^blob:C:\/photos\/b\.jpg/));

            await vi.advanceTimersByTimeAsync(120000);

            expect(position).toBe(1);
        });
    });
});
