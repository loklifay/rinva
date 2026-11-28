import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import type { SidecarWarnings } from './sidecar-warnings.js';

export interface BatchSummary {
    done: number;
    skipped?: number;
    failed: number;
}

/** `failure` replaces the generic failure toast, e.g. with the file and the reason it stopped. */
export function announceBatchSummary(
    summary: BatchSummary,
    options: { sidecarWarnings?: SidecarWarnings; failure?: string } = {}
): void {
    const translate = get(t);
    const { done, skipped = 0, failed } = summary;
    if (done > 0) toast.success(translate('batch.batchComplete', { values: { count: done } }));
    options.sidecarWarnings?.show();
    if (skipped > 0) {
        toast.info(translate('fileTransfer.skipped', { values: { count: skipped } }));
    }
    if (options.failure) toast.error(options.failure);
    else if (failed > 0) {
        toast.error(translate('batch.batchFailed', { values: { count: failed } }));
    }
}
