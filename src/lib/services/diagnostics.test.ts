import { describe, it, expect, vi } from 'vitest';

const mockInvoke = vi.fn().mockResolvedValue(undefined);

vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }));

vi.mock('#lib/i18n/index.js', () => ({
    t: { subscribe: () => () => {} },
    locale: { subscribe: () => () => {} }
}));

const { logError } = await import('./diagnostics');

describe('frontend log', () => {
    it('a backend failure is logged with its code and reason', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});

        logError('Autosave failed', {
            code: 'file.tooLarge',
            params: {},
            detail: 'Project is too large to open'
        });

        expect(mockInvoke).toHaveBeenCalledWith('log_frontend', {
            level: 'error',
            message: 'Autosave failed: file.tooLarge: Project is too large to open'
        });
    });
});
