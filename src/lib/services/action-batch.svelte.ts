import { designerSession } from '#lib/stores/designerSession.svelte.js';
import { overlayStore } from '#lib/stores/overlay.svelte.js';

/** Files a designer operation is requested for; the modal manager renders the dialog. */
export const actionBatchRequest = $state<{ paths: string[] }>({ paths: [] });

export function requestActionBatch(paths: readonly string[]): void {
    if (paths.length === 0) return;
    actionBatchRequest.paths = [...paths];
    overlayStore.set('batchAction', true);
}

/**
 * A batch and designer mode share one store and cannot run together. The flag lives
 * here to keep designer code out of the viewer's startup bundle.
 */
const batch = $state({ running: false });

export function actionBatchRunning(): boolean {
    return batch.running;
}

/** Claims the designer store; `false` when designer mode or another batch holds it. */
export function claimDesignerForBatch(): boolean {
    if (batch.running || designerSession.active) return false;
    batch.running = true;
    return true;
}

export function releaseDesignerFromBatch(): void {
    if (!batch.running) return;
    batch.running = false;
    designerSession.deactivate();
}
