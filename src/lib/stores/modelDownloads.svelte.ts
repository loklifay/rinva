import { listen } from '@tauri-apps/api/event';
import { downloadModel } from '#lib/services/tauri/backgroundService.js';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { errorText, isCancelled } from '#lib/errors.js';
import { logError } from '#lib/services/diagnostics.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';

interface ActiveDownload {
    requestId: number;
    progress: number;
}

/**
 * Model downloads live outside the settings tab that starts them, so progress, cancellation and
 * the outcome survive closing and reopening it.
 */
function createModelDownloads() {
    const active = $state<Record<string, ActiveDownload>>({});
    let failure = $state<string | null>(null);
    /** Grows with every completed download. The model list reloads on change. */
    let completed = $state(0);
    let subscription: Promise<void> | null = null;

    /** One listener for the app's lifetime. A failed registration is retried by the next start. */
    function followProgress(): Promise<void> {
        subscription ??= listen<{ modelId: string; progress: number }>(
            'model-download-progress',
            (event) => {
                const download = active[event.payload.modelId];
                if (download) download.progress = event.payload.progress;
            }
        ).then(
            () => {},
            (e: unknown) => {
                subscription = null;
                logError('Failed to listen for model-download-progress', e);
            }
        );
        return subscription;
    }

    return {
        get failure() {
            return failure;
        },
        get completed() {
            return completed;
        },
        isActive(modelId: string): boolean {
            return modelId in active;
        },
        progress(modelId: string): number {
            return active[modelId]?.progress ?? 0;
        },
        /** A partial download is kept, and the next start resumes it. */
        async start(modelId: string): Promise<void> {
            if (modelId in active) return;
            const requestId = nextBatchId();
            active[modelId] = { requestId, progress: 0 };
            failure = null;
            try {
                await followProgress();
                await downloadModel(requestId, modelId);
                settingsStore.addBackgroundRemovalDownloadedModel(modelId);
                completed += 1;
            } catch (e) {
                if (!isCancelled(e)) failure = errorText(e);
            } finally {
                delete active[modelId];
            }
        },
        cancel(modelId: string) {
            const download = active[modelId];
            if (download) cancelBatch(download.requestId);
        }
    };
}

export const modelDownloads = createModelDownloads();
