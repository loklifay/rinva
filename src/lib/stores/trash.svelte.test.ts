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
        let finishFirst!: () => void;
        vi.mocked(restoreFromTrash)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    finishFirst = () => resolve([]);
                })
            )
            .mockResolvedValueOnce([]);

        const first = trashStore.restoreItem('C:\\photos\\a.jpg');
        const second = trashStore.restoreItem('C:\\photos\\b.jpg');
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(restoreFromTrash).toHaveBeenCalledTimes(1);
        expect(trashStore.restoring).toBe(true);

        finishFirst();
        await Promise.all([first, second]);

        expect(vi.mocked(restoreFromTrash).mock.calls).toEqual([
            ['C:\\photos\\a.jpg'],
            ['C:\\photos\\b.jpg']
        ]);
        expect(trashStore.restoring).toBe(false);
    });
});
