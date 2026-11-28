import { describe, it, expect } from 'vitest';
import { createContentRevisions } from './content-revisions';

describe('content revisions', () => {
    it('a file change distinguishes the previous revision from the current one', () => {
        const revisions = createContentRevisions();
        const before = revisions.of('a.jpg');

        revisions.bump('a.jpg');

        expect(revisions.of('a.jpg')).not.toBe(before);
        expect(revisions.of('b.jpg')).toBe(before);
    });

    it('forgotten entries do not accumulate, and revisions taken earlier become stale', () => {
        const revisions = createContentRevisions();
        const untouched = revisions.of('b.jpg');
        for (const path of ['a.jpg', 'c.jpg', 'd.jpg']) revisions.bump(path);
        const changed = revisions.of('a.jpg');

        revisions.forget();

        expect(revisions.size).toBe(0);
        expect(revisions.of('a.jpg')).not.toBe(changed);
        expect(revisions.of('b.jpg')).not.toBe(untouched);
    });

    it('forgetting leaves revisions alone when nothing changed', () => {
        const revisions = createContentRevisions();
        const before = revisions.of('a.jpg');

        revisions.forget();

        expect(revisions.of('a.jpg')).toBe(before);
    });
});
