<script lang="ts">
    import type { Toast, ToastType } from '#lib/stores/toast.svelte.js';
    import {
        dismissToast,
        pauseToast,
        resumeToast,
        runToastAction
    } from '#lib/stores/toast.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import CloseButton from './CloseButton.svelte';
    import Icon from './Icon.svelte';
    import IconButton from './IconButton.svelte';

    interface Props {
        toast: Toast;
    }

    let { toast }: Props = $props();

    let startX = $state(0);
    let currentX = $state(0);
    let isDragging = $state(false);
    let translateX = $state(0);

    const SWIPE_THRESHOLD = 80;

    function handlePointerDown(e: PointerEvent) {
        startX = e.clientX;
        currentX = e.clientX;
        isDragging = true;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
    }

    function handlePointerMove(e: PointerEvent) {
        if (!isDragging) return;
        currentX = e.clientX;
        const diff = currentX - startX;
        translateX = Math.max(0, diff);
    }

    function handlePointerUp(e: PointerEvent) {
        if (!isDragging) return;
        isDragging = false;
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);

        if (translateX > SWIPE_THRESHOLD) {
            dismissToast(toast.id);
        } else {
            translateX = 0;
        }
    }

    function handleClose() {
        dismissToast(toast.id);
    }

    /** `alert` interrupts the screen reader, so use it only where a miss is costly. */
    const role = $derived(toast.type === 'warning' || toast.type === 'error' ? 'alert' : 'status');

    const iconPaths: Record<ToastType, string> = {
        info: 'M12 16v-4m0-4h.01M22 12c0 5.523-4.477 10-10 10S2 17.523 2 12 6.477 2 12 2s10 4.477 10 10z',
        success: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z',
        warning:
            'M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z',
        error: 'M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z'
    };
</script>

<div
    class="toast toast-{toast.type}"
    class:dismissing={toast.dismissing}
    class:dragging={isDragging}
    style="transform: translateX({translateX}px); opacity: {1 - translateX / 200}"
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onpointerenter={() => pauseToast(toast.id)}
    onpointerleave={() => resumeToast(toast.id)}
    onfocusin={() => pauseToast(toast.id)}
    onfocusout={() => resumeToast(toast.id)}
    {role}
>
    <div class="toast-stripe"></div>
    <svg
        class="toast-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
    >
        <path d={iconPaths[toast.type]} />
    </svg>
    <span class="toast-message">{toast.message}</span>
    {#if toast.action}
        <IconButton
            size={24}
            class="toast-action"
            onclick={() => runToastAction(toast.id)}
            title={toast.action.label}
        >
            <Icon name={toast.action.icon} size={16} />
        </IconButton>
    {/if}
    <CloseButton variant="dark" onclick={handleClose} title={$t('aria.dismissToast')} />
</div>

<style>
    .toast {
        /* The toast is dark in both themes; button colors come from here. */
        --icon-btn-fg: var(--on-dark);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg: var(--on-dark-fill-hover);
        --icon-btn-bg-hover: var(--on-dark-fill-active);
        --icon-btn-radius: var(--radius-sm);

        position: relative;
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-md) var(--space-md);
        padding-left: var(--space-lg);
        border-radius: var(--radius-lg);
        background: var(--on-dark-surface);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        box-shadow: var(--shadow-md);
        cursor: grab;
        touch-action: pan-y;
        transition:
            transform var(--duration-slow),
            opacity var(--duration-slow),
            box-shadow var(--duration-base);
        min-width: 260px;
        max-width: 360px;
        overflow: hidden;
    }

    .toast:active,
    .toast.dragging {
        cursor: grabbing;
        transition: none;
    }

    .toast:hover {
        box-shadow: var(--shadow-lg);
    }

    .toast.dismissing {
        animation: slideOut 0.3s ease forwards;
    }

    @keyframes slideOut {
        to {
            transform: translateX(120%);
            opacity: 0;
        }
    }

    .toast-stripe {
        position: absolute;
        left: 0;
        top: 0;
        bottom: 0;
        width: 3px;
        border-radius: var(--radius-lg) 0 0 var(--radius-lg);
    }

    .toast-info .toast-stripe {
        background: var(--toast-info);
    }

    .toast-info .toast-icon {
        color: var(--toast-info-icon);
    }

    .toast-success .toast-stripe {
        background: var(--toast-success);
    }

    .toast-success .toast-icon {
        color: var(--toast-success-icon);
    }

    .toast-warning .toast-stripe {
        background: var(--toast-warning);
    }

    .toast-warning .toast-icon {
        color: var(--toast-warning-icon);
    }

    .toast-error .toast-stripe {
        background: var(--toast-error);
    }

    .toast-error .toast-icon {
        color: var(--toast-error-icon);
    }

    .toast-icon {
        width: 18px;
        height: 18px;
        flex-shrink: 0;
    }

    .toast-message {
        flex: 1;
        font-size: var(--font-md);
        color: var(--on-dark-body);
        line-height: 1.4;
        user-select: none;
    }
</style>
