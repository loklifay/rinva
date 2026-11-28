export type Unlisten = () => void;

export interface Listeners {
    /**
     * A failed registration goes to `onError` and does not affect the others; without
     * `onError` the returned promise rejects.
     */
    add(register: () => Promise<Unlisten>, onError?: (error: unknown) => void): Promise<void>;
    /** Unsubscribes everything registered so far and anything registered later. */
    dispose(): void;
}

/**
 * A component's Tauri event subscriptions. A registration that resolves after `dispose`
 * is unsubscribed immediately.
 */
export function createListeners(): Listeners {
    const stops: Unlisten[] = [];
    let disposed = false;
    return {
        async add(register, onError) {
            let stop: Unlisten;
            try {
                stop = await register();
            } catch (error) {
                if (!onError) throw error;
                onError(error);
                return;
            }
            if (disposed) stop();
            else stops.push(stop);
        },
        dispose() {
            disposed = true;
            for (const stop of stops.splice(0)) stop();
        }
    };
}
