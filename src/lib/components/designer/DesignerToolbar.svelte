<script lang="ts">
    import { Icon, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { formatShortcut } from '#lib/services/keyboard/index.js';
    import type { ToolType } from '#lib/types/designer.js';
    import { TOOL_GROUPS, TOOL_ICONS, TOOL_LABEL_KEYS, toolShortcut } from './toolDefs';
    import { buildColorMenu, buildToolGroupMenu } from './designerContextMenu';

    interface Props {
        /** The mode opens the colour picker; a `translate`d panel would contain it. */
        onPickColor: (target: 'foreground' | 'background', anchor: DOMRect) => void;
        onToggleQuickMask: () => void;
    }

    let { onPickColor, onToggleQuickMask }: Props = $props();

    const LONG_PRESS_MS = 400;

    let lastToolPerGroup = $state<Record<number, ToolType>>({});
    let swatches: HTMLDivElement | undefined = $state();
    let pressTimer: ReturnType<typeof setTimeout> | null = null;
    /** Set after a long press opened the menu so releasing the button does not select the tool. */
    let pressOpened = false;

    function shortcutOf(tool: ToolType): string | undefined {
        return toolShortcut(settingsStore.state.designer.shortcuts, tool);
    }

    function titled(label: string, shortcut: string | undefined): string {
        return shortcut ? `${label} (${formatShortcut(shortcut)})` : label;
    }

    function toolTitle(tool: ToolType): string {
        return titled($t(TOOL_LABEL_KEYS[tool]), shortcutOf(tool));
    }

    function designerShortcut(key: 'swapColors' | 'resetColors' | 'quickMask'): string {
        return settingsStore.state.designer.shortcuts[key];
    }

    function getActiveToolInGroup(group: ToolType[], groupIndex?: number): ToolType {
        const current = designerStore.state.currentTool;
        if (group.includes(current)) return current;

        if (groupIndex !== undefined) {
            const last = lastToolPerGroup[groupIndex];
            if (last && group.includes(last)) return last;
        }

        return group[0];
    }

    let activeGroupIndex = $derived(
        TOOL_GROUPS.findIndex(
            (item) => item !== 'separator' && item.includes(designerStore.state.currentTool)
        )
    );

    function selectTool(tool: ToolType, groupIndex?: number) {
        designerStore.setTool(tool);
        if (groupIndex !== undefined) {
            lastToolPerGroup = { ...lastToolPerGroup, [groupIndex]: tool };
        }
    }

    function handleGroupClick(groupIndex: number, group: ToolType[]) {
        if (pressOpened) {
            pressOpened = false;
            return;
        }
        selectTool(getActiveToolInGroup(group, groupIndex), groupIndex);
    }

    /** The menu opens to the right of the button so it does not cover the panel. */
    function groupMenu(groupIndex: number, group: ToolType[], anchor: HTMLElement) {
        const rect = anchor.getBoundingClientRect();
        contextMenuStore.open(
            rect.right + 6,
            rect.top,
            buildToolGroupMenu(
                group,
                designerStore.state.currentTool,
                (tool) => selectTool(tool, groupIndex),
                shortcutOf
            ),
            'designer-tools'
        );
    }

    function openGroupMenu(e: MouseEvent, groupIndex: number, group: ToolType[]) {
        if (group.length <= 1) return;
        e.preventDefault();
        e.stopPropagation();
        groupMenu(groupIndex, group, e.currentTarget as HTMLElement);
    }

    function startPress(e: PointerEvent, groupIndex: number, group: ToolType[]) {
        cancelPress();
        pressOpened = false;
        if (e.button !== 0 || group.length <= 1) return;
        const anchor = e.currentTarget as HTMLElement;
        pressTimer = setTimeout(() => {
            pressTimer = null;
            pressOpened = true;
            groupMenu(groupIndex, group, anchor);
        }, LONG_PRESS_MS);
    }

    function cancelPress() {
        if (pressTimer !== null) clearTimeout(pressTimer);
        pressTimer = null;
    }

    /** Arrow keys move between groups, so the menu opens with the Menu key or Shift+F10. */
    function handleGroupKeyDown(e: KeyboardEvent, groupIndex: number, group: ToolType[]) {
        if (group.length <= 1) return;
        const wanted = e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey);
        if (!wanted) return;
        e.preventDefault();
        groupMenu(groupIndex, group, e.currentTarget as HTMLElement);
    }

    function pickColor(target: 'foreground' | 'background') {
        const rect = swatches?.getBoundingClientRect();
        if (rect) onPickColor(target, rect);
    }

    function openColorMenu(e: MouseEvent) {
        e.preventDefault();
        contextMenuStore.open(
            e.clientX,
            e.clientY,
            buildColorMenu({
                onPick: pickColor,
                onSwap: () => designerStore.swapColors(),
                onReset: () => designerStore.resetColors()
            }),
            'designer-colors'
        );
    }

    $effect(() => cancelPress);
</script>

<div class="designer-toolbar">
    <ToggleGroup
        value={activeGroupIndex}
        onchange={(index) => handleGroupClick(index, TOOL_GROUPS[index] as ToolType[])}
        label={$t('designer.toolbarLabel')}
        variant="bare"
    >
        {#each TOOL_GROUPS as item, i (i)}
            {#if item === 'separator'}
                <div class="separator"></div>
            {:else}
                {@const group = item as ToolType[]}
                {@const activeTool = getActiveToolInGroup(group, i)}
                <!-- The wrapper catches the long press; ToggleOption has no pointer events. -->
                <div
                    class="tool-group-wrapper"
                    role="none"
                    data-designer-keys={group.length > 1 ? 'ContextMenu Shift+F10' : undefined}
                    onpointerdown={(e) => startPress(e, i, group)}
                    onpointerup={cancelPress}
                    onpointerleave={cancelPress}
                >
                    <ToggleOption
                        value={i}
                        class="tool-btn"
                        oncontextmenu={(e) => openGroupMenu(e, i, group)}
                        onkeydown={(e) => handleGroupKeyDown(e, i, group)}
                        title={toolTitle(activeTool)}
                    >
                        <Icon name={TOOL_ICONS[activeTool]} size={18} strokeWidth={1.5} />
                        {#if group.length > 1}
                            <span class="group-indicator"></span>
                        {/if}
                    </ToggleOption>
                </div>
            {/if}
        {/each}
    </ToggleGroup>

    <div class="separator"></div>

    <div
        bind:this={swatches}
        class="color-swatches"
        role="group"
        aria-label={$t('designer.tabs.color')}
        oncontextmenu={openColorMenu}
    >
        <button
            class="color-swatch background-swatch"
            style:background-color={designerStore.state.backgroundColor}
            onclick={() => pickColor('background')}
            title={$t('designer.colors.background')}
            aria-label={$t('designer.colors.background')}
        ></button>
        <button
            class="color-swatch foreground-swatch"
            style:background-color={designerStore.state.foregroundColor}
            onclick={() => pickColor('foreground')}
            title={$t('designer.colors.foreground')}
            aria-label={$t('designer.colors.foreground')}
        ></button>
        <button
            class="swatch-mini swap"
            onclick={() => designerStore.swapColors()}
            title={titled($t('designer.colors.swap'), designerShortcut('swapColors'))}
            aria-label={$t('designer.colors.swap')}
        >
            <Icon name="swapColors" size={9} strokeWidth={2.5} />
        </button>
        <button
            class="swatch-mini reset"
            onclick={() => designerStore.resetColors()}
            title={titled($t('designer.colors.reset'), designerShortcut('resetColors'))}
            aria-label={$t('designer.colors.reset')}
        >
            <Icon name="resetColors" size={9} strokeWidth={2} />
        </button>
    </div>

    <button
        class="quick-mask-btn"
        class:active={designerStore.state.quickMask}
        aria-pressed={designerStore.state.quickMask}
        onclick={onToggleQuickMask}
        title={titled($t('designer.selection.quickMask'), designerShortcut('quickMask'))}
        aria-label={$t('designer.selection.quickMask')}
    >
        <Icon name="quickMask" size={18} strokeWidth={1.5} />
    </button>
</div>

<style>
    .designer-toolbar {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-3xs);
        user-select: none;
        -webkit-user-select: none;
    }

    .separator {
        height: 1px;
        margin: var(--space-3xs) 0;
        width: 20px;
        background: var(--on-dark-border-soft);
    }

    .tool-group-wrapper {
        position: relative;
    }

    .designer-toolbar :global(.tool-btn) {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 30px;
        height: 30px;
        padding: 0;
        background: transparent;
        border: none;
        border-radius: var(--radius-lg);
        color: var(--on-dark-muted);
        cursor: pointer;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast);
        position: relative;
    }

    .designer-toolbar :global(.tool-btn:hover) {
        background: var(--on-dark-fill);
        color: var(--on-dark);
    }

    .designer-toolbar :global(.tool-btn.active) {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark-strong);
    }

    .group-indicator {
        position: absolute;
        bottom: 3px;
        right: 3px;
        width: 0;
        height: 0;
        border-left: 4px solid transparent;
        border-bottom: 4px solid var(--on-dark-border-bright);
    }

    .designer-toolbar :global(.tool-btn.active .group-indicator) {
        border-bottom-color: var(--on-dark-secondary);
    }

    .color-swatches {
        position: relative;
        width: 30px;
        height: 30px;
        margin-bottom: var(--space-3xs);
    }

    .color-swatch {
        position: absolute;
        width: 18px;
        height: 18px;
        padding: 0;
        border: 1.5px solid var(--on-dark-border-strong);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition: border-color var(--duration-fast);
    }

    .color-swatch:hover {
        border-color: var(--on-dark-border-bright);
        z-index: 3;
    }

    .foreground-swatch {
        top: 1px;
        left: 1px;
        z-index: 2;
    }

    .background-swatch {
        bottom: 1px;
        right: 1px;
        z-index: 1;
    }

    .swatch-mini {
        position: absolute;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 11px;
        height: 11px;
        padding: 0;
        background: none;
        border: none;
        color: var(--on-dark-idle);
        cursor: pointer;
    }

    .swatch-mini:hover {
        color: var(--on-dark-strong);
    }

    .swatch-mini.swap {
        top: 0;
        right: 0;
    }

    .swatch-mini.reset {
        bottom: 0;
        left: 0;
    }

    .quick-mask-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 30px;
        height: 30px;
        padding: 0;
        background: transparent;
        border: none;
        border-radius: var(--radius-lg);
        color: var(--on-dark-muted);
        cursor: pointer;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast);
    }

    .quick-mask-btn:hover {
        background: var(--on-dark-fill);
        color: var(--on-dark);
    }

    .quick-mask-btn.active {
        background: var(--on-dark-fill-hover);
        color: var(--danger);
    }

    .quick-mask-btn:focus-visible,
    .color-swatch:focus-visible,
    .swatch-mini:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
        z-index: 4;
    }
</style>
