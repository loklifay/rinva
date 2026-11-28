import { cancelBatch } from './batch-cancel.js';

class ActiveRuns {
    list = $state.raw<readonly BatchRun[]>([]);
}

/**
 * Running batch operations. Progress is shown in a floating panel, since the launch
 * dialog closes immediately to keep the gallery usable.
 */
export const activeRuns = new ActiveRuns();

/**
 * One batch run: progress for the panel, and cancellation. Cancel also aborts files the
 * backend is processing, if their requests go through [`BatchRun.track`].
 */
export class BatchRun {
    running = $state(false);
    label = $state('');
    /** Files finished, whether succeeded, skipped or failed. */
    progress = $state(0);
    total = $state(0);
    succeeded = $state(0);
    failed = $state(0);
    #cancelled = $state(false);
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- read only by cancel, never by markup
    readonly #requests = new Set<number>();
    #onCancel: (() => void) | null = null;

    get cancelled(): boolean {
        return this.#cancelled;
    }

    /** `onCancel` is for runners with their own cancellation that the flag and `track` do not cover. */
    start(total: number, label: string, onCancel?: () => void): void {
        this.#cancelled = false;
        this.#requests.clear();
        this.#onCancel = onCancel ?? null;
        this.running = true;
        this.label = label;
        this.progress = 0;
        this.total = total;
        this.succeeded = 0;
        this.failed = 0;
        if (!activeRuns.list.includes(this)) activeRuns.list = [...activeRuns.list, this];
    }

    finish(): void {
        this.running = false;
        this.#requests.clear();
        this.#onCancel = null;
        activeRuns.list = activeRuns.list.filter((run) => run !== this);
    }

    /** Registers backend request `requestId` so cancel aborts it while `work` runs. */
    async track<T>(requestId: number, work: () => Promise<T>): Promise<T> {
        this.#requests.add(requestId);
        try {
            return await work();
        } finally {
            this.#requests.delete(requestId);
        }
    }

    cancel(): void {
        this.#cancelled = true;
        cancelBatch(...this.#requests);
        this.#onCancel?.();
    }
}
