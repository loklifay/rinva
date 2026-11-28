/**
 * Preview resolution that follows the target size after a delay, so a slider drag does not
 * trigger a decode per step. The first value applies immediately.
 */
export function trailingThumbnailSize(
    target: () => number,
    delayMs = 300
): { readonly value: number; cancel(): void } {
    let effective = $state(0);
    let timer: ReturnType<typeof setTimeout> | null = null;

    $effect(() => {
        const size = target();
        if (effective === 0) {
            effective = size;
            return;
        }
        if (size === effective) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            effective = size;
        }, delayMs);
    });

    return {
        get value() {
            return effective;
        },
        cancel() {
            if (timer) clearTimeout(timer);
            timer = null;
        }
    };
}
