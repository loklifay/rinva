/**
 * A panel at the window edge that hides once the cursor leaves both the edge and the panel. The
 * timer starts on leaving and is not restarted by movement.
 */
export class EdgeDock {
    hidden = $state(false);
    #timer: ReturnType<typeof setTimeout> | null = null;

    reveal(): void {
        this.dispose();
        this.hidden = false;
    }

    /** An armed timer is kept; a new delay starts with the next departure. */
    leave(delayMs: number): void {
        if (this.hidden || this.#timer) return;
        this.#timer = setTimeout(() => {
            this.#timer = null;
            this.hidden = true;
        }, delayMs);
    }

    dispose(): void {
        if (this.#timer === null) return;
        clearTimeout(this.#timer);
        this.#timer = null;
    }
}
