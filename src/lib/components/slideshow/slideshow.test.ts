import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Slideshow from './Slideshow.svelte';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import type { ImageEntry } from '#lib/types/index.js';

const reducedMotion = vi.hoisted(() => ({ matches: false }));

// jsdom lacks matchMedia, which `svelte/motion` queries on module load.
vi.hoisted(() => {
    Object.defineProperty(globalThis, 'matchMedia', {
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    });
});

vi.mock('svelte/motion', () => ({
    prefersReducedMotion: {
        get current() {
            return reducedMotion.matches;
        }
    }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (
            cb: (v: (key: string, options?: { values: { name: string } }) => string) => void
        ) => {
            cb((key, options) => (options ? `${key} ${options.values.name}` : key));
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

const A = 'C:/photos/a.jpg';
const B = 'C:/photos/b.jpg';
const C = 'C:/photos/c.jpg';

/** Each load yields a new Blob URL, like the real decoder. */
let loads: string[] = [];
const held = new Map<string, Promise<void>>();
const broken = new Set<string>();

vi.mock('#lib/services/tauri/index.js', async (original) => ({
    ...(await original<typeof import('#lib/services/tauri/index.js')>()),
    generateThumbnail: async (path: string) => {
        loads.push(path);
        const url = `blob:${path}#${loads.length}`;
        await held.get(path);
        if (broken.has(path)) throw new Error('unreadable');
        return { data: url };
    },
    setKeepAwake: async () => {}
}));

function entry(path: string): ImageEntry {
    return {
        path,
        name: path.split('/').at(-1) ?? path,
        extension: 'jpg',
        size: 1,
        modified: 1,
        created: 1,
        isRaw: false,
        isArchive: false
    };
}

function hold(path: string): () => void {
    let release = () => {};
    held.set(path, new Promise((resolve) => (release = resolve)));
    return () => {
        held.delete(path);
        release();
    };
}

describe('slideshow', () => {
    let instance: Record<string, unknown> | undefined;
    let revoke: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        loads = [];
        held.clear();
        broken.clear();
        reducedMotion.matches = false;
        galleryStore.state.images = [entry(A), entry(B), entry(C)];
        galleryStore.state.currentIndex = 0;
        Object.assign(settingsStore.state.slideshow, {
            interval: 60000,
            transition: 'none',
            loopSlideshow: false,
            shuffle: false
        });
        revoke = vi.fn();
        vi.stubGlobal('URL', { ...URL, revokeObjectURL: revoke });
        HTMLImageElement.prototype.decode = async () => {};
    });

    afterEach(() => {
        close();
        vi.unstubAllGlobals();
        document.body.innerHTML = '';
        galleryStore.state.images = [];
    });

    function render() {
        const target = document.createElement('div');
        document.body.append(target);
        instance = mount(Slideshow, { target, props: { onExit: () => {} } });
        flushSync();
        return target;
    }

    function close() {
        if (instance) unmount(instance);
        instance = undefined;
    }

    function shownSlide(): string | null | undefined {
        flushSync();
        return document.querySelector<HTMLImageElement>('.slide.current')?.getAttribute('src');
    }

    async function shows(path: string) {
        await vi.waitFor(() => expect(shownSlide()).toMatch(new RegExp(`^blob:${path}#`)));
    }

    /** Lets every pending promise run without moving the clock of a fake timer. */
    async function settle() {
        for (let turn = 0; turn < 20; turn++) await Promise.resolve();
        flushSync();
    }

    function press(key: string) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key }));
        flushSync();
    }

    function button(label: string): HTMLButtonElement | null {
        return document.querySelector(`button[aria-label="${label}"]`);
    }

    /* A warmed slide is untracked before it reaches the screen; if URL cleanup runs in between,
       an already revoked URL gets displayed. */
    it('does not hand out a warmed-up slide while it is transitioning onto the screen', async () => {
        render();
        await vi.waitFor(() => expect(loads).toHaveLength(2));
        await vi.waitFor(() => expect(shownSlide()).toBe(`blob:${A}#1`));

        press('ArrowRight');
        await vi.waitFor(() => expect(shownSlide()).toBe(`blob:${B}#2`));

        expect(revoke).not.toHaveBeenCalledWith(`blob:${B}#2`);
    });

    it('a step to a slide still being warmed up shows it without a second load', async () => {
        const releaseSecond = hold(B);
        render();
        await shows(A);
        await vi.waitFor(() => expect(loads).toEqual([A, B]));

        press('ArrowRight');
        releaseSecond();
        await shows(B);
        await settle();

        expect(shownSlide()).toBe(`blob:${B}#2`);
        expect(revoke).not.toHaveBeenCalledWith(`blob:${B}#2`);
        expect(loads).toEqual([A, B, C]);
    });

    it('every slide loaded during the show is released after it', async () => {
        render();
        await shows(A);
        press('ArrowRight');
        await shows(B);
        press('ArrowRight');
        await shows(C);
        await settle();

        close();
        await settle();

        const released = revoke.mock.calls.map(([url]) => url);
        expect(new Set(released).size).toBe(released.length);
        expect(released).toHaveLength(loads.length);
    });

    it('a step made during the first load is not undone by the late first slide', async () => {
        const releaseFirst = hold(A);
        render();

        press('ArrowRight');
        releaseFirst();
        await shows(B);
        await settle();

        expect(shownSlide()).toMatch(new RegExp(`^blob:${B}#`));
        expect(galleryStore.currentImage?.path).toBe(B);
        expect(revoke).toHaveBeenCalledWith(`blob:${A}#1`);
    });

    it('steps taken faster than the loads show only the last file', async () => {
        render();
        await shows(A);
        await settle();
        const releaseSecond = hold(B);
        galleryStore.state.images = [entry(A), entry(B), entry(C)];
        flushSync();

        press('ArrowRight');
        press('ArrowRight');
        releaseSecond();
        await shows(C);

        expect(galleryStore.currentImage?.path).toBe(C);
    });

    it('with reduced motion the show waits for an explicit start', async () => {
        reducedMotion.matches = true;
        render();
        await shows(A);
        expect(button('slideshow.resume')).not.toBeNull();

        button('slideshow.resume')?.click();
        flushSync();
        expect(button('slideshow.pause')).not.toBeNull();
    });

    describe('a file replaced on disk', () => {
        it('while it is warmed up, its old picture is released and not shown', async () => {
            render();
            await shows(A);
            await vi.waitFor(() => expect(loads).toEqual([A, B]));
            await settle();

            galleryStore.state.images = [
                galleryStore.state.images[0],
                { ...entry(B), size: 2 },
                galleryStore.state.images[2]
            ];
            flushSync();
            await settle();
            expect(revoke).toHaveBeenCalledWith(`blob:${B}#2`);

            press('ArrowRight');
            await vi.waitFor(() => expect(shownSlide()).toBe(`blob:${B}#3`));
        });

        it('while it is being warmed up, the late old picture is dropped', async () => {
            const releaseOld = hold(B);
            render();
            await shows(A);
            await vi.waitFor(() => expect(loads).toEqual([A, B]));

            galleryStore.state.images = [
                galleryStore.state.images[0],
                { ...entry(B), size: 2 },
                galleryStore.state.images[2]
            ];
            flushSync();
            releaseOld();
            await settle();
            press('ArrowRight');

            await vi.waitFor(() => expect(shownSlide()).toBe(`blob:${B}#3`));
            expect(revoke).toHaveBeenCalledWith(`blob:${B}#2`);
        });

        it('while it is on screen, the new picture takes its place', async () => {
            render();
            await shows(A);
            await settle();

            galleryStore.state.images = [
                { ...entry(A), size: 2 },
                ...galleryStore.state.images.slice(1)
            ];
            flushSync();

            await vi.waitFor(() => expect(shownSlide()).toBe(`blob:${A}#3`));
        });
    });

    describe('a damaged file', () => {
        it('is skipped and named, and the previous slide stays until the next one is ready', async () => {
            broken.add(B);
            const target = render();
            await shows(A);
            const releaseThird = hold(C);

            press('ArrowRight');
            await settle();
            await vi.waitFor(() => expect(galleryStore.currentImage?.path).toBe(C));
            expect(shownSlide()).toMatch(new RegExp(`^blob:${A}#`));

            releaseThird();
            await shows(C);
            expect(target.querySelector('.skipped')?.textContent).toContain('b.jpg');
        });

        it('at the end of the list leaves the last good slide on screen and stops', async () => {
            galleryStore.state.images = [entry(A), entry(B)];
            broken.add(B);
            render();
            await shows(A);

            press('ArrowRight');
            await vi.waitFor(() => expect(button('slideshow.resume')).not.toBeNull());

            expect(shownSlide()).toMatch(new RegExp(`^blob:${A}#`));
        });

        it('a folder of only damaged files is walked once', async () => {
            settingsStore.state.slideshow.loopSlideshow = true;
            for (const path of [A, B, C]) broken.add(path);
            render();
            await vi.waitFor(() => {
                flushSync();
                expect(button('slideshow.resume')).not.toBeNull();
            });
            await settle();

            // The three slides and one attempt to warm up the next.
            expect(loads.length).toBeLessThanOrEqual(4);
        });

        it('a picture that does not decode counts as damaged', async () => {
            HTMLImageElement.prototype.decode = async function (this: HTMLImageElement) {
                if (this.src.includes('/b.jpg')) throw new Error('EncodingError');
            };
            render();
            await shows(A);

            press('ArrowRight');

            await shows(C);
        });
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

        function setHidden(value: boolean) {
            hidden = value;
            document.dispatchEvent(new Event('visibilitychange'));
            flushSync();
        }

        it('does not move the gallery after the show closes during the first decode', async () => {
            render();
            close();
            await vi.waitFor(() => expect(loads).toHaveLength(1));

            await vi.advanceTimersByTimeAsync(120000);

            expect(galleryStore.currentImage?.path).toBe(A);
        });

        it('does not restart the timer when a step finishes while the window is minimized', async () => {
            render();
            await vi.waitFor(() => expect(shownSlide()).toBe(`blob:${A}#1`));

            press('ArrowRight');
            setHidden(true);
            await shows(B);

            await vi.advanceTimersByTimeAsync(120000);

            expect(galleryStore.currentImage?.path).toBe(B);
        });

        it('a pause made during a slow load keeps the loaded slide on screen', async () => {
            const releaseSecond = hold(B);
            render();
            await shows(A);
            press('ArrowRight');

            setHidden(true);
            setHidden(false);
            await vi.advanceTimersByTimeAsync(120000);
            press(' ');
            releaseSecond();
            await shows(B);
            await vi.advanceTimersByTimeAsync(120000);

            expect(galleryStore.currentImage?.path).toBe(B);
        });

        it('the timer moves the show on and stops at the end', async () => {
            render();
            await shows(A);

            await vi.advanceTimersByTimeAsync(60000);
            await shows(B);
            await vi.advanceTimersByTimeAsync(200000);

            expect(galleryStore.currentImage?.path).toBe(C);
            flushSync();
            expect(button('slideshow.resume')).not.toBeNull();
        });

        it.each([
            ['in order', false],
            ['shuffled', true]
        ])('a looped show %s pauses when no other slide is left', async (_order, shuffle) => {
            Object.assign(settingsStore.state.slideshow, { loopSlideshow: true, shuffle });
            galleryStore.state.images = [entry(A), entry(B)];
            render();
            await shows(A);
            galleryStore.state.images = galleryStore.state.images.slice(0, 1);
            flushSync();

            await vi.advanceTimersByTimeAsync(60000);
            flushSync();

            expect(shownSlide()).toBe(`blob:${A}#1`);
            expect(button('slideshow.resume')).not.toBeNull();
        });
    });
});
