import { describe, it, expect, vi } from 'vitest';
import { createDraftKeeper } from './draftKeeper';

function keeper() {
    const discard = vi.fn(async () => {});
    return { discard, draft: createDraftKeeper(discard) };
}

describe('autosave draft cleanup', () => {
    it('keeps any draft until the check for a crash draft answers', () => {
        const { discard, draft } = keeper();

        expect(draft.dropIfCovered(true)).toBeNull();
        expect(draft.holding).toBe(true);
        expect(discard).not.toHaveBeenCalled();
    });

    it('deletes the draft of a clean document', async () => {
        const { discard, draft } = keeper();
        draft.checked(false);

        await draft.dropIfCovered(true);

        expect(discard).toHaveBeenCalledTimes(1);
    });

    it('keeps the draft while the document has unsaved edits', () => {
        const { discard, draft } = keeper();
        draft.checked(false);

        expect(draft.dropIfCovered(false)).toBeNull();
        expect(discard).not.toHaveBeenCalled();
    });

    it('never touches a crash draft the user has not restored or discarded', () => {
        const { discard, draft } = keeper();
        draft.checked(true);

        expect(draft.dropIfCovered(true)).toBeNull();
        expect(draft.holding).toBe(true);
        expect(discard).not.toHaveBeenCalled();
    });

    it('deletes a crash draft once the user decided about it', async () => {
        const { discard, draft } = keeper();
        draft.checked(true);
        draft.decided();

        await draft.dropIfCovered(true);

        expect(draft.holding).toBe(false);
        expect(discard).toHaveBeenCalledTimes(1);
    });
});
