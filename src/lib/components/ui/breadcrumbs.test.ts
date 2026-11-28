import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Breadcrumbs from './Breadcrumbs.svelte';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: {
        subscribe: (cb: (v: string) => void) => {
            cb('ru');
            return () => {};
        }
    }
}));

const opened: string[] = [];
let directory = '';

vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: {
        get state() {
            return { directory };
        },
        get currentImage() {
            return null;
        },
        openDirectory: async (path: string) => {
            opened.push(path);
        }
    }
}));

vi.mock('#lib/stores/image.svelte.js', () => ({
    imageStore: { load: async () => {} }
}));

vi.mock('#lib/stores/settings.svelte.js', () => ({
    settingsStore: {
        state: { appearance: { breadcrumbsVisibility: 'always' } }
    }
}));

describe('breadcrumbs', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        opened.length = 0;
        directory = 'D:\\Photos\\2026\\Summer';
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    function render() {
        instance = mount(Breadcrumbs, { target, props: {} });
        flushSync();
    }

    function crumbs(): HTMLButtonElement[] {
        return Array.from(target.querySelectorAll('.breadcrumb-item'));
    }

    it('the path is split into steps, including the drive', () => {
        render();

        expect(crumbs().map((crumb) => crumb.textContent?.trim())).toEqual([
            'D:',
            'Photos',
            '2026',
            'Summer'
        ]);
    });

    it('each step is labelled with its full path', () => {
        render();

        expect(crumbs().map((crumb) => crumb.title)).toEqual([
            'D:\\',
            'D:\\Photos',
            'D:\\Photos\\2026',
            'D:\\Photos\\2026\\Summer'
        ]);
    });

    it('the last step is announced as the current page', () => {
        render();

        const marks = crumbs().map((crumb) => crumb.getAttribute('aria-current'));
        expect(marks).toEqual([null, null, null, 'page']);
    });

    it('clicking a step opens its folder', () => {
        render();

        crumbs()[1].click();
        flushSync();

        expect(opened).toEqual(['D:\\Photos']);
    });

    it('the navigation region has a name', () => {
        render();

        const nav = target.querySelector('nav') as HTMLElement;
        expect(nav.getAttribute('aria-label')).toBe('aria.folderNavigation');
    });

    it('there are no crumbs without an open folder', () => {
        directory = '';
        render();

        expect(target.querySelector('nav')).toBeNull();
    });
});
