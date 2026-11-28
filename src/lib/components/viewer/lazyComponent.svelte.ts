import type { Component } from 'svelte';
import { logError } from '#lib/services/diagnostics.js';

export interface LazyComponent<T> {
    /** The loaded component; `null` while the chunk is pending or failed. */
    readonly component: T | null;
    /**
     * Loads the chunk if absent. `false` means the load failed; the next call retries.
     */
    ensure(): Promise<boolean>;
}

/**
 * A component from a separate chunk. Concurrent callers share one load; a failure is not cached,
 * as a chunk read can fail transiently.
 */
export function lazyComponent<T extends Component<never>>(
    loader: () => Promise<{ default: T }>
): LazyComponent<T> {
    let component = $state<T | null>(null);
    let loading: Promise<boolean> | null = null;

    return {
        get component() {
            return component;
        },

        ensure() {
            if (component) return Promise.resolve(true);
            loading ??= loader().then(
                (module) => {
                    component = module.default;
                    return true;
                },
                (error: unknown) => {
                    loading = null;
                    logError('Failed to load a lazy component', error);
                    return false;
                }
            );
            return loading;
        }
    };
}
