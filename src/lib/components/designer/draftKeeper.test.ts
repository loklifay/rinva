import { describe, it, expect, vi } from 'vitest';
import { createDraftKeeper } from './draftKeeper';

/** Draft folder and aside slots as the backend keeps them. A draft is named by its session. */
function fakeStorage(drafts: { current: string | null; aside: string[] }, slots = 2) {
    return {
        drafts,
        discard: vi.fn(async () => {
            drafts.current = null;
        }),
        setAside: vi.fn(async (_unopened: boolean) => {
            if (drafts.current === null) return false;
            if (drafts.aside.length >= slots) throw new Error('both aside slots are taken');
            drafts.aside.push(drafts.current);
            drafts.current = null;
            return true;
        }),
        /** The entry check: with no draft, the oldest aside one comes back. */
        offered(): string | null {
            drafts.current ??= drafts.aside.shift() ?? null;
            return drafts.current;
        }
    };
}

function keeper(storage = fakeStorage({ current: null, aside: [] })) {
    const log = vi.fn();
    return { storage, log, draft: createDraftKeeper(storage, log) };
}

describe('autosave draft cleanup', () => {
    it('keeps any draft until the check for a crash draft answers', () => {
        const { storage, draft } = keeper();

        expect(draft.dropIfCovered(true, 'saved')).toBeNull();
        expect(draft.holding).toBe(true);
        expect(storage.discard).not.toHaveBeenCalled();
    });

    it('deletes the draft of a clean document', async () => {
        const { storage, draft } = keeper();
        draft.checked(false);

        await draft.dropIfCovered(true, 'saved');

        expect(storage.discard).toHaveBeenCalledTimes(1);
    });

    it('keeps the draft while the document has unsaved edits', () => {
        const { storage, draft } = keeper();
        draft.checked(false);

        expect(draft.dropIfCovered(false, 'edited')).toBeNull();
        expect(storage.discard).not.toHaveBeenCalled();
    });

    it('never touches a crash draft the user has not restored or discarded', () => {
        const { storage, draft } = keeper();
        draft.checked(true);

        expect(draft.dropIfCovered(true, 'saved')).toBeNull();
        expect(draft.holding).toBe(true);
        expect(storage.discard).not.toHaveBeenCalled();
    });

    it('deletes a crash draft once the user decided about it', async () => {
        const { storage, draft } = keeper();
        draft.checked(true);
        draft.decided();

        await draft.dropIfCovered(true, 'saved');

        expect(draft.holding).toBe(false);
        expect(storage.discard).toHaveBeenCalledTimes(1);
    });

    it('content written before a deletion that ran after it needs a new draft', async () => {
        const { draft } = keeper();
        draft.checked(false);
        let finish = () => {};
        const writing = draft.store('edited', () => new Promise((resolve) => (finish = resolve)));

        const dropping = draft.dropIfCovered(true, 'saved');
        finish();
        await Promise.all([writing, dropping]);

        expect(draft.covers('edited')).toBe(false);
        expect(draft.covers('saved')).toBe(true);

        await draft.store('edited', async () => {});
        expect(draft.covers('edited')).toBe(true);
    });
});

describe('a crash draft left undecided', () => {
    it('closing the offer sets it aside, autosave goes on, and the next entry offers it', async () => {
        const storage = fakeStorage({ current: 'crash', aside: [] });
        const first = keeper(storage);
        first.draft.checked(storage.offered() !== null);

        await first.draft.undecided();

        expect(first.draft.holding).toBe(false);
        storage.drafts.current = 'this session';
        await first.draft.dropIfCovered(true, 'saved');
        expect(storage.drafts).toEqual({ current: null, aside: ['crash'] });

        const next = keeper(storage);
        expect(storage.offered()).toBe('crash');
        next.draft.checked(true);
        expect(next.draft.holding).toBe(true);
    });

    it('only a draft that did not open is set aside behind the others', async () => {
        const closed = keeper(fakeStorage({ current: 'closed', aside: [] }));
        await closed.draft.undecided();
        expect(closed.storage.setAside).toHaveBeenCalledWith(false);

        const damaged = keeper(fakeStorage({ current: 'damaged', aside: [] }));
        await damaged.draft.failedToOpen();
        expect(damaged.storage.setAside).toHaveBeenCalledWith(true);
        expect(damaged.draft.holding).toBe(false);
    });

    it('a failed check sets aside whatever draft there is and autosave goes on', async () => {
        const { storage, draft, log } = keeper(fakeStorage({ current: 'unknown', aside: [] }));

        await draft.checkFailed();

        expect(draft.holding).toBe(false);
        expect(storage.drafts.aside).toEqual(['unknown']);
        expect(log).not.toHaveBeenCalled();
    });

    it('with no room aside the draft stays, autosave stays off and the reason is logged', async () => {
        const { storage, draft, log } = keeper(
            fakeStorage({ current: 'third', aside: ['first', 'second'] })
        );

        await draft.checkFailed();

        expect(draft.holding).toBe(true);
        expect(storage.drafts).toEqual({ current: 'third', aside: ['first', 'second'] });
        expect(log).toHaveBeenCalledWith(expect.any(Error));
    });
});
