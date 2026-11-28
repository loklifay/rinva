<script lang="ts">
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { formatShortcut } from '#lib/services/keyboard/index.js';
    import type { DesignerShortcutSettings } from '#lib/types/settings.js';
    import { buildDesignerMainMenu, type DesignerMenuActions } from './designerMenus';

    interface Props {
        actions: DesignerMenuActions;
        /** False for a fullscreen window, which must not be dragged off the monitor. */
        draggable: boolean;
    }

    let { actions, draggable }: Props = $props();

    const MENU_SOURCE = 'designer-main-menu';

    let menuButton: HTMLButtonElement | undefined = $state();
    const menuOpen = $derived(contextMenuStore.isOpen(MENU_SOURCE));

    const documentName = $derived.by(() => {
        const path = designerStore.state.imagePath ?? designerStore.state.projectPath;
        return path?.split(/[\\/]/).pop() ?? $t('designer.untitled');
    });

    function titled(label: string, key: keyof DesignerShortcutSettings): string {
        const shortcut = settingsStore.state.designer.shortcuts[key];
        return shortcut ? `${label} (${formatShortcut(shortcut)})` : label;
    }

    export function openMenu(): void {
        const rect = menuButton?.getBoundingClientRect();
        if (!rect) return;
        contextMenuStore.open(
            rect.left,
            rect.bottom + 6,
            buildDesignerMainMenu(actions),
            MENU_SOURCE,
            $t('designer.menu.bar')
        );
    }

    function toggleMenu(): void {
        if (contextMenuStore.isOpen(MENU_SOURCE)) contextMenuStore.close();
        else openMenu();
    }
</script>

<div class="designer-header" data-tauri-drag-region={draggable ? true : undefined}>
    <IconButton size={28} onclick={actions.onExit} title={$t('designer.exitTooltip')}>
        <Icon name="arrowLeft" size={16} />
    </IconButton>

    <button
        bind:this={menuButton}
        class="menu-button"
        class:open={menuOpen}
        data-menu-toggle
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={$t('designer.menu.bar')}
        onclick={toggleMenu}
        onkeydown={(event) => {
            if (event.key !== 'ArrowDown') return;
            event.preventDefault();
            openMenu();
        }}
    >
        <Icon name="menu" size={16} />
        <Icon name="chevronDown" size={12} />
    </button>

    <div class="divider"></div>

    <IconButton
        size={28}
        disabled={!designerStore.canUndo}
        onclick={actions.onUndo}
        title={titled($t('actions.undo'), 'undo')}
    >
        <Icon name="undo" size={16} />
    </IconButton>
    <IconButton
        size={28}
        disabled={!designerStore.canRedo}
        onclick={actions.onRedo}
        title={titled($t('actions.redo'), 'redo')}
    >
        <Icon name="redo" size={16} />
    </IconButton>

    <div class="divider"></div>

    <IconButton
        size={28}
        disabled={!designerStore.state.hasUnsavedChanges}
        onclick={actions.onSave}
        title={titled($t('designer.save'), 'save')}
    >
        <Icon name="save" size={16} />
    </IconButton>
    <IconButton
        size={28}
        onclick={actions.onSaveAs}
        title={titled($t('designer.saveAs'), 'saveAs')}
    >
        <Icon name="saveAs" size={16} />
    </IconButton>
    <IconButton size={28} onclick={actions.onCompare} title={$t('designer.compare')}>
        <Icon name="compare" size={16} />
    </IconButton>

    <span
        class="document-name"
        data-tauri-drag-region={draggable ? true : undefined}
        title={designerStore.state.imagePath ?? designerStore.state.projectPath ?? ''}
    >
        {documentName}
        {#if designerStore.state.hasUnsavedChanges}
            <span class="unsaved" aria-label={$t('designer.unsavedMark')}>•</span>
        {/if}
    </span>
</div>

<style>
    .designer-header {
        /* The header is dark in both themes; button colours are set here. */
        --icon-btn-fg: var(--on-dark-secondary);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg-hover: var(--on-dark-fill);
        --icon-btn-radius: var(--radius-lg);

        position: relative;
        z-index: 23;
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
        min-width: 0;
        max-width: 45%;
        height: var(--designer-bar-height);
        pointer-events: auto;
        padding: var(--space-3xs);
        background: var(--designer-panel-bg);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow-lg), var(--shadow-hairline);
        -webkit-app-region: drag;
        user-select: none;
        -webkit-user-select: none;
    }

    .designer-header :global(.icon-btn),
    .menu-button {
        -webkit-app-region: no-drag;
    }

    .menu-button {
        display: flex;
        align-items: center;
        gap: 2px;
        height: 28px;
        padding: 0 var(--space-2xs) 0 var(--space-xs);
        background: none;
        border: none;
        border-radius: var(--radius-lg);
        color: var(--on-dark-secondary);
        cursor: pointer;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast);
    }

    .menu-button:hover,
    .menu-button.open {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark-strong);
    }

    .menu-button:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .divider {
        width: 1px;
        height: 16px;
        margin: 0 var(--space-3xs);
        background: var(--on-dark-border);
    }

    .document-name {
        min-width: 0;
        padding: 0 var(--space-sm) 0 var(--space-xs);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--on-dark-muted);
        font-size: var(--font-sm);
    }

    .unsaved {
        color: var(--on-dark-strong);
    }
</style>
