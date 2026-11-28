<script lang="ts">
    import type { Snippet } from 'svelte';
    import type { IconName } from '#lib/icons.js';
    import Icon from './Icon.svelte';

    interface Props {
        /**
         * `danger` is a destructive primary action; `danger-ghost` is a destructive secondary one
         * with red text only.
         */
        variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost';
        size?: 'sm' | 'md' | 'lg';
        disabled?: boolean;
        /** Class for placing the button in the owner's layout; colors come from --btn-*. */
        class?: string;
        title?: string;
        /** Takes focus when `Modal` opens instead of the first element. */
        autofocus?: boolean;
        icon?: IconName;
        onclick?: () => void;
        children: Snippet;
    }

    let {
        variant = 'secondary',
        size = 'md',
        disabled = false,
        class: extraClass = '',
        title,
        autofocus = false,
        icon,
        onclick,
        children
    }: Props = $props();

    const ICON_SIZE = { sm: 14, md: 15, lg: 17 } as const;
</script>

<button
    class="btn btn-{variant} btn-{size} {extraClass}"
    {disabled}
    {title}
    aria-label={title}
    data-autofocus={autofocus || undefined}
    {onclick}
>
    {#if icon}
        <Icon name={icon} size={ICON_SIZE[size]} />
    {/if}
    {@render children()}
</button>

<style>
    .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: var(--space-sm);
        border: var(--btn-border, none);
        border-radius: var(--radius-md);
        cursor: pointer;
        font-weight: var(--weight-medium);
        transition:
            background-color var(--duration-base),
            color var(--duration-base),
            opacity var(--duration-base);
        white-space: nowrap;
    }

    .btn:hover:not(:disabled) {
        border-color: var(--btn-border-color-hover, currentColor);
    }

    .btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .btn-sm {
        padding: var(--space-xs) var(--space-md);
        font-size: var(--font-lg);
    }

    .btn-md {
        padding: var(--space-sm) var(--space-lg);
        font-size: var(--font-lg);
    }

    .btn-lg {
        padding: var(--space-md) var(--space-xl);
        font-size: var(--font-xl);
    }

    /* The surface owner sets --btn-*; dark modals and designer panels stay dark in light theme. */
    .btn-primary {
        background: var(--btn-primary-bg, var(--accent));
        color: var(--btn-primary-fg, var(--accent-text));
    }

    .btn-primary:hover:not(:disabled) {
        background: var(--btn-primary-bg-hover, var(--accent-hover));
    }

    .btn-secondary {
        background: var(--btn-secondary-bg, var(--bg-tertiary));
        color: var(--btn-secondary-fg, var(--text-primary));
    }

    .btn-secondary:hover:not(:disabled) {
        background: var(--btn-secondary-bg-hover, var(--bg-secondary));
    }

    .btn-ghost {
        background: transparent;
        color: var(--btn-ghost-fg, var(--text-secondary));
    }

    .btn-ghost:hover:not(:disabled) {
        background: var(--btn-ghost-bg-hover, var(--bg-tertiary));
        color: var(--btn-ghost-fg-hover, var(--text-primary));
    }

    .btn-danger {
        background: var(--btn-danger-bg, var(--danger-surface));
        color: var(--btn-danger-fg, #ffffff);
    }

    .btn-danger:hover:not(:disabled) {
        background: var(--btn-danger-bg-hover, var(--danger-surface-hover));
    }

    .btn-danger-ghost {
        background: transparent;
        color: var(--btn-danger-ghost-fg, var(--danger));
    }

    .btn-danger-ghost:hover:not(:disabled) {
        background: var(
            --btn-danger-ghost-bg-hover,
            color-mix(in srgb, var(--danger) 12%, transparent)
        );
    }
</style>
