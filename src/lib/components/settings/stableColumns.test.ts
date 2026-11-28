import { describe, it, expect } from 'vitest';
import { columnStarts } from './stableColumns';

describe('settings column split', () => {
    it('balances consecutive sections across the columns', () => {
        expect(columnStarts([300, 100, 100, 250, 150, 200], 3)).toEqual([2, 4]);
    });

    it('keeps a tall section alone in its column', () => {
        const [secondColumn] = columnStarts([900, 100, 100, 100], 3);

        expect(secondColumn).toBe(1);
    });

    it('uses no more columns than there are sections', () => {
        expect(columnStarts([100, 200], 3)).toEqual([1]);
    });

    it('needs no breaks for a single column', () => {
        expect(columnStarts([100, 200, 300], 1)).toEqual([]);
    });
});
