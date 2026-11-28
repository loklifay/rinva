<script lang="ts" generics="T">
    import { getContext, type Snippet } from 'svelte';
    import { TOGGLE_GROUP, type ToggleGroupContext, type ToggleVariant } from './toggleGroup';

    interface Props {
        /** Option value within a [`ToggleGroup`]. */
        value?: T;
        /** Standalone on/off state outside a group (`aria-pressed`); ignored inside one. */
        active?: boolean;
        icon?: boolean;
        /** Third filter state: excluded, as opposed to merely unselected. */
        excluded?: boolean;
        /** Shape outside a group; inside one the group decides. */
        variant?: ToggleVariant;
        /** For `variant="bare"` the owner provides the styles for this class. */
        class?: string;
        disabled?: boolean;
        title?: string;
        onclick?: (event: MouseEvent) => void;
        oncontextmenu?: (event: MouseEvent) => void;
        /** Called after group navigation, only if the group did not handle the key. */
        onkeydown?: (event: KeyboardEvent) => void;
        children: Snippet;
    }

    let {
        value,
        active,
        icon = false,
        excluded = false,
        variant = 'plain',
        class: extraClass = '',
        disabled = false,
        title,
        onclick,
        oncontextmenu,
        onkeydown,
        children
    }: Props = $props();

    const group = getContext<ToggleGroupContext<T> | undefined>(TOGGLE_GROUP);

    let el = $state<HTMLButtonElement>();

    let checked = $derived(group ? group.value === value : (active ?? false));
    let shape = $derived(group?.variant ?? variant);

    $effect(() => {
        if (!group || !el) return;
        return group.register({ el, value: value as T });
    });

    function handleClick(event: MouseEvent) {
        if (group) group.select(value as T);
        onclick?.(event);
    }

    function handleKeyDown(event: KeyboardEvent) {
        if (group && el) group.navigate(event, el);
        if (!event.defaultPrevented) onkeydown?.(event);
    }
</script>

<button
    bind:this={el}
    class="toggle-option toggle-option-{shape} {extraClass}"
    class:active={checked}
    class:icon
    class:excluded
    {disabled}
    {title}
    aria-label={icon ? title : undefined}
    role={group ? 'radio' : undefined}
    aria-checked={group ? checked : undefined}
    aria-pressed={!group && active !== undefined ? active : undefined}
    tabindex={group ? (group.isTabStop(value as T) ? 0 : -1) : undefined}
    onclick={handleClick}
    {oncontextmenu}
    onkeydown={group || onkeydown ? handleKeyDown : undefined}
>
    {@render children()}
</button>

<style>
    /* `bare` intentionally gets no properties, since the owner could not override a scoped rule
       from here. The surface owner sets --toggle-*. */
    .toggle-option-segmented,
    .toggle-option-plain {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: var(--space-2xs);
        min-width: var(--toggle-min-width, auto);
        border: none;
        background: transparent;
        color: var(--toggle-fg, var(--text-secondary));
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base),
            opacity var(--duration-base);
        white-space: nowrap;
    }

    .toggle-option-segmented:disabled,
    .toggle-option-plain:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .toggle-option-segmented:hover:not(:disabled),
    .toggle-option-plain:hover:not(:disabled) {
        background: var(--toggle-bg-hover, transparent);
        color: var(--toggle-fg-hover, var(--text-primary));
    }

    .toggle-option-segmented {
        padding: var(--space-2xs) var(--space-sm);
        border-radius: var(--radius-sm);
        font-size: var(--font-sm);
        font-weight: var(--weight-medium);
    }

    .toggle-option-segmented.active {
        background: var(--toggle-bg-active, var(--bg-tertiary));
        color: var(--toggle-fg-active, var(--accent));
    }

    .toggle-option-plain {
        padding: var(--space-xs) var(--space-md);
        border-radius: var(--radius-md);
        font-size: var(--font-md);
        text-align: center;
    }

    .toggle-option-plain.active {
        background: var(--toggle-bg-active, transparent);
        color: var(--toggle-fg-active, var(--accent));
        font-weight: var(--weight-semibold);
    }

    .toggle-option.icon {
        padding: var(--space-xs);
        min-width: unset;
    }

    .toggle-option.icon :global(svg) {
        display: block;
    }

    .toggle-option.excluded {
        color: var(--danger);
        text-decoration: line-through;
        opacity: 0.5;
    }

    .toggle-option.excluded:hover:not(:disabled) {
        color: var(--danger);
        opacity: 0.7;
    }
</style>
