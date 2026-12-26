import { describe, it, expect, vi } from 'vitest';
import { setDesignerActive } from '#lib/stores/designerSession.svelte.js';
import { createUnsavedWork, unsavedWork } from './unsaved-work';

describe('unsaved work reports', () => {
    it('only a change of the overall value is sent', () => {
        const send = vi.fn(async (_unsaved: boolean) => {});
        const work = createUnsavedWork();
        work.connect(send);

        work.set('designer', true);
        work.set('designer', true);
        work.set('settings', true);
        work.set('designer', false);
        work.set('settings', false);
        work.set('settings', false);

        expect(send.mock.calls).toEqual([[false], [true], [false]]);
    });

    it('a page that connects sends what is already unsaved', () => {
        const send = vi.fn(async (_unsaved: boolean) => {});
        const work = createUnsavedWork();
        work.set('library', true);

        work.connect(send);

        expect(send.mock.calls).toEqual([[true]]);
    });

    it('a failed report is repeated with the next one', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        const send = vi.fn(async (_unsaved: boolean) => {});
        const work = createUnsavedWork();
        work.connect(send);
        send.mockRejectedValueOnce(new Error('ipc'));

        work.set('designer', true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        work.set('designer', true);

        expect(send.mock.calls).toEqual([[false], [true], [true]]);
        consoleError.mockRestore();
    });

    it('an open designer counts before its first edit and stops when it closes', () => {
        const send = vi.fn(async (_unsaved: boolean) => {});
        unsavedWork.connect(send);

        setDesignerActive(true);
        setDesignerActive(false);

        expect(send.mock.calls).toEqual([[false], [true], [false]]);
    });
});
