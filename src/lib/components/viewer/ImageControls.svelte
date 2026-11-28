<script lang="ts">
    import { untrack } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { contextMenuStore, type ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
    import { Button, Icon, IconButton } from '#lib/components/ui/index.js';
    import { formatShortcut } from '#lib/services/keyboard/index.js';
    import {
        TOOLBAR_ZONES,
        getAction,
        isSeparator,
        priorityOf,
        actionLabelKey,
        zoneLabelKey,
        collapseToFit,
        pruneSeparators,
        layout,
        type ToolbarActionDef,
        type ZoneMap
    } from '#lib/toolbar/index.js';
    import type { ShortcutSettings, ToolbarItemConfig, ToolbarZone } from '#lib/types/index.js';

    interface Props {
        /** Action id to handler. Actions without a handler are not shown. */
        actions: Record<string, () => void>;
        /** Action id to highlight state, for kind: 'toggle'. */
        activeStates?: Record<string, boolean>;
        hasImage?: boolean;
        /** Reorder mode: buttons are dragged instead of activated. */
        customizing?: boolean;
        onCustomizeDone?: () => void;
    }

    let {
        actions,
        activeStates = {},
        hasImage = false,
        customizing = false,
        onCustomizeDone
    }: Props = $props();

    let toolbar = $derived(settingsStore.state.toolbar);

    interface RenderItem {
        key: string;
        def: ToolbarActionDef | null;
        enabled: boolean;
        /** Index in toolbar[zone]; the render is filtered but edits apply to the source array. */
        index: number;
        priority: number | null;
    }

    function isEnabled(def: ToolbarActionDef): boolean {
        return !def.requiresImage || hasImage;
    }

    function resolve(items: ToolbarItemConfig[]): RenderItem[] {
        const out: RenderItem[] = [];

        items.forEach((item, index) => {
            if (!item.visible) return;

            if (isSeparator(item.id)) {
                out.push({ key: item.id, def: null, enabled: true, index, priority: null });
                return;
            }

            const def = getAction(item.id);
            if (!def) return;
            if (def.kind !== 'widget' && !actions[def.id]) return;

            const enabled = customizing || isEnabled(def);
            if (!enabled && toolbar.hideDisabled) return;

            out.push({ key: item.id, def, enabled, index, priority: priorityOf(item) });
        });

        return pruneSeparators(out, (entry) => entry.def === null);
    }

    let zones = $derived(
        Object.fromEntries(TOOLBAR_ZONES.map((zone) => [zone, resolve(toolbar[zone])])) as Record<
            ToolbarZone,
            RenderItem[]
        >
    );

    function tooltip(id: string): string {
        const label = $t(actionLabelKey(id));
        const combo = settingsStore.state.shortcuts[id as keyof ShortcutSettings];
        return combo ? `${label} (${formatShortcut(combo)})` : label;
    }

    function formatZoom(zoom: number): string {
        return `${Math.round(zoom * 100)}%`;
    }

    let editingZoom = $state(false);
    let zoomDraft = $state('');
    let zoomInputEl = $state<HTMLInputElement | null>(null);

    function beginZoomEdit() {
        zoomDraft = String(Math.round(imageStore.state.zoom * 100));
        editingZoom = true;
    }

    $effect(() => {
        if (editingZoom && zoomInputEl) {
            zoomInputEl.focus();
            zoomInputEl.select();
        }
    });

    function commitZoom() {
        if (!editingZoom) return;
        editingZoom = false;
        const pct = parseFloat(zoomDraft.replace(',', '.').replace('%', '').trim());
        if (!Number.isFinite(pct)) return;
        const max = settingsStore.state.appearance.maxZoomPercent;
        imageStore.setZoom(Math.min(max, Math.max(10, pct)) / 100);
    }

    function handleZoomKey(e: KeyboardEvent) {
        e.stopPropagation();
        if (e.key === 'Enter') {
            e.preventDefault();
            commitZoom();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            editingZoom = false;
        }
    }

    let controlsEl = $state<HTMLElement | null>(null);
    let overflowEl = $state<HTMLElement | null>(null);
    let availableWidth = $state(0);
    let collapsed = $state<ReadonlySet<string>>(new Set());

    function isMenuEntry(entry: RenderItem): boolean {
        return entry.def !== null && entry.def.kind !== 'widget';
    }

    let showOverflow = $derived(
        TOOLBAR_ZONES.some((zone) =>
            zones[zone].some((entry) => isMenuEntry(entry) && collapsed.has(entry.key))
        )
    );

    $effect(() => {
        if (!controlsEl) return;
        const observer = new ResizeObserver(([entry]) => {
            availableWidth = entry.contentRect.width;
        });
        observer.observe(controlsEl);
        return () => observer.disconnect();
    });

    /**
     * A collapsed item stays in the markup, invisible, so its width is always measured. In reorder
     * mode nothing collapses and the panel scrolls.
     */
    $effect(() => {
        const current = zones;
        const available = availableWidth;
        void toolbar.iconSize;
        void toolbar.gap;
        if (customizing || !controlsEl || available === 0) {
            if (untrack(() => collapsed.size) > 0) collapsed = new Set();
            return;
        }

        const widths: Record<string, number> = {};
        for (const slot of controlsEl.querySelectorAll<HTMLElement>('[data-slot-key]')) {
            widths[slot.dataset.slotKey ?? ''] = slot.offsetWidth;
        }

        const next = collapseToFit({
            zones: TOOLBAR_ZONES.map((zone) =>
                current[zone].map((entry) => ({
                    key: entry.key,
                    width: widths[entry.key] ?? 0,
                    priority: entry.priority,
                    inMenu: isMenuEntry(entry)
                }))
            ),
            itemGap: toolbar.gap,
            zoneGap: parseFloat(getComputedStyle(controlsEl).columnGap) || 0,
            available,
            overflowWidth: overflowEl?.offsetWidth ?? 0
        });

        const previous = untrack(() => collapsed);
        const same = next.size === previous.size && [...next].every((key) => previous.has(key));
        if (!same) collapsed = next;
    });

    function openOverflowMenu(e: MouseEvent) {
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const entries: ContextMenuEntry[] = [];

        for (const zone of TOOLBAR_ZONES) {
            entries.push({ type: 'divider' });
            for (const entry of zones[zone]) {
                if (!collapsed.has(entry.key)) continue;
                const def = entry.def;
                if (!def) {
                    entries.push({ type: 'divider' });
                    continue;
                }
                if (def.kind === 'widget') continue;
                const hasShortcut = Boolean(
                    settingsStore.state.shortcuts[def.id as keyof ShortcutSettings]
                );
                entries.push({
                    id: def.id,
                    label: $t(actionLabelKey(def.id)),
                    icon: def.icon,
                    shortcut: hasShortcut ? def.id : undefined,
                    disabled: !entry.enabled,
                    checked: def.kind === 'toggle' ? Boolean(activeStates[def.id]) : undefined,
                    action: actions[def.id]
                });
            }
        }

        contextMenuStore.open(
            rect.left,
            rect.bottom,
            pruneSeparators(entries, (entry) => 'type' in entry),
            'toolbar-overflow',
            undefined,
            { top: rect.top, bottom: rect.bottom }
        );
    }

    // Roving tabindex: the panel is one Tab stop and arrows move between buttons.
    let rovingIndex = $state(0);

    function toolbarButtons(): HTMLButtonElement[] {
        return controlsEl
            ? Array.from(
                  controlsEl.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
              ).filter((button) => !button.closest('[inert]'))
            : [];
    }

    $effect(() => {
        void zones;
        void collapsed;
        void editingZoom;
        const buttons = toolbarButtons();
        if (buttons.length === 0) return;
        const active = Math.min(rovingIndex, buttons.length - 1);
        buttons.forEach((btn, i) => (btn.tabIndex = i === active ? 0 : -1));
    });

    function handleToolbarKey(e: KeyboardEvent) {
        // Sliders and inputs keep their own arrow handling; only buttons are intercepted.
        if (!(e.target instanceof HTMLButtonElement)) return;

        const buttons = toolbarButtons();
        const current = buttons.indexOf(e.target);
        if (current === -1) return;

        let next: number;
        if (e.key === 'ArrowRight') next = (current + 1) % buttons.length;
        else if (e.key === 'ArrowLeft') next = (current - 1 + buttons.length) % buttons.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = buttons.length - 1;
        else return;

        e.preventDefault();
        e.stopPropagation();
        rovingIndex = next;
        buttons[next].focus();
    }

    function handleToolbarFocusIn(e: FocusEvent) {
        if (!(e.target instanceof HTMLButtonElement)) return;
        const index = toolbarButtons().indexOf(e.target);
        if (index !== -1) rovingIndex = index;
    }

    let zoneMap = $derived<ZoneMap>({
        left: toolbar.left,
        center: toolbar.center,
        right: toolbar.right
    });

    let dragFrom = $state<{ zone: ToolbarZone; index: number } | null>(null);
    let dropTo = $state<{ zone: ToolbarZone; index: number } | null>(null);

    function handleItemDragStart(zone: ToolbarZone, index: number) {
        dragFrom = { zone, index };
    }

    function handleItemDragOver(e: DragEvent, zone: ToolbarZone, index: number) {
        if (!dragFrom) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const after = e.clientX - rect.left > rect.width / 2;
        dropTo = { zone, index: after ? index + 1 : index };
    }

    function handleZoneDragOver(e: DragEvent, zone: ToolbarZone) {
        if (!dragFrom) return;
        e.preventDefault();
        if (dropTo?.zone !== zone) dropTo = { zone, index: toolbar[zone].length };
    }

    function handleDrop(e: DragEvent) {
        e.preventDefault();
        if (dragFrom && dropTo) {
            settingsStore.setToolbarLayout(
                layout.moveItem(zoneMap, dragFrom.zone, dragFrom.index, dropTo.zone, dropTo.index)
            );
        }
        dragFrom = null;
        dropTo = null;
    }

    function handleDragEnd() {
        dragFrom = null;
        dropTo = null;
    }

    $effect(() => {
        if (!customizing) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onCustomizeDone?.();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    });
</script>

<div
    bind:this={controlsEl}
    class="controls"
    class:customizing
    style:--toolbar-gap="{toolbar.gap}px"
    onkeydown={handleToolbarKey}
    onfocusin={handleToolbarFocusIn}
    role="toolbar"
    tabindex="-1"
    aria-label={$t('toolbar.layout')}
>
    {#each TOOLBAR_ZONES as zone (zone)}
        <div
            class="controls-{zone}"
            role="group"
            aria-label={$t(zoneLabelKey(zone))}
            class:zone-drop={customizing && dropTo?.zone === zone}
            ondragover={(e) => handleZoneDragOver(e, zone)}
            ondrop={handleDrop}
        >
            {#each zones[zone] as entry (entry.key)}
                <!-- The slot is a layout wrapper with no semantics; dragging is mouse-only. -->
                <div
                    class="slot"
                    role="none"
                    data-slot-key={entry.key}
                    class:collapsed={collapsed.has(entry.key)}
                    inert={collapsed.has(entry.key)}
                    class:draggable={customizing}
                    class:dragging={dragFrom?.zone === zone && dragFrom?.index === entry.index}
                    class:drop-before={customizing &&
                        dropTo?.zone === zone &&
                        dropTo?.index === entry.index}
                    class:drop-after={customizing &&
                        dropTo?.zone === zone &&
                        dropTo?.index === entry.index + 1}
                    draggable={customizing}
                    ondragstart={() => handleItemDragStart(zone, entry.index)}
                    ondragover={(e) => handleItemDragOver(e, zone, entry.index)}
                    ondrop={handleDrop}
                    ondragend={handleDragEnd}
                >
                    {#if !entry.def}
                        <div class="separator"></div>
                    {:else if entry.def.id === 'zoomValue'}
                        {#if editingZoom}
                            <input
                                bind:this={zoomInputEl}
                                bind:value={zoomDraft}
                                class="zoom-input underline-field"
                                type="text"
                                inputmode="numeric"
                                aria-label={tooltip('zoomValue')}
                                onblur={commitZoom}
                                onkeydown={handleZoomKey}
                            />
                        {:else}
                            <button
                                class="zoom-value"
                                disabled={!entry.enabled}
                                title={$t('toolbar.zoomValueHint')}
                                onclick={beginZoomEdit}
                            >
                                {formatZoom(imageStore.state.zoom)}
                            </button>
                        {/if}
                    {:else if entry.def.id === 'zoomSlider'}
                        <input
                            type="range"
                            class="zoom-slider"
                            min="10"
                            max={settingsStore.state.appearance.maxZoomPercent}
                            value={Math.round(imageStore.state.zoom * 100)}
                            disabled={!entry.enabled}
                            aria-label={tooltip('zoomSlider')}
                            title={tooltip('zoomSlider')}
                            oninput={(e) =>
                                imageStore.setZoom(
                                    parseInt((e.target as HTMLInputElement).value) / 100
                                )}
                        />
                    {:else}
                        <IconButton
                            title={customizing ? $t('toolbar.dragHint') : tooltip(entry.def.id)}
                            active={!customizing &&
                                entry.def.kind === 'toggle' &&
                                Boolean(activeStates[entry.def.id])}
                            disabled={!entry.enabled}
                            onclick={customizing ? undefined : actions[entry.def.id]}
                        >
                            <Icon name={entry.def.icon} size={toolbar.iconSize} />
                        </IconButton>
                    {/if}
                </div>
            {/each}
            {#if zone === 'right' && !customizing}
                <div
                    bind:this={overflowEl}
                    class="slot"
                    class:collapsed={!showOverflow}
                    inert={!showOverflow}
                >
                    <IconButton title={$t('toolbar.more')} onclick={openOverflowMenu}>
                        <Icon name="more" size={toolbar.iconSize} />
                    </IconButton>
                </div>
            {/if}
        </div>
    {/each}
</div>

{#if customizing}
    <div class="customize-bar">
        <span>{$t('toolbar.customizeHint')}</span>
        <Button size="sm" class="customize-done" onclick={() => onCustomizeDone?.()}>
            <Icon name="check" size={14} />
            {$t('toolbar.customizeDone')}
        </Button>
    </div>
{/if}

<style>
    /* Side columns share free space equally, keeping the center zone in the window middle. */
    .controls {
        display: grid;
        grid-template-columns: minmax(max-content, 1fr) auto minmax(max-content, 1fr);
        align-items: center;
        padding: var(--space-sm) var(--space-lg);
        background: var(--bg-secondary);
        border-bottom: 1px solid var(--border);
        gap: var(--space-lg);
        user-select: none;
        -webkit-user-select: none;
    }

    .controls.customizing {
        height: 100%;
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: thin;
    }

    .controls-left,
    .controls-center,
    .controls-right {
        position: relative;
        display: flex;
        align-items: center;
        gap: var(--toolbar-gap, 4px);
    }

    /* Outer slot borders would push the edge buttons 2px off the gallery bar's. */
    .controls-left {
        justify-self: start;
        margin-left: -2px;
    }

    .controls-right {
        justify-self: end;
        margin-right: -2px;
    }

    .controls:focus {
        outline: none;
    }

    .slot {
        display: flex;
        align-items: center;
        border-left: 2px solid transparent;
        border-right: 2px solid transparent;
    }

    .slot.collapsed {
        position: absolute;
        top: 0;
        left: 0;
        visibility: hidden;
        pointer-events: none;
    }

    .slot.draggable {
        cursor: grab;
    }

    .slot.draggable :global(.icon-btn) {
        pointer-events: none;
    }

    .slot.dragging {
        opacity: 0.4;
    }

    .slot.drop-before {
        border-left-color: var(--accent);
    }

    .slot.drop-after {
        border-right-color: var(--accent);
    }

    .controls-left.zone-drop,
    .controls-center.zone-drop,
    .controls-right.zone-drop {
        outline: 1px dashed var(--fullscreen-panel-border);
        outline-offset: 3px;
        border-radius: var(--radius-sm);
    }

    .customize-bar {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--space-sm);
        padding: 0 var(--space-lg);
        font-size: var(--font-sm);
        color: var(--fullscreen-text-muted);
        pointer-events: none;
    }

    .customize-bar span {
        background: var(--fullscreen-panel-bg);
        padding: var(--space-3xs) var(--space-xs);
        border-radius: var(--radius-sm);
    }

    .customize-bar :global(.customize-done) {
        --btn-border: 1px solid var(--fullscreen-panel-border);
        --btn-secondary-bg: var(--fullscreen-panel-bg);
        --btn-secondary-fg: var(--fullscreen-text);

        pointer-events: auto;
    }

    .customize-done:hover {
        border-color: var(--fullscreen-text-muted);
    }

    .zoom-value {
        min-width: 50px;
        padding: var(--space-3xs) var(--space-2xs);
        text-align: center;
        font-size: var(--font-lg);
        font-family: inherit;
        color: var(--text-secondary);
        font-variant-numeric: tabular-nums;
        background: transparent;
        border: none;
        border-radius: var(--radius-sm);
        cursor: text;
        transition: color var(--duration-base);
    }

    .zoom-value:hover:not(:disabled) {
        color: var(--text-primary);
    }

    .zoom-value:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    .zoom-input {
        width: 50px;
        padding: var(--space-3xs) var(--space-2xs);
        text-align: center;
        font-size: var(--font-lg);
        font-family: inherit;
        font-variant-numeric: tabular-nums;
        color: var(--text-primary);
    }

    .separator {
        width: 1px;
        height: 24px;
        background: var(--border);
        margin: 0 var(--space-sm);
        flex-shrink: 0;
    }

    .zoom-slider {
        width: 80px;
        height: 4px;
        cursor: pointer;
        accent-color: var(--accent);
        flex-shrink: 0;
    }

    .zoom-slider:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
</style>
