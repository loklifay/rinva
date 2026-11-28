<script lang="ts" generics="T extends string | number">
    import { Icon } from '#lib/components/ui/index.js';
    import type { IconName } from '#lib/icons.js';
    import { contextMenuStore, type ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
    import StableLabel from './StableLabel.svelte';

    interface Option {
        value: T;
        label: string;
        icon?: IconName;
        /** The option starts a new section; a separator is drawn above it. */
        sectionStart?: boolean;
    }

    interface Props {
        label: string;
        value: T;
        options: Option[];
        /** Field label shown next to the value; without it only the value is shown. */
        showLabel?: boolean;
        /** The button fills the owner's width and the arrow moves to the right edge. */
        stretch?: boolean;
        onchange: (value: T) => void;
    }

    let { label, value, options, showLabel = false, stretch = false, onchange }: Props = $props();

    const uid = $props.id();
    const source = $derived(`designer-select-${uid}`);
    let button: HTMLButtonElement | undefined = $state();

    const current = $derived(options.find((option) => option.value === value));
    const isOpen = $derived(contextMenuStore.isOpen(source));

    /**
     * The list opens in the shared page-level menu so a narrow floating panel does not clip it.
     */
    function toggle(): void {
        if (contextMenuStore.isOpen(source)) {
            contextMenuStore.close();
            return;
        }
        const rect = button?.getBoundingClientRect();
        if (!rect) return;
        contextMenuStore.open(
            rect.left,
            rect.bottom + 4,
            options.flatMap((option): ContextMenuEntry[] => {
                const item: ContextMenuEntry = {
                    id: String(option.value),
                    label: option.label,
                    icon: option.icon,
                    checked: option.value === value,
                    radio: true,
                    action: () => onchange(option.value)
                };
                return option.sectionStart ? [{ type: 'divider' }, item] : [item];
            }),
            source,
            label
        );
    }
</script>

<button
    bind:this={button}
    class="menu-select"
    class:open={isOpen}
    class:stretch
    data-menu-toggle
    aria-haspopup="menu"
    aria-expanded={isOpen}
    aria-label="{label}: {current?.label ?? ''}"
    title={label}
    onclick={toggle}
>
    {#if showLabel}<span class="menu-select-label">{label}</span>{/if}
    {#if current?.icon}<Icon name={current.icon} size={14} strokeWidth={1.5} />{/if}
    {#if stretch}
        <span class="menu-select-value">{current?.label ?? ''}</span>
    {:else}
        <StableLabel text={current?.label ?? ''} variants={options.map((option) => option.label)} />
    {/if}
    <Icon name="chevronDown" size={12} />
</button>

<style>
    .menu-select {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        flex-shrink: 0;
        height: 24px;
        padding: 0 var(--space-2xs) 0 var(--space-xs);
        background: transparent;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark);
        font-family: inherit;
        font-size: var(--font-sm);
        white-space: nowrap;
        cursor: pointer;
        transition: background-color var(--duration-fast);
    }

    .menu-select:hover,
    .menu-select.open {
        background: var(--on-dark-fill-hover);
    }

    .menu-select.stretch {
        width: 100%;
        flex-shrink: 1;
        min-width: 0;
    }

    .menu-select.stretch .menu-select-value {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        text-align: left;
    }

    .menu-select:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .menu-select-label {
        color: var(--on-dark-muted);
    }

    .menu-select :global(svg:last-child) {
        color: var(--on-dark-muted);
    }
</style>
