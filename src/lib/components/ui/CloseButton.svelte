<script lang="ts">
    import CloseIcon from './CloseIcon.svelte';
    import { t } from '#lib/i18n/index.js';

    interface Props {
        /** Button side in pixels; the glyph scales with it. */
        size?: number;
        /** `dark` is for surfaces dark in both themes, such as toasts and designer panels. */
        variant?: 'default' | 'dark';
        disabled?: boolean;
        class?: string;
        title?: string;
        onclick?: () => void;
    }

    let {
        size = 24,
        variant = 'default',
        disabled = false,
        class: extraClass = '',
        title,
        onclick
    }: Props = $props();

    let glyph = $derived(Math.round(size * 0.6));
    let label = $derived(title ?? $t('aria.close'));
</script>

<button
    class="close-button close-button-{variant} {extraClass}"
    class:hit-24={size < 24}
    style="--close-size: {size}px"
    {disabled}
    {onclick}
    title={label}
    aria-label={label}
>
    <CloseIcon size={glyph} />
</button>

<style>
    .close-button {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        width: var(--close-size);
        height: var(--close-size);
        padding: 0;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--text-secondary);
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base);
    }

    .close-button:hover:not(:disabled) {
        background: var(--bg-tertiary);
        color: var(--text-primary);
    }

    .close-button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .close-button-dark {
        color: var(--on-dark-muted);
    }

    .close-button-dark:hover:not(:disabled) {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark);
    }
</style>
