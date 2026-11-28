import { logError } from '#lib/services/diagnostics.js';
import type { IconName } from '#lib/icons.js';

export type ToastType = 'info' | 'success' | 'warning' | 'error';

/** The single button inside a toast, e.g. undoing a deletion. */
export interface ToastAction {
    icon: IconName;
    /** Localized label, used as the aria-label and tooltip. */
    label: string;
    run: () => void | Promise<void>;
}

export interface Toast {
    id: number;
    message: string;
    type: ToastType;
    duration: number;
    action?: ToastAction;
    dismissing?: boolean;
}

export interface ToastOptions {
    duration?: number;
    action?: ToastAction;
}

const MAX_TOASTS = 3;

/** Duration scales with the cost of missing it: an error must be readable, a toast with a button also clickable. */
const DURATIONS: Record<ToastType, number> = {
    info: 2500,
    success: 2500,
    warning: 4000,
    error: 6000
};

const ACTION_DURATION = 8000;

/** On overflow the cheapest toast is evicted first; among equals, the oldest. */
function evictionCost(toast: Toast): number {
    if (toast.dismissing) return -1;
    if (toast.action) return Infinity;
    return DURATIONS[toast.type];
}

interface AutoTimer {
    /** `null` while the countdown is paused (cursor or focus inside the toast). */
    handle: ReturnType<typeof setTimeout> | null;
    remaining: number;
    startedAt: number;
}

let toasts = $state<Toast[]>([]);
let nextId = 0;

// Timers are read only imperatively.
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const autoTimers = new Map<number, AutoTimer>();
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const dismissTimers = new Map<number, ReturnType<typeof setTimeout>>();

export function getToasts(): Toast[] {
    return toasts;
}

function scheduleAuto(id: number, ms: number): void {
    const handle = setTimeout(() => {
        autoTimers.delete(id);
        dismissToast(id);
    }, ms);
    autoTimers.set(id, { handle, remaining: ms, startedAt: Date.now() });
}

function addToast(message: string, type: ToastType, options?: ToastOptions): number {
    const id = nextId++;
    const action = options?.action;
    const duration = options?.duration ?? (action ? ACTION_DURATION : DURATIONS[type]);

    const toast: Toast = { id, message, type, duration, action };

    if (toasts.length >= MAX_TOASTS) {
        const victim = toasts.reduce((cheapest, t) =>
            evictionCost(t) < evictionCost(cheapest) ? t : cheapest
        );
        clearToastTimers(victim.id);
        toasts = toasts.filter((t) => t.id !== victim.id);
    }

    toasts = [...toasts, toast];

    if (duration > 0) {
        scheduleAuto(id, duration);
    }

    return id;
}

export function pauseToast(id: number): void {
    const timer = autoTimers.get(id);
    if (!timer || timer.handle === null) return;

    clearTimeout(timer.handle);
    timer.handle = null;
    timer.remaining = Math.max(0, timer.remaining - (Date.now() - timer.startedAt));
}

export function resumeToast(id: number): void {
    const timer = autoTimers.get(id);
    if (!timer || timer.handle !== null) return;

    scheduleAuto(id, timer.remaining);
}

/**
 * The toast stays 300 ms for its exit animation; `dismissing` blocks a second run of the
 * action meanwhile. The action reports its own failures.
 */
export async function runToastAction(id: number): Promise<void> {
    const toast = toasts.find((t) => t.id === id);
    if (!toast?.action || toast.dismissing) return;

    dismissToast(id);
    try {
        await toast.action.run();
    } catch (e) {
        logError('Toast action failed', e);
    }
}

export function dismissToast(id: number): void {
    const existing = toasts.find((t) => t.id === id);
    if (!existing || existing.dismissing) return;

    const autoTimer = autoTimers.get(id);

    if (autoTimer) {
        if (autoTimer.handle !== null) clearTimeout(autoTimer.handle);
        autoTimers.delete(id);
    }

    toasts = toasts.map((t) => (t.id === id ? { ...t, dismissing: true } : t));

    const timer = setTimeout(() => {
        dismissTimers.delete(id);
        removeToast(id);
    }, 300);
    dismissTimers.set(id, timer);
}

function removeToast(id: number): void {
    clearToastTimers(id);
    toasts = toasts.filter((t) => t.id !== id);
}

function clearToastTimers(id: number): void {
    const autoTimer = autoTimers.get(id);
    if (autoTimer) {
        if (autoTimer.handle !== null) clearTimeout(autoTimer.handle);
        autoTimers.delete(id);
    }
    const dismissTimer = dismissTimers.get(id);
    if (dismissTimer) {
        clearTimeout(dismissTimer);
        dismissTimers.delete(id);
    }
}

export const toast = {
    info: (message: string, options?: ToastOptions) => addToast(message, 'info', options),
    success: (message: string, options?: ToastOptions) => addToast(message, 'success', options),
    warning: (message: string, options?: ToastOptions) => addToast(message, 'warning', options),
    error: (message: string, options?: ToastOptions) => addToast(message, 'error', options)
};
