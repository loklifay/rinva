/** Milliseconds a running operation waits before its indicator appears. */
export const REVEAL_DELAY_MS = 500;

/**
 * Visibility of a long-operation indicator, delayed by [`REVEAL_DELAY_MS`] to avoid a
 * one-frame flash. Only showing is delayed; hiding is immediate.
 */
export function createDelayedReveal(delayMs: number = REVEAL_DELAY_MS) {
    let visible = $state(false);
    let timer: ReturnType<typeof setTimeout> | null = null;

    function cancelTimer() {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
    }

    return {
        get visible(): boolean {
            return visible;
        },

        set(active: boolean): void {
            if (!active) {
                cancelTimer();
                visible = false;
                return;
            }
            if (visible || timer !== null) return;
            timer = setTimeout(() => {
                timer = null;
                visible = true;
            }, delayMs);
        },

        dispose(): void {
            cancelTimer();
        }
    };
}
