<script lang="ts">
    import type { Snippet } from 'svelte';

    interface Props {
        /** Button side: 28/36/44 or an exact pixel count. */
        size?: 'sm' | 'md' | 'lg' | number;
        /**
         * Also set when off (`active={false}`): only the prop's presence makes the button a toggle
         * with `aria-pressed`.
         */
        active?: boolean;
        danger?: boolean;
        class?: string;
        disabled?: boolean;
        title?: string;
        /** Accessible name when it is more detailed than the tooltip. */
        label?: string;
        onclick?: (event: MouseEvent) => void;
        ondblclick?: (event: MouseEvent) => void;
        oncontextmenu?: (event: MouseEvent) => void;
        children: Snippet;
    }

    let {
        size = 'md',
        active,
        danger = false,
        class: extraClass = '',
        disabled = false,
        title,
        label,
        onclick,
        ondblclick,
        oncontextmenu,
        children
    }: Props = $props();

    let named = $derived(typeof size === 'string' ? size : null);
    let custom = $derived(
        typeof size === 'number'
            ? `--icon-btn-size: ${size}px; --icon-btn-glyph: ${size / 2}px`
            : undefined
    );
</script>

<button
    class="icon-btn {named ? `icon-btn-${named}` : 'icon-btn-custom'} {extraClass}"
    class:active
    class:danger
    style={custom}
    {disabled}
    {title}
    aria-label={label ?? title}
    aria-pressed={active === undefined ? undefined : active}
    {onclick}
    {ondblclick}
    {oncontextmenu}
>
    {@render children()}
</button>

<style>
    /* The surface owner sets --icon-btn-*; designer panels and the slideshow are dark in both
       themes. */
    .icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: none;
        border-radius: var(--icon-btn-radius, var(--radius-md));
        background: var(--icon-btn-bg, transparent);
        color: var(--icon-btn-fg, var(--text-secondary));
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base),
            opacity var(--duration-base);
    }

    .icon-btn:hover:not(:disabled) {
        background: var(--icon-btn-bg-hover, var(--bg-tertiary));
        color: var(--icon-btn-fg-hover, var(--text-primary));
    }

    .icon-btn.danger:hover:not(:disabled) {
        color: var(--danger);
    }

    .icon-btn.active {
        background: var(--icon-btn-bg-active, var(--accent));
        color: var(--icon-btn-fg-active, var(--accent-text));
    }

    .icon-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    /* Font size is the glyph size, half the button side, not the --font-* scale. */
    .icon-btn-sm {
        width: 28px;
        height: 28px;
        font-size: 14px;
    }

    .icon-btn-md {
        width: 36px;
        height: 36px;
        font-size: 18px;
    }

    .icon-btn-lg {
        width: 44px;
        height: 44px;
        font-size: 22px;
    }

    /* Separate height for navigation buttons stretched along the frame edge. */
    .icon-btn-custom {
        width: var(--icon-btn-size);
        height: var(--icon-btn-height, var(--icon-btn-size));
        font-size: var(--icon-btn-glyph);
    }
</style>
