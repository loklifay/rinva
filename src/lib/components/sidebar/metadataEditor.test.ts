import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Fixture from './metadataEditor.fixture.svelte';
import {
    emptyMetadata,
    type ImageMetadata,
    type ListEdit,
    type MetadataPatch
} from '#lib/services/tauri/index.js';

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
            cb('ru');
            return () => {};
        }
    }
}));

const stored = new Map<string, ImageMetadata>();
const writes: { path: string; patch: MetadataPatch }[] = [];
let readFails = false;
/** Reads and writes the test releases itself, to navigate away before the response. */
const heldReads = new Map<string, Promise<void>>();
let heldWrite: Promise<void> | null = null;

function deferred() {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

vi.mock('#lib/services/tauri/index.js', async (original) => {
    const real = await original<typeof import('#lib/services/tauri/index.js')>();
    return {
        ...real,
        getMetadata: async (path: string) => {
            await heldReads.get(path);
            if (readFails) throw new Error('unreadable');
            return stored.get(path) ?? real.emptyMetadata();
        },
        setMetadata: async (path: string, patch: MetadataPatch) => {
            await heldWrite;
            writes.push({ path, patch });
            // Applies the patch to the file as it is now and trims whitespace like the real write.
            const next: ImageMetadata = { ...(stored.get(path) ?? real.emptyMetadata()) };
            for (const [field, value] of Object.entries(patch) as [
                string,
                string | ListEdit | null | undefined
            ][]) {
                if (typeof value === 'string') {
                    Object.assign(next, { [field]: value.trim() });
                } else if (value) {
                    const list = next[field as 'creators' | 'keywords'];
                    const kept = list.filter((item) => !value.remove.includes(item));
                    const added = value.add.map((item) => item.trim()).filter(Boolean);
                    Object.assign(next, { [field]: [...kept, ...added] });
                }
            }
            stored.set(path, next);
        }
    };
});

describe('caption editor', () => {
    let target: HTMLElement;
    let instance: Record<string, unknown> | undefined;

    beforeEach(() => {
        target = document.createElement('div');
        document.body.append(target);
        stored.clear();
        writes.length = 0;
        readFails = false;
        heldReads.clear();
        heldWrite = null;
    });

    afterEach(() => {
        if (instance) unmount(instance);
        instance = undefined;
        document.body.innerHTML = '';
    });

    async function render(path: string) {
        instance = mount(Fixture, { target, props: { path } });
        flushSync();
        await settle();
    }

    /** Reads and writes are promise chains; a macrotask lets them all settle. */
    async function settle() {
        await new Promise((resolve) => setTimeout(resolve, 0));
        flushSync();
    }

    function goTo(path: string) {
        (instance as unknown as { goTo(path: string): void }).goTo(path);
        flushSync();
    }

    function touch() {
        (instance as unknown as { touch(): void }).touch();
        flushSync();
    }

    function toggle() {
        (target.querySelector('.metadata-toggle') as HTMLButtonElement).click();
        flushSync();
    }

    function inputs(): HTMLInputElement[] {
        return Array.from(target.querySelectorAll('.metadata-fields input.field-input'));
    }

    function buttons(): HTMLButtonElement[] {
        return Array.from(target.querySelectorAll('.metadata-actions button'));
    }

    function type(input: HTMLInputElement, value: string) {
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
    }

    it('a collapsed section says nothing about empty captions', async () => {
        await render('C:/photos/a.jpg');

        expect(target.querySelector('.metadata-badge')).toBeNull();
        expect(target.querySelector('.metadata-fields')).toBeNull();
    });

    it('a collapsed section marks that captions exist', async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'Sunset' });
        await render('C:/photos/a.jpg');

        expect(target.querySelector('.metadata-badge')).not.toBeNull();
    });

    it('an expanded section shows what was read', async () => {
        stored.set('C:/photos/a.jpg', {
            ...emptyMetadata(),
            title: 'Sunset',
            city: 'Sochi',
            keywords: ['sea']
        });
        await render('C:/photos/a.jpg');

        toggle();

        const values = inputs().map((input) => input.value);
        expect(values).toContain('Sunset');
        expect(values).toContain('Sochi');
        expect(target.querySelector('.tag-text')?.textContent).toBe('sea');
    });

    it('with no edits there is nothing to save or revert', async () => {
        await render('C:/photos/a.jpg');
        toggle();

        expect(buttons().every((button) => button.disabled)).toBe(true);
    });

    it('an edit enables the buttons and saving writes to the file', async () => {
        await render('C:/photos/a.jpg');
        toggle();

        type(inputs()[0], 'New title');
        expect(buttons().every((button) => button.disabled)).toBe(false);

        buttons()[1].click();
        await settle();

        expect(writes).toEqual([{ path: 'C:/photos/a.jpg', patch: { title: 'New title' } }]);
    });

    it('saving sends only the edited fields, so a newer external value of another one stays', async () => {
        stored.set('C:/photos/a.jpg', {
            ...emptyMetadata(),
            title: 'First',
            city: 'Sochi',
            keywords: ['sea']
        });
        await render('C:/photos/a.jpg');
        toggle();
        type(inputs()[0], 'My title');

        stored.set('C:/photos/a.jpg', {
            ...emptyMetadata(),
            title: 'First',
            city: 'Kazan',
            keywords: ['sea', 'sunset']
        });
        buttons()[1].click();
        await settle();

        expect(writes[0].patch).toEqual({ title: 'My title' });
        expect(stored.get('C:/photos/a.jpg')).toMatchObject({
            title: 'My title',
            city: 'Kazan',
            keywords: ['sea', 'sunset']
        });
    });

    it('after saving, the values re-read from the file are shown', async () => {
        await render('C:/photos/a.jpg');
        toggle();

        type(inputs()[0], '  Title  ');
        buttons()[1].click();
        await settle();

        expect(inputs()[0].value).toBe('Title');
        expect(buttons().every((button) => button.disabled)).toBe(true);
    });

    it('"Revert" discards unsaved edits', async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'Sunset' });
        await render('C:/photos/a.jpg');
        toggle();

        type(inputs()[0], 'Other');
        buttons()[0].click();
        flushSync();

        expect(inputs()[0].value).toBe('Sunset');
        expect(writes).toHaveLength(0);
    });

    it('switching files re-reads the captions', async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'First' });
        stored.set('C:/photos/b.jpg', { ...emptyMetadata(), title: 'Second' });
        await render('C:/photos/a.jpg');
        toggle();
        expect(inputs()[0].value).toBe('First');

        goTo('C:/photos/b.jpg');
        await settle();

        expect(inputs()[0].value).toBe('Second');
    });

    it("an unreadable file leaves the form empty instead of showing another file's captions", async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'First' });
        await render('C:/photos/a.jpg');
        toggle();

        readFails = true;
        goTo('C:/photos/b.jpg');
        await settle();

        expect(inputs()[0].value).toBe('');
    });

    it('an external file edit re-reads a clean form', async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'First' });
        await render('C:/photos/a.jpg');
        toggle();

        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'From Lightroom' });
        touch();
        await settle();

        expect(inputs()[0].value).toBe('From Lightroom');
        expect(buttons().every((button) => button.disabled)).toBe(true);
    });

    it('an external edit leaves the edited field alone and updates the others', async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'First', city: 'Sochi' });
        await render('C:/photos/a.jpg');
        toggle();
        const cityIndex = inputs().findIndex((input) => input.value === 'Sochi');
        type(inputs()[0], 'My edit');

        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), title: 'Foreign', city: 'Kazan' });
        touch();
        await settle();

        expect(inputs()[0].value).toBe('My edit');
        expect(inputs()[cityIndex].value).toBe('Kazan');
        buttons()[1].click();
        await settle();
        expect(writes[0].patch).toEqual({ title: 'My edit' });
        expect(stored.get('C:/photos/a.jpg')).toMatchObject({ title: 'My edit', city: 'Kazan' });
    });

    it('saving a keyword added here keeps the one another program added meanwhile', async () => {
        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), keywords: ['sea'] });
        await render('C:/photos/a.jpg');
        toggle();
        const field = [...target.querySelectorAll<HTMLInputElement>('input')].at(-1);
        if (!field) throw new Error('keyword field not found');
        type(field, 'sun');
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        flushSync();

        stored.set('C:/photos/a.jpg', { ...emptyMetadata(), keywords: ['sea', 'wind'] });
        touch();
        await settle();
        buttons()[1].click();
        await settle();

        expect(stored.get('C:/photos/a.jpg')?.keywords).toEqual(['sea', 'sun', 'wind']);
    });

    it('an unreadable file blocks editing and saving', async () => {
        readFails = true;
        await render('C:/photos/a.jpg');
        toggle();

        expect(inputs().every((input) => input.disabled)).toBe(true);
        expect(buttons().every((button) => button.disabled)).toBe(true);
    });

    it("the previous file's draft is not saved into the new file while it is being read", async () => {
        stored.set('C:/photos/b.jpg', { ...emptyMetadata(), title: 'Second' });
        await render('C:/photos/a.jpg');
        toggle();
        type(inputs()[0], 'Edit of the first');

        const read = deferred();
        heldReads.set('C:/photos/b.jpg', read.promise);
        goTo('C:/photos/b.jpg');
        expect(buttons()[1].disabled).toBe(true);
        buttons()[1].click();
        read.resolve();
        await settle();

        expect(writes).toHaveLength(0);
        expect(inputs()[0].value).toBe('Second');
    });

    it('the write lands in its own file even if the panel was switched away and back', async () => {
        stored.set('C:/photos/b.jpg', { ...emptyMetadata(), title: 'Second' });
        await render('C:/photos/a.jpg');
        toggle();
        type(inputs()[0], '  Edit of the first  ');

        const write = deferred();
        heldWrite = write.promise;
        buttons()[1].click();
        flushSync();
        goTo('C:/photos/b.jpg');
        await settle();
        goTo('C:/photos/a.jpg');
        await settle();
        write.resolve();
        await settle();

        expect(writes.map((entry) => [entry.path, entry.patch.title])).toEqual([
            ['C:/photos/a.jpg', '  Edit of the first  ']
        ]);
        expect(stored.get('C:/photos/b.jpg')?.title).toBe('Second');
        expect(inputs()[0].value).toBe('Edit of the first');
        expect(buttons().every((button) => button.disabled)).toBe(true);
    });
});
