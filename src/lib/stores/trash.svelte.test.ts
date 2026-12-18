import { describe, it, expect, vi } from 'vitest';

vi.mock('#lib/services/tauri/index.js', () => ({
    clearDeletedHistory: vi.fn(),
    deleteWithRestoreInfo: vi.fn(),
    getDeletedItems: vi.fn(),
    restoreFromTrash: vi.fn(),
    restoreLastDeleted: vi.fn()
}));

vi.mock('#lib/services/sidecar-warnings.js', () => ({ warnSidecarFailures: vi.fn() }));

import { trashStore } from './trash.svelte';
import { restoreFromTrash } from '#lib/services/tauri/index.js';

describe('trashStore.restoreItem', () => {
    it('runs a restore requested during another one after it, instead of skipping it', async () => {
        const restored = { revision: null, sidecarFailures: [] };
        let finishFirst!: () => void;
        vi.mocked(restoreFromTrash)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    finishFirst = () => resolve(restored);
                })
            )
            .mockResolvedValueOnce(restored);

        const a = { originalPath: 'C:\\photos\\a.jpg', startedAt: 1, deletedAt: 2, revision: null };
        const b = { originalPath: 'C:\\photos\\b.jpg', startedAt: 3, deletedAt: 4, revision: null };
        const first = trashStore.restoreItem(a);
        const second = trashStore.restoreItem(b);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(restoreFromTrash).toHaveBeenCalledTimes(1);
        expect(trashStore.restoring).toBe(true);

        finishFirst();
        await Promise.all([first, second]);

        expect(vi.mocked(restoreFromTrash).mock.calls).toEqual([[a], [b]]);
        expect(trashStore.restoring).toBe(false);
    });
});
