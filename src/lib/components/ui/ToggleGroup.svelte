<script lang="ts" generics="T">
    import { setContext, untrack, type Snippet } from 'svelte';
    import {
        TOGGLE_GROUP,
        insertByDomOrder,
        nextEnabledIndex,
        type ToggleGroupContext,
        type ToggleOptionEntry,
        type ToggleVariant
    } from './toggleGroup';

    interface Props {
        /** Compared to option `value`s with `===`; `null` and `undefined` mean no selection. */
        value: T | null | undefined;
        onchange: (value: T) => void;
        label?: string;
        variant?: ToggleVariant;
        wrap?: boolean;
        /** Full-width group; options share the width equally. */
        fill?: boolean;
        /** Minimum option width in pixels, for groups of short labels. */
        minWidth?: number;
        /**
         * Backing under the selected label too, for a group among toolbar buttons where a weight
         * change goes unnoticed.
         */
        textIndicator?: boolean;
        /** Large mode switch (`segmented`); the backing also sits under labels. */
        prominent?: boolean;
        children: Snippet;
    }

    let {
        value,
        onchange,
        label,
        variant = 'segmented',
        wrap = false,
        fill = false,
        minWidth,
        textIndicator = false,
        prominent = false,
        children
    }: Props = $props();

    /**
     * Options in markup order. `$state.raw` because entries are compared by identity and a deep
     * proxy would return a wrapper, making unregistration a no-op. Entries are immutable and the
     * list is always reassigned.
     */
    let entries = $state.raw<ToggleOptionEntry<T>[]>([]);

    setContext<ToggleGroupContext<T>>(TOGGLE_GROUP, {
        get variant() {
            return variant;
        },
        get value() {
            return value;
        },
        select(next) {
            if (next !== value) onchange(next);
        },
        /** Called from an option effect; `untrack` stops it subscribing to the list and looping. */
        register(entry) {
            untrack(() => {
                entries = insertByDomOrder(entries, entry);
            });
            return () => {
                untrack(() => {
                    entries = entries.filter((registered) => registered !== entry);
                });
            };
        },
        isTabStop(candidate) {
            if (candidate === value) return true;
            const chosen = entries.some((entry) => entry.value === value);
            return !chosen && entries[0]?.value === candidate;
        },
        /** An arrow also selects, via `click()`, so the option's own handler runs. */
        navigate(event, from) {
            const current = entries.findIndex((entry) => entry.el === from);
            if (current === -1) return;

            const next = nextEnabledIndex(
                event.key,
                current,
                entries.map((entry) => !entry.el.disabled)
            );
            if (next === null) return;

            event.preventDefault();
            entries[next].el.focus();
            entries[next].el.click();
        }
    });

    let groupEl = $state<HTMLDivElement>();
    let indicator = $state<{ x: number; y: number; width: number; height: number } | null>(null);
    /** The first measurement places the backing directly, without flying in from the corner. */
    let indicatorPlaced = $state(false);
    /** A group of icon-less labels: selection shows by font weight, with no backing. */
    let textual = $state(false);

    function measure() {
        textual =
            !textIndicator &&
            !prominent &&
            entries.length > 0 &&
            entries.every((entry) => !entry.el.classList.contains('icon'));
        const active = entries.find((entry) => entry.value === value)?.el;
        if (!active || textual) {
            indicator = null;
            indicatorPlaced = false;
            return;
        }
        indicator = {
            x: active.offsetLeft,
            y: active.offsetTop,
            width: active.offsetWidth,
            height: active.offsetHeight
        };
    }

    /** Also remeasured on resize: labels change with the language and the group wraps. */
    $effect(() => {
        if (variant !== 'segmented' || !groupEl) return;
        void value;
        const registered = entries;
        untrack(measure);
        const frame = requestAnimationFrame(() => (indicatorPlaced = indicator !== null));
        const observer = new ResizeObserver(() => measure());
        observer.observe(groupEl);
        for (const entry of registered) observer.observe(entry.el);
        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
        };
    });
</script>

<div
    bind:this={groupEl}
    class="toggle-group toggle-group-{variant}"
    class:textual={variant === 'segmented' && textual}
    class:prominent={variant === 'segmented' && prominent}
    class:wrap
    class:fill
    style={minWidth === undefined ? undefined : `--toggle-min-width: ${minWidth}px`}
    role="radiogroup"
    aria-label={label}
>
    {#if variant === 'segmented' && indicator}
        <span
            class="toggle-indicator"
            class:placed={indicatorPlaced}
            aria-hidden="true"
            style:transform="translate({indicator.x}px, {indicator.y}px)"
            style:width="{indicator.width}px"
            style:height="{indicator.height}px"
        ></span>
    {/if}
    {@render children()}
</div>

<style>
    /* The surface owner sets --toggle-*. */
    .toggle-group {
        display: flex;
        gap: var(--space-3xs);
    }

    .toggle-group-segmented {
        position: relative;
        background: var(--toggle-group-bg, var(--bg-tertiary));
        border-radius: var(--toggle-group-radius, var(--radius-md));
        padding: var(--space-3xs);
    }

    .toggle-indicator {
        position: absolute;
        top: 0;
        left: 0;
        border-radius: var(--toggle-indicator-radius, var(--radius-sm));
        background: var(--toggle-bg-active, var(--bg-primary));
        box-shadow: var(--shadow-sm);
        pointer-events: none;
    }

    .toggle-indicator.placed {
        transition:
            transform var(--duration-slower) cubic-bezier(0.34, 1.3, 0.64, 1),
            width var(--duration-slower) cubic-bezier(0.34, 1.3, 0.64, 1),
            height var(--duration-slower);
    }

    .toggle-group-segmented > :global(.toggle-option) {
        position: relative;
        z-index: 1;
    }

    .toggle-group-segmented > :global(.toggle-option.active) {
        background: transparent;
    }

    .toggle-group-segmented.textual {
        background: transparent;
    }

    .toggle-group-segmented.textual > :global(.toggle-option:hover:not(:disabled)) {
        background: transparent;
    }

    .toggle-group-segmented.textual > :global(.toggle-option.active) {
        color: var(--toggle-fg-active, var(--text-primary));
        font-weight: var(--weight-semibold);
    }

    .toggle-group-segmented.prominent {
        padding: var(--space-2xs);
        border-radius: var(--toggle-group-radius, var(--radius-lg));
    }

    .toggle-group-segmented.prominent > :global(.toggle-option) {
        gap: var(--space-xs);
        padding: var(--space-xs) var(--space-lg);
        border-radius: var(--radius-md);
        font-size: var(--font-md);
    }

    .toggle-group-segmented.prominent > :global(.toggle-option.active) {
        color: var(--toggle-fg-active, var(--text-primary));
    }

    .toggle-group-segmented.prominent .toggle-indicator {
        border-radius: var(--radius-md);
    }

    .toggle-group.fill {
        width: 100%;
    }

    .toggle-group.fill > :global(.toggle-option) {
        flex: 1 1 0;
    }

    .toggle-group.wrap {
        flex-wrap: wrap;
        gap: var(--space-2xs);
    }

    /* The role survives `display: contents` in the accessibility tree since Chromium 89. */
    .toggle-group-bare {
        display: contents;
    }

    /* In a narrow window the setting label moves above the group. */
    @media (max-width: 600px) {
        .toggle-group-segmented {
            width: 100%;
            justify-content: center;
        }
    }
</style>
