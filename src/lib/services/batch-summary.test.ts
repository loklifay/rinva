import { describe, it, expect, beforeEach, vi } from 'vitest';
import { announceBatchSummary } from './batch-summary';
import type { SidecarWarnings } from './sidecar-warnings';

const shown: string[] = [];

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string, options?: unknown) => string) => void) => {
            cb((key, options) => `${key} ${JSON.stringify(options)}`);
            return () => {};
        }
    }
}));

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: {
        success: (text: string) => shown.push(`success ${text}`),
        info: (text: string) => shown.push(`info ${text}`),
        error: (text: string) => shown.push(`error ${text}`)
    }
}));

const sidecarWarnings = { show: () => shown.push('sidecars') } as unknown as SidecarWarnings;

describe('batch summary', () => {
    beforeEach(() => {
        shown.length = 0;
    });

    it('processed files, companions, skips and failures come in a fixed order', () => {
        announceBatchSummary({ done: 3, skipped: 1, failed: 2 }, { sidecarWarnings });

        expect(shown).toEqual([
            'success batch.batchComplete {"values":{"count":3}}',
            'sidecars',
            'info fileTransfer.skipped {"values":{"count":1}}',
            'error batch.batchFailed {"values":{"count":2}}'
        ]);
    });

    it('shows nothing without processed files, skips or failures', () => {
        announceBatchSummary({ done: 0, failed: 0 });

        expect(shown).toEqual([]);
    });

    it('its own stop reason replaces the generic failure toast', () => {
        announceBatchSummary({ done: 1, failed: 1 }, { failure: 'stopped at a.jpg' });

        expect(shown).toEqual([
            'success batch.batchComplete {"values":{"count":1}}',
            'error stopped at a.jpg'
        ]);
    });
});
