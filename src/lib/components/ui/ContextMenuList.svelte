<script lang="ts">
    import Icon from './Icon.svelte';
    import ContextMenuList from './ContextMenuList.svelte';
    import type {
        ContextMenuEntry,
        ContextMenuItem,
        MenuAnchor,
        MenuOpener
    } from '#lib/stores/contextMenu.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { formatShortcut as formatCombo } from '#lib/services/keyboard/index.js';

    interface Props {
        entries: ContextMenuEntry[];
        /** Top-left corner of the list; `anchor` overrides it for submenus. */
        x?: number;
        y?: number;
        /** Set for submenus: the list opens beside the item rather than at a point. */
        anchor?: MenuAnchor | null;
        /** Button strip the list must not cover. */
        opener?: MenuOpener;
        autofocus?: boolean;
        /** For submenus, the opening item's label, so screen readers can tell levels apart. */
        label?: string;
        /** Closes the whole menu from any nesting level. */
        onclose: () => void;
        /** Returns control to the parent list on ArrowLeft and Escape. */
        onback?: () => void;
        /** The pointer entered the list; the parent cancels its delayed close. */
        onhover?: () => void;
    }

    let {
        entries,
        x = 0,
        y = 0,
        anchor = null,
        opener,
        autofocus = true,
        label,
        onclose,
        onback,
        onhover
    }: Props = $props();

    let menuRef: HTMLDivElement | undefined = $state();
    let placedX = $state(0);
    let placedY = $state(0);
    let positioned = $state(false);

    let openIndex = $state<number | null>(null);
    let openAnchor = $state<MenuAnchor | null>(null);
    let openFocused = $state(false);

    /** The pointer path to a submenu crosses neighbouring items diagonally; closing is delayed. */
    const SUBMENU_CLOSE_DELAY = 250;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;

    function cancelClose(): void {
        if (closeTimer === null) return;
        clearTimeout(closeTimer);
        closeTimer = null;
    }

    function scheduleClose(): void {
        if (openIndex === null || closeTimer !== null) return;
        closeTimer = setTimeout(() => {
            closeTimer = null;
            closeSubmenu();
        }, SUBMENU_CLOSE_DELAY);
    }

    function openSubmenu(index: number, element: HTMLElement, focused: boolean): void {
        cancelClose();
        const rect = element.getBoundingClientRect();
        openIndex = index;
        openAnchor = { left: rect.left, right: rect.right, top: rect.top };
        openFocused = focused;
    }

    function closeSubmenu(): void {
        openIndex = null;
        openAnchor = null;
        openFocused = false;
    }

    function isMenuItem(entry: ContextMenuEntry): entry is ContextMenuItem {
        return !('type' in entry);
    }

    function formatShortcut(entry: ContextMenuItem): string {
        const { shortcut, shortcutScope } = entry;
        if (!shortcut) return '';
        const source = (shortcutScope === 'designer'
            ? settingsStore.state.designer.shortcuts
            : settingsStore.state.shortcuts) as unknown as Record<string, string | undefined>;
        const configured = source[shortcut];
        return formatCombo(configured || shortcut);
    }

    /** A click only opens the submenu; hover may already have opened it. */
    function handleItemClick(entry: ContextMenuItem, index: number, element: HTMLElement): void {
        if (entry.disabled) return;
        if (entry.submenu) {
            openSubmenu(index, element, true);
            return;
        }
        entry.action?.();
        onclose();
    }

    function handleItemEnter(entry: ContextMenuItem, index: number, element: HTMLElement): void {
        onhover?.();
        cancelClose();
        if (entry.submenu && !entry.disabled) {
            if (openIndex !== index) openSubmenu(index, element, false);
            return;
        }
        scheduleClose();
    }

    function buttons(): HTMLButtonElement[] {
        if (!menuRef) return [];
        return Array.from(menuRef.querySelectorAll(':scope > button.menu-item:not(.disabled)'));
    }

    function focusAt(position: number): void {
        const items = buttons();
        if (items.length === 0) return;
        items[Math.max(0, Math.min(position, items.length - 1))]?.focus();
    }

    /** Refocuses an item by its position in `entries`, not among the buttons. */
    function focusEntry(index: number): void {
        menuRef
            ?.querySelector<HTMLButtonElement>(`:scope > button[data-index="${index}"]`)
            ?.focus();
    }

    function focusedPosition(): number {
        const items = buttons();
        const active = document.activeElement;
        return items.findIndex((button) => button === active);
    }

    /**
     * An open submenu gets the key first and consumes it, so an arrow does not move focus in both
     * lists. Tab closes the menu because the list sits at the end of the page and focus would
     * land under the modal.
     */
    function handleKeyDown(event: KeyboardEvent): void {
        const items = buttons();
        const current = focusedPosition();

        switch (event.key) {
            case 'Tab':
                event.preventDefault();
                event.stopPropagation();
                onclose();
                return;
            case 'Escape':
                event.preventDefault();
                event.stopPropagation();
                if (onback) onback();
                else onclose();
                return;
            case 'ArrowDown':
                event.preventDefault();
                event.stopPropagation();
                focusAt(current < items.length - 1 ? current + 1 : 0);
                return;
            case 'ArrowUp':
                event.preventDefault();
                event.stopPropagation();
                focusAt(current > 0 ? current - 1 : items.length - 1);
                return;
            case 'Home':
                event.preventDefault();
                event.stopPropagation();
                focusAt(0);
                return;
            case 'End':
                event.preventDefault();
                event.stopPropagation();
                focusAt(items.length - 1);
                return;
            case 'ArrowRight': {
                const button = items[current];
                const index = button ? Number(button.dataset.index) : -1;
                const entry = index >= 0 ? entries[index] : undefined;
                event.preventDefault();
                event.stopPropagation();
                if (button && entry && isMenuItem(entry) && entry.submenu) {
                    openSubmenu(index, button, true);
                }
                return;
            }
            case 'ArrowLeft':
                event.preventDefault();
                event.stopPropagation();
                onback?.();
                return;
        }
    }

    $effect(() => {
        // Dependencies are read before the frame callback, where reads are not tracked. Size comes
        // from layout, not `getBoundingClientRect`, which includes the appear animation scale.
        const target = { x, y, anchor, opener, entries };
        positioned = false;

        const frame = requestAnimationFrame(() => {
            if (!menuRef) return;
            const rect = { width: menuRef.offsetWidth, height: menuRef.offsetHeight };
            const viewportWidth = window.innerWidth;
            const viewportHeight = window.innerHeight;

            if (target.anchor) {
                // By overlap, the pointer passes from one list to another.
                const overlap = 4;
                placedX = target.anchor.right - overlap;
                if (placedX + rect.width > viewportWidth - 8) {
                    placedX = target.anchor.left - rect.width + overlap;
                }
                placedY = target.anchor.top - 4;
            } else {
                placedX = target.x;
                placedY = target.y;
                if (placedX + rect.width > viewportWidth) {
                    placedX = Math.max(8, viewportWidth - rect.width - 8);
                }
                if (target.opener) {
                    placedY = target.opener.bottom;
                    if (placedY + rect.height > viewportHeight - 8) {
                        placedY = target.opener.top - rect.height;
                    }
                } else if (placedY + rect.height > viewportHeight) {
                    placedY = Math.max(8, viewportHeight - rect.height - 8);
                }
            }

            placedX = Math.max(8, placedX);
            placedY = Math.max(8, Math.min(placedY, viewportHeight - rect.height - 8));
            positioned = true;
        });

        return () => cancelAnimationFrame(frame);
    });

    const openSubmenuEntries = $derived.by(() => {
        if (openIndex === null) return null;
        const parent = entries[openIndex];
        return parent && isMenuItem(parent) ? (parent.submenu ?? null) : null;
    });

    const openSubmenuLabel = $derived.by(() => {
        if (openIndex === null) return undefined;
        const parent = entries[openIndex];
        return parent && isMenuItem(parent) ? parent.label : undefined;
    });

    function returnFromSubmenu(): void {
        const index = openIndex;
        closeSubmenu();
        if (index !== null) focusEntry(index);
    }

    /** A choice list opens on the checked item; a checked checkbox item does not. */
    $effect(() => {
        if (!autofocus) return;
        const frame = requestAnimationFrame(() => {
            const checked = buttons().findIndex(
                (button) =>
                    button.getAttribute('role') === 'menuitemradio' &&
                    button.getAttribute('aria-checked') === 'true'
            );
            focusAt(Math.max(0, checked));
        });
        return () => cancelAnimationFrame(frame);
    });

    $effect(() => {
        return cancelClose;
    });
</script>

<div
    bind:this={menuRef}
    class="context-menu"
    class:submenu={anchor !== null}
    style:left="{placedX}px"
    style:top="{placedY}px"
    style:visibility={positioned ? 'visible' : 'hidden'}
    role="menu"
    aria-label={label}
    tabindex="-1"
    onkeydown={handleKeyDown}
    onmouseenter={() => onhover?.()}
    oncontextmenu={(event) => event.preventDefault()}
>
    {#each entries as entry, index (index)}
        {#if isMenuItem(entry)}
            <button
                class="menu-item"
                class:danger={entry.danger}
                class:disabled={entry.disabled}
                class:expanded={openIndex === index}
                data-index={index}
                tabindex="-1"
                onclick={(event) => handleItemClick(entry, index, event.currentTarget)}
                onmouseenter={(event) => handleItemEnter(entry, index, event.currentTarget)}
                role={entry.checked === undefined
                    ? 'menuitem'
                    : entry.radio
                      ? 'menuitemradio'
                      : 'menuitemcheckbox'}
                aria-checked={entry.checked}
                aria-haspopup={entry.submenu ? 'menu' : undefined}
                aria-expanded={entry.submenu ? openIndex === index : undefined}
                disabled={entry.disabled}
            >
                {#if entry.icon}
                    <Icon name={entry.icon} size={16} strokeWidth={1.5} class="menu-icon" />
                {:else}
                    <span class="menu-icon-placeholder"></span>
                {/if}
                <span class="menu-label">
                    <span class="menu-text">{entry.label}</span>
                    {#if entry.hint}
                        <span class="menu-hint">{entry.hint}</span>
                    {/if}
                </span>
                {#if entry.checked}
                    <Icon name="check" size={14} strokeWidth={2} class="menu-check" />
                {/if}
                {#if entry.submenu}
                    <Icon name="chevronRight" size={14} strokeWidth={2} class="menu-arrow" />
                {:else if entry.shortcut}
                    <span class="menu-shortcut">{formatShortcut(entry)}</span>
                {/if}
            </button>
        {:else}
            <div class="menu-divider" role="separator"></div>
        {/if}
    {/each}
</div>

{#if openSubmenuEntries && openAnchor}
    <ContextMenuList
        entries={openSubmenuEntries}
        anchor={openAnchor}
        autofocus={openFocused}
        label={openSubmenuLabel}
        {onclose}
        onback={returnFromSubmenu}
        onhover={() => {
            onhover?.();
            cancelClose();
        }}
    />
{/if}

<style>
    .context-menu {
        position: fixed;
        z-index: var(--z-unified-context-menu);
        min-width: 220px;
        max-height: calc(100vh - 16px);
        overflow-y: auto;
        background: var(--on-dark-panel);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-lg);
        padding: var(--space-xs);
        box-shadow: var(--shadow-lg), var(--shadow-sm);
        backdrop-filter: blur(20px);
        animation: menuFadeIn 0.1s ease;
    }

    @keyframes menuFadeIn {
        from {
            opacity: 0;
            transform: scale(0.98);
        }
        to {
            opacity: 1;
            transform: scale(1);
        }
    }

    .menu-item {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        width: 100%;
        padding: var(--space-sm) var(--space-sm);
        background: none;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark-body);
        font-size: var(--font-md);
        cursor: pointer;
        transition: background var(--duration-fast);
        text-align: left;
    }

    .menu-item:hover:not(.disabled),
    .menu-item:focus-visible:not(.disabled),
    .menu-item.expanded:not(.disabled) {
        background: var(--on-dark-fill-hover);
        outline: none;
    }

    .menu-item.disabled {
        cursor: not-allowed;
    }

    /* The hint of a disabled item must stay readable, so everything else dims. */
    .menu-item.disabled > :global(:not(.menu-label)),
    .menu-item.disabled .menu-text {
        opacity: 0.4;
    }

    .menu-hint {
        display: block;
        width: 0;
        min-width: 100%;
        margin-top: var(--space-3xs);
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .menu-item.danger {
        color: var(--on-dark-danger);
    }

    .menu-item.danger:hover:not(.disabled) {
        background: var(--on-dark-danger-fill);
    }

    .context-menu :global(.menu-icon) {
        flex-shrink: 0;
        opacity: 0.7;
    }

    /* Not var(--accent): the menu is dark in both themes, and the light accent is near black. */
    .context-menu :global(.menu-check) {
        flex-shrink: 0;
        color: var(--on-dark-strong);
    }

    .context-menu :global(.menu-arrow) {
        flex-shrink: 0;
        opacity: 0.5;
    }

    .menu-icon-placeholder {
        width: 16px;
        height: 16px;
        flex-shrink: 0;
    }

    .menu-label {
        flex: 1;
    }

    /* A hotkey label is text, so contrast stays at or above --on-dark-muted. */
    .menu-shortcut {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
        font-family: system-ui;
    }

    .menu-divider {
        height: 1px;
        background: var(--on-dark-border-soft);
        margin: var(--space-xs) var(--space-sm);
    }
</style>
