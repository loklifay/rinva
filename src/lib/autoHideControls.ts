/** `mousemove` fires per pixel, so the timer is re-armed at most once per interval. */
const ARM_THROTTLE_MS = 250;

export interface AutoHideControls {
    /** `force` skips the re-arm threshold; for one-off events, not `mousemove` streams. */
    arm(force?: boolean): void;
    cancel(): void;
}

export interface AutoHideOptions {
    hideDelayMs: number;
    show: () => void;
    hide: () => void;
    canHide?: () => boolean;
}

export function createAutoHide({
    hideDelayMs,
    show,
    hide,
    canHide
}: AutoHideOptions): AutoHideControls {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastArm = 0;

    return {
        arm(force = false): void {
            show();
            const now = performance.now();
            if (!force && now - lastArm < ARM_THROTTLE_MS) return;
            lastArm = now;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                if (!canHide || canHide()) hide();
            }, hideDelayMs);
        },
        cancel(): void {
            if (timer === null) return;
            clearTimeout(timer);
            timer = null;
        }
    };
}
