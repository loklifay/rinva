<script lang="ts" generics="T extends string | number">
    import Icon from './Icon.svelte';
    import type { Snippet } from 'svelte';
    import { tick } from 'svelte';
    import { nextEnabledIndex } from './toggleGroup';

    interface Option {
        value: T;
        label: string;
        disabled?: boolean;
        /** Starts a new section; a separator line is drawn above it. */
        sectionStart?: boolean;
    }

    interface Props {
        /** Compared to option `value`s with `===`. */
        value: T;
        options: readonly Option[];
        label: string;
        onchange: (value: T) => void;
        disabled?: boolean;
        /** Class for placing the list in the owner's layout, not for coloring. */
        class?: string;
        /** Icon before the option label, in both the button and the list. */
        leading?: Snippet<[T]>;
    }

    let {
        value,
        options,
        label,
        onchange,
        disabled = false,
        class: extraClass = '',
        leading
    }: Props = $props();

    const uid = $props.id();

    const VERTICAL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End']);

    let open = $state(false);
    /** Option under the keyboard cursor; not necessarily the selected one. */
    let activeIndex = $state(0);
    let dropUp = $state(false);
    let triggerEl = $state<HTMLButtonElement>();
    let listEl = $state<HTMLUListElement>();

    let selected = $derived(options.find((option) => option.value === value));
    let optionId = (index: number) => `${uid}-option-${index}`;

    /** Type-ahead: consecutive letters search for an option and a pause restarts the search. */
    let typed = '';
    let typedTimer: ReturnType<typeof setTimeout> | null = null;

    function firstEnabled(from: number): number {
        for (let offset = 0; offset < options.length; offset++) {
            const index = (from + offset) % options.length;
            if (!options[index].disabled) return index;
        }
        return from;
    }

    async function openList() {
        if (disabled) return;
        const chosen = options.findIndex((option) => option.value === value);
        activeIndex = chosen === -1 ? firstEnabled(0) : chosen;
        open = true;
        await tick();
        placeList();
        scrollActiveIntoView();
    }

    function closeList() {
        open = false;
        triggerEl?.focus();
    }

    function choose(index: number) {
        const option = options[index];
        if (!option || option.disabled) return;
        if (option.value !== value) onchange(option.value);
        closeList();
    }

    /** The limit is the nearest scrollable ancestor, not the screen edge. */
    function clipBounds(): { top: number; bottom: number } {
        for (let node = triggerEl?.parentElement; node; node = node.parentElement) {
            const overflow = getComputedStyle(node).overflowY;
            if (overflow === 'auto' || overflow === 'scroll' || overflow === 'hidden') {
                const rect = node.getBoundingClientRect();
                return { top: rect.top, bottom: rect.bottom };
            }
        }
        return { top: 0, bottom: window.innerHeight };
    }

    /** Values are in viewport coordinates, so they stay comparable inside a `zoom`ed window. */
    function placeList() {
        if (!triggerEl || !listEl) return;
        const trigger = triggerEl.getBoundingClientRect();
        const height = listEl.getBoundingClientRect().height;
        const bounds = clipBounds();
        dropUp = bounds.bottom - trigger.bottom < height && trigger.top - bounds.top > height;
    }

    function scrollActiveIntoView() {
        document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: 'nearest' });
    }

    async function moveTo(index: number) {
        activeIndex = index;
        await tick();
        scrollActiveIntoView();
    }

    /**
     * A printable character typed on its own. Shortcuts with Ctrl, Alt or Meta and unfinished IME
     * input are not. AltGr reports Ctrl and Alt yet types a character.
     */
    function typedCharacter(event: KeyboardEvent): string | null {
        const { key } = event;
        if (event.isComposing || key.length !== 1 || key === ' ' || event.metaKey) return null;
        if ((event.ctrlKey || event.altKey) && !event.getModifierState('AltGraph')) return null;
        return key;
    }

    function jumpToTyped(event: KeyboardEvent): boolean {
        const key = typedCharacter(event);
        if (key === null) return false;

        if (typedTimer) clearTimeout(typedTimer);
        typedTimer = setTimeout(() => (typed = ''), 500);
        typed += key.toLowerCase();

        const match = options.findIndex(
            (option) => !option.disabled && option.label.toLowerCase().startsWith(typed)
        );
        if (match === -1) return false;

        if (open) void moveTo(match);
        else choose(match);
        return true;
    }

    function handleKeyDown(event: KeyboardEvent) {
        if (disabled) return;

        if (!open) {
            if (
                event.key === 'ArrowDown' ||
                event.key === 'ArrowUp' ||
                event.key === 'Enter' ||
                event.key === ' '
            ) {
                event.preventDefault();
                void openList();
                return;
            }
            if (jumpToTyped(event)) event.preventDefault();
            return;
        }

        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeList();
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            choose(activeIndex);
            return;
        }
        if (event.key === 'Tab') {
            choose(activeIndex);
            return;
        }

        if (VERTICAL_KEYS.has(event.key)) {
            const next = nextEnabledIndex(
                event.key,
                activeIndex,
                options.map((option) => !option.disabled)
            );
            if (next !== null) {
                event.preventDefault();
                void moveTo(next);
                return;
            }
        }

        if (jumpToTyped(event)) event.preventDefault();
    }

    $effect(() => {
        if (!open) return;

        function handlePointerDown(event: PointerEvent) {
            const target = event.target as Node;
            if (triggerEl?.contains(target) || listEl?.contains(target)) return;
            open = false;
        }

        document.addEventListener('pointerdown', handlePointerDown, true);
        return () => document.removeEventListener('pointerdown', handlePointerDown, true);
    });
</script>

<div class="select {extraClass}" class:open>
    <button
        bind:this={triggerEl}
        type="button"
        class="select-trigger"
        role="combobox"
        aria-controls="{uid}-list"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={label}
        aria-activedescendant={open ? optionId(activeIndex) : undefined}
        {disabled}
        onclick={() => (open ? closeList() : openList())}
        onkeydown={handleKeyDown}
    >
        <span class="select-value">
            {#if leading && selected}
                {@render leading(selected.value)}
            {/if}
            {selected?.label ?? ''}
        </span>
        <Icon name="chevronDown" size={16} class="select-arrow" />
    </button>

    {#if open}
        <ul
            bind:this={listEl}
            id="{uid}-list"
            class="select-list"
            class:drop-up={dropUp}
            role="listbox"
            aria-label={label}
            onmousedown={(event) => event.preventDefault()}
        >
            {#each options as option, index (option.value)}
                <!-- Not `separator`: an ARIA listbox owns only options and groups. -->
                {#if option.sectionStart && index > 0}
                    <li class="select-separator" role="none"></li>
                {/if}
                <!-- svelte-ignore a11y_click_events_have_key_events (keys go to the combobox via aria-activedescendant) -->
                <li
                    id={optionId(index)}
                    class="select-option"
                    class:active={index === activeIndex}
                    class:disabled={option.disabled}
                    role="option"
                    aria-selected={option.value === value}
                    aria-disabled={option.disabled}
                    onclick={() => choose(index)}
                    onpointermove={() => {
                        if (!option.disabled) activeIndex = index;
                    }}
                >
                    <span class="select-check">
                        {#if option.value === value}
                            <Icon name="check" size={14} />
                        {/if}
                    </span>
                    {#if leading}
                        {@render leading(option.value)}
                    {/if}
                    {option.label}
                </li>
            {/each}
        </ul>
    {/if}
</div>

<style>
    /* The surface owner sets --select-*. */
    .select {
        position: relative;
        width: fit-content;
        min-width: 160px;
    }

    .select-trigger {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-sm);
        width: 100%;
        padding: var(--space-sm) var(--space-md);
        border: 1px solid var(--select-border, var(--border));
        border-radius: var(--select-radius, var(--radius-md));
        background: var(--select-bg, var(--bg-secondary));
        color: var(--select-fg, var(--text-primary));
        font-size: var(--font-md);
        text-align: left;
        cursor: pointer;
        transition:
            border-color var(--duration-base),
            background-color var(--duration-base);
    }

    .select-trigger:hover:not(:disabled) {
        background: var(--select-bg-hover, var(--select-bg, var(--bg-secondary)));
    }

    .select-trigger:hover:not(:disabled) {
        border-color: var(--select-border-hover, var(--border-strong));
    }

    .select-value {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        min-width: 0;
    }

    .select-trigger:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .select.open .select-trigger {
        border-color: var(--select-border-hover, var(--border-strong));
    }

    .select-trigger :global(.select-arrow) {
        flex-shrink: 0;
        color: var(--select-fg-muted, var(--text-muted));
        transition: transform var(--duration-base);
    }

    .select.open .select-trigger :global(.select-arrow) {
        transform: rotate(180deg);
    }

    .select-list {
        position: absolute;
        top: calc(100% + var(--space-2xs));
        left: 0;
        right: 0;
        z-index: var(--z-sort-menu);
        max-height: 240px;
        margin: 0;
        padding: var(--space-2xs);
        list-style: none;
        overflow-y: auto;
        border: 1px solid var(--select-border, var(--border));
        border-radius: var(--select-radius, var(--radius-md));
        background: var(--select-list-bg, var(--bg-primary));
        box-shadow: var(--shadow-md);
        transform-origin: top center;
        animation: select-open var(--duration-slow) cubic-bezier(0.16, 1, 0.3, 1);
    }

    .select-list.drop-up {
        top: auto;
        bottom: calc(100% + var(--space-2xs));
        transform-origin: bottom center;
    }

    @keyframes select-open {
        from {
            opacity: 0;
            transform: scaleY(0.92) translateY(-4px);
        }
    }

    .select-option {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-xs) var(--space-sm);
        border-radius: var(--radius-sm);
        color: var(--select-fg, var(--text-primary));
        font-size: var(--font-md);
        cursor: pointer;
    }

    .select-option.active {
        background: var(--select-bg-active, var(--bg-tertiary));
    }

    .select-option.disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .select-separator {
        height: 1px;
        margin: var(--space-2xs) var(--space-sm);
        background: var(--select-separator, var(--border));
    }

    .select-check {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 14px;
        flex-shrink: 0;
        color: var(--select-fg-selected, var(--accent));
    }
</style>
