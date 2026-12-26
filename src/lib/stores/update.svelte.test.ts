import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#lib/services/tauri/updateService.js', () => ({
    checkForUpdate: vi.fn()
}));

// The real `errorText` pulls in dictionaries and the locale.
vi.mock('#lib/errors.js', () => ({
    errorText: (error: unknown) => String(error)
}));

import { checkForUpdate } from '#lib/services/tauri/updateService.js';
import { updateStore } from './update.svelte';

const check = vi.mocked(checkForUpdate);

describe('updateStore', () => {
    beforeEach(() => {
        check.mockReset();
    });

    it('maps a found update onto fields', async () => {
        check.mockResolvedValue({
            status: 'available',
            version: '2026.9.1',
            currentVersion: '2026.8.23',
            notes: '### Bug Fixes\n- fixed something',
            portable: true
        });

        expect(await updateStore.check()).toEqual({
            kind: 'available',
            version: '2026.9.1',
            currentVersion: '2026.8.23',
            notes: '### Bug Fixes\n- fixed something',
            portable: true
        });
        expect(updateStore.status.kind).toBe('available');
    });

    it.each(['upToDate', 'notConfigured'] as const)(
        'passes the "%s" response through as is',
        async (status) => {
            check.mockResolvedValue({ status });

            expect(await updateStore.check()).toEqual({ kind: status });
        }
    );

    it('turns a failure into a state with a message instead of throwing', async () => {
        check.mockRejectedValue(new Error('no network'));

        expect(await updateStore.check()).toEqual({
            kind: 'failed',
            message: 'Error: no network'
        });
    });

    it('checks again after a failure', async () => {
        check.mockRejectedValueOnce(new Error('timed out'));
        check.mockResolvedValueOnce({ status: 'upToDate' });

        await updateStore.check();

        expect(await updateStore.check()).toEqual({ kind: 'upToDate' });
    });

    it('does not start a second check on top of a running one', async () => {
        let release: ((value: { status: 'upToDate' }) => void) | undefined;
        check.mockReturnValue(
            new Promise((resolve) => {
                release = resolve;
            })
        );

        const first = updateStore.check();
        const second = updateStore.check();

        expect(await second).toEqual({ kind: 'checking' });
        expect(check).toHaveBeenCalledTimes(1);

        release?.({ status: 'upToDate' });
        expect(await first).toEqual({ kind: 'upToDate' });
    });
});
