/** Collapses a stream of values into one application of the latest value per frame. */
export interface FrameCoalescer<T> {
    push(value: T): void;
    /** Latest pushed value, even if its frame has not run yet. */
    pending(): T;
    /** Applies the pending value immediately if a frame is scheduled, and cancels that frame. */
    flush(): void;
    cancel(): void;
}

/** `NoInfer` keeps a literal `initial` from narrowing `T`. */
export function coalesceFrame<T>(
    apply: (value: T) => void,
    initial: NoInfer<T>
): FrameCoalescer<T> {
    let frame: number | null = null;
    let value = initial;

    return {
        push(next: T): void {
            value = next;
            if (frame !== null) return;
            frame = requestAnimationFrame(() => {
                frame = null;
                apply(value);
            });
        },
        pending(): T {
            return value;
        },
        flush(): void {
            if (frame === null) return;
            cancelAnimationFrame(frame);
            frame = null;
            apply(value);
        },
        cancel(): void {
            if (frame === null) return;
            cancelAnimationFrame(frame);
            frame = null;
        }
    };
}
