<script lang="ts">
    import { Icon } from '#lib/components/ui/index.js';
    import type { IconName } from '#lib/icons.js';
    import { flushSync } from 'svelte';
    import { slide } from 'svelte/transition';
    import { motionDuration } from '#lib/motion.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import {
        MIN_GROUP_FLEX,
        MIN_GROUP_HEIGHT,
        applyTabDrop,
        defaultLayout,
        headerDropTarget,
        mergeAll,
        moveTab,
        railDropTarget,
        resizeBoundary,
        restoreLayout,
        shiftTab,
        splitTab,
        tabDropTarget,
        type PanelGroup,
        type TabDropTarget
    } from './panelLayout';
    import AdjustmentsPanel from './AdjustmentsPanel.svelte';
    import NavigatorPanel from './NavigatorPanel.svelte';
    import { actualPercent } from '#lib/stores/uiScale.svelte.js';
    import { HistogramChart } from '#lib/components/ui/index.js';
    import { histogramOfImage, type Histogram } from '#lib/services/histogram.js';
    import PathsPanel from './PathsPanel.svelte';
    import type { DesignerMenuActions, SmartObjectCommands } from './designerMenus';
    import type {
        ColorizeMask,
        HistorySnapshot,
        Layer,
        PixelRect,
        Point
    } from '#lib/types/designer.js';
    import InfoPanel from './InfoPanel.svelte';
    import LayersPanel from './LayersPanel.svelte';
    import HistoryPanel from './HistoryPanel.svelte';
    import ColorPanel from './ColorPanel.svelte';
    import ChannelsPanel from './ChannelsPanel.svelte';
    import LibraryPanel from './LibraryPanel.svelte';
    import MaskPropertiesPanel from './MaskPropertiesPanel.svelte';
    import ColorizePropertiesPanel from './ColorizePropertiesPanel.svelte';
    import type { ColorizeOp } from './colorizeOps';
    import CorrectionProperties from './CorrectionProperties.svelte';
    import type { ChannelHistograms } from './adjustments/auto';
    import type { Correction } from './corrections';
    import type { MaskOp } from './maskProperties';
    import ActionsPanel from './ActionsPanel.svelte';
    import type { ActionStep } from './actions/steps';
    import type { HistoryActionOptions, SelectionMode } from '#lib/types/designer.js';

    type TabId =
        | 'layers'
        | 'correction'
        | 'color'
        | 'history'
        | 'properties'
        | 'navigator'
        | 'histogram'
        | 'paths'
        | 'channels'
        | 'libraries'
        | 'info'
        | 'actions';

    interface Props {
        onEffects?: () => void;
        /** Mask commands go through the canvas because they read or change pixels. */
        onMaskOp?: (op: MaskOp) => void;
        /** Refresh and Apply for the active layer's colorize mask. */
        onColorizeOp?: (op: ColorizeOp) => void;
        /** Layer style is edited in a dialog; layer adjustments in the Properties tab. */
        onEditStyle?: (layer: Layer) => void;
        onEditAdjustment?: (layer: Layer) => void;
        /** Live adjustment edits from the Properties tab. */
        onEditCorrection?: (layerId: string, correction: Correction) => void;
        onResetCorrection?: (layerId: string) => void;
        /** Histograms of what lies under the adjustment layer, used by Auto. */
        correctionHistograms?: (layerId: string) => ChannelHistograms | null;
        onEditSmartFilter?: (layer: Layer, filterId: string, part: 'params' | 'blend') => void;
        onNewLayerContent?: Pick<
            DesignerMenuActions,
            'onNewFillLayer' | 'onNewAdjustmentLayer' | 'onDefinePattern'
        >;
        smartActions?: SmartObjectCommands;
        onHistoryJump?: (index: number) => void;
        onNewSnapshot?: () => void;
        onRestoreSnapshot?: (snapshot: HistorySnapshot) => void;
        /** Downscaled document copy and its visible part, for the navigator. */
        preview?: OffscreenCanvas | null;
        viewport?: PixelRect | null;
        onCenter?: (x: number, y: number) => void;
        onPathOp?: (op: 'selection' | 'stroke' | 'fill' | 'remove', pathId: string) => void;
        /** Records a history step for layers panel operations. */
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
        /** An alpha channel is a saved selection; loading and saving go through the canvas. */
        onLoadChannel?: (id: string, mode: SelectionMode) => void;
        onSaveChannel?: () => void;
        /** Document pixel under a point, for the Info panel. */
        onSample?: (point: Point) => Uint8ClampedArray | null;
        /** Plays a recorded action in the open document. */
        onPlayAction?: (steps: ActionStep[]) => void;
        activateTab?: TabId;
    }

    let {
        onEffects,
        onMaskOp,
        onColorizeOp,
        onEditStyle,
        onEditAdjustment,
        onEditCorrection,
        onResetCorrection,
        correctionHistograms,
        onEditSmartFilter,
        onNewLayerContent,
        smartActions,
        onHistoryJump,
        onNewSnapshot,
        onRestoreSnapshot,
        preview = null,
        viewport = null,
        onCenter,
        onPathOp,
        onHistory,
        onLoadChannel,
        onSaveChannel,
        onSample,
        onPlayAction,
        activateTab = $bindable()
    }: Props = $props();

    const uid = $props.id();

    interface TabDef {
        id: TabId;
        icon: IconName;
        labelKey: string;
    }

    const ALL_TABS: TabDef[] = [
        { id: 'layers', icon: 'layers', labelKey: 'designer.tabs.layers' },
        { id: 'correction', icon: 'correction', labelKey: 'designer.tabs.correction' },
        { id: 'color', icon: 'color', labelKey: 'designer.tabs.color' },
        { id: 'history', icon: 'history', labelKey: 'designer.tabs.history' },
        { id: 'properties', icon: 'properties', labelKey: 'designer.tabs.properties' },
        { id: 'navigator', icon: 'miniMap', labelKey: 'designer.tabs.navigator' },
        { id: 'histogram', icon: 'histogram', labelKey: 'histogram.title' },
        { id: 'paths', icon: 'toolPen', labelKey: 'designer.tabs.paths' },
        { id: 'channels', icon: 'channels', labelKey: 'designer.tabs.channels' },
        { id: 'libraries', icon: 'library', labelKey: 'designer.tabs.libraries' },
        { id: 'info', icon: 'info', labelKey: 'designer.tabs.info' },
        { id: 'actions', icon: 'actions', labelKey: 'designer.tabs.actions' }
    ];

    const TAB_IDS = ALL_TABS.map((tab) => tab.id);

    let groups = $state<PanelGroup<TabId>[]>(
        restoreLayout(settingsStore.state.designer.rightPanelLayout, TAB_IDS)
    );

    function commit(next: PanelGroup<TabId>[]) {
        groups = next;
        settingsStore.updateDesigner({
            rightPanelLayout: next.map((group) => ({
                tabs: [...group.tabs],
                active: group.active,
                flex: group.flex
            }))
        });
    }

    /**
     * Computed from the navigator's downscaled copy, which refreshes per history step. The
     * document size maps bins to document pixels.
     */
    const documentHistogram = $derived<Histogram | null>(
        preview
            ? histogramOfImage(
                  preview,
                  designerStore.state.canvasWidth,
                  designerStore.state.canvasHeight
              )
            : null
    );

    /** Layer whose mask is the current edit target; the Properties tab shows its mask settings. */
    const maskTarget = $derived.by(() => {
        const layer = designerStore.getActiveLayer();
        return layer && designerStore.targetsMask(layer) ? layer : null;
    });

    /** Layer with a colorize mask; the Properties tab shows its parameters. */
    const colorizeTarget = $derived.by(() => {
        const layer = designerStore.getActiveLayer();
        return layer?.colorize ? (layer as Layer & { colorize: ColorizeMask }) : null;
    });

    /** Active layer without pixels; the Properties tab shows its settings. */
    const correctionTarget = $derived.by(() => {
        const layer = designerStore.getActiveLayer();
        return layer?.kind === 'adjustment' && layer.adjustment
            ? (layer as Layer & { adjustment: Correction })
            : null;
    });

    /** Layer settings or mask in Properties; opening the tab again returns to settings. */
    let correctionView = $state<'settings' | 'mask'>('settings');

    let collapsed = $state(false);

    $effect(() => {
        if (!activateTab) return;
        const tab = activateTab;
        activateTab = undefined;
        if (tab === 'properties') correctionView = 'settings';
        const index = groups.findIndex((group) => group.tabs.includes(tab));
        if (index === -1) return;
        commit(groups.map((group, i) => (i === index ? { ...group, active: tab } : group)));
        collapsed = false;
    });

    /** Movement in screen pixels after which a press on a tab counts as a drag. */
    const DRAG_THRESHOLD = 4;

    interface TabDrag {
        tab: TabId;
        source: number;
        slot: number;
        pointerId: number;
        startX: number;
        startY: number;
        element: HTMLElement;
        started: boolean;
    }

    let contentElement = $state<HTMLElement | null>(null);
    let railElement = $state<HTMLElement | null>(null);
    let tabDrag: TabDrag | null = null;
    let draggingTab = $state<TabId | null>(null);
    let dropTarget = $state<TabDropTarget | null>(null);
    let ghost = $state<{ x: number; y: number } | null>(null);
    /** The click that ends a drag neither opens the tab nor collapses the panel. */
    let suppressClick = false;

    function getTab(id: TabId): TabDef {
        return ALL_TABS.find((t) => t.id === id) ?? ALL_TABS[0];
    }

    function activate(index: number, tabId: TabId) {
        commit(groups.map((group, i) => (i === index ? { ...group, active: tabId } : group)));
        collapsed = false;
    }

    /** WAI-ARIA tabs pattern: arrows, Home and End open the tab immediately. */
    function handleTabKeyDown(e: KeyboardEvent, index: number) {
        const tabs = groups[index]?.tabs;
        if (!tabs || tabs.length < 2) return;
        const current = tabs.indexOf(groups[index].active);
        const next: Record<string, number> = {
            ArrowLeft: (current - 1 + tabs.length) % tabs.length,
            ArrowRight: (current + 1) % tabs.length,
            Home: 0,
            End: tabs.length - 1
        };
        const target = next[e.key];
        if (target === undefined) return;
        e.preventDefault();
        const tabId = tabs[target];
        activate(index, tabId);
        flushSync();
        document.getElementById(`${uid}-tab-${index}-${tabId}`)?.focus();
    }

    function handleIconClick(tabId: TabId, index: number) {
        if (suppressClick) return;
        if (groups[index]?.active === tabId && !collapsed) collapsed = true;
        else activate(index, tabId);
    }

    function groupName(index: number): string {
        const names = groups[index]?.tabs.map((tab) => $t(getTab(tab).labelKey)) ?? [];
        return $t('designer.panels.groupN', {
            values: { n: index + 1, tabs: names.join(', ') }
        });
    }

    function openTabMenu(e: MouseEvent, tabId: TabId, index: number) {
        e.preventDefault();
        e.stopPropagation();
        const tabs = groups[index]?.tabs ?? [];
        const alone = tabs.length === 1;
        const slot = tabs.indexOf(tabId);
        contextMenuStore.open(
            e.clientX,
            e.clientY,
            [
                {
                    id: 'shiftEarlier',
                    label: $t('designer.panels.shiftEarlier'),
                    icon: 'arrowUp',
                    disabled: slot <= 0,
                    action: () => commit(shiftTab(groups, tabId, -1))
                },
                {
                    id: 'shiftLater',
                    label: $t('designer.panels.shiftLater'),
                    icon: 'arrowDown',
                    disabled: slot === -1 || slot >= tabs.length - 1,
                    action: () => commit(shiftTab(groups, tabId, 1))
                },
                { type: 'divider' },
                {
                    id: 'split',
                    label: $t('designer.panels.splitTab'),
                    icon: 'layout',
                    disabled: alone,
                    action: () => commit(splitTab(groups, tabId, index + 1))
                },
                {
                    id: 'moveTo',
                    label: $t('designer.panels.moveTab'),
                    icon: 'arrowLeft',
                    disabled: groups.length < 2,
                    submenu: groups
                        .map((_, target) => target)
                        .filter((target) => target !== index)
                        .map((target) => ({
                            id: `moveTo-${target}`,
                            label: groupName(target),
                            action: () => commit(moveTab(groups, tabId, target))
                        }))
                },
                { type: 'divider' },
                {
                    id: 'merge',
                    label: $t('designer.panels.mergeAll'),
                    icon: 'layers',
                    disabled: groups.length < 2,
                    action: () => commit(mergeAll(groups))
                },
                {
                    id: 'reset',
                    label: $t('designer.panels.resetLayout'),
                    icon: 'reset',
                    action: () => commit(defaultLayout(TAB_IDS))
                }
            ],
            'designer-panel-tab'
        );
    }

    /**
     * Tab dragging uses pointer events because Tauri intercepts HTML5 drag-and-drop events in
     * the window (`dragDropEnabled`).
     */
    function handleTabPointerDown(e: PointerEvent, tabId: TabId, index: number) {
        if (e.button !== 0) return;
        tabDrag = {
            tab: tabId,
            source: index,
            slot: groups[index]?.tabs.indexOf(tabId) ?? 0,
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            element: e.currentTarget as HTMLElement,
            started: false
        };
    }

    function handleTabPointerMove(e: PointerEvent) {
        const drag = tabDrag;
        if (!drag || e.pointerId !== drag.pointerId) return;
        if (!drag.started) {
            if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD) {
                return;
            }
            drag.started = true;
            drag.element.setPointerCapture(e.pointerId);
            draggingTab = drag.tab;
        }
        ghost = { x: e.clientX, y: e.clientY };
        dropTarget = targetAt(e.clientX, e.clientY, drag);
    }

    function contains(rect: DOMRect, x: number, y: number): boolean {
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    }

    /**
     * Over the rail or a group header the tab goes between neighbours; over a group body or its
     * edges it joins the group or forms a new one.
     */
    function targetAt(x: number, y: number, drag: TabDrag): TabDropTarget | null {
        const origin = { group: drag.source, slot: drag.slot };
        const rail = railElement;
        if (rail && contains(rail.getBoundingClientRect(), x, y)) {
            const spans = groups.map((_, gi) =>
                [...rail.querySelectorAll<HTMLElement>(`[data-rail-group="${gi}"]`)].map(
                    (element) => {
                        const rect = element.getBoundingClientRect();
                        return { start: rect.top, end: rect.bottom };
                    }
                )
            );
            return railDropTarget(y, spans, origin);
        }
        if (groups.length > 1 && contentElement) {
            const headers = contentElement.querySelectorAll<HTMLElement>('.group-header');
            for (const [gi, header] of [...headers].entries()) {
                if (!contains(header.getBoundingClientRect(), x, y)) continue;
                const tabs = [...header.querySelectorAll<HTMLElement>('.group-tab')].map(
                    (element) => {
                        const rect = element.getBoundingClientRect();
                        return { start: rect.left, end: rect.right };
                    }
                );
                return headerDropTarget(x, gi, tabs, origin);
            }
        }
        const content = contentElement?.getBoundingClientRect();
        if (!contentElement || !content || x < content.left || x > content.right) return null;
        if (y < content.top || y > content.bottom) return null;
        const spans = [...contentElement.querySelectorAll<HTMLElement>('.panel-group')].map(
            (element) => element.getBoundingClientRect()
        );
        return tabDropTarget(y, spans, {
            group: drag.source,
            alone: groups[drag.source]?.tabs.length === 1
        });
    }

    function handleTabPointerUp(e: PointerEvent) {
        const drag = tabDrag;
        if (!drag || e.pointerId !== drag.pointerId) return;
        const target = dropTarget;
        endTabDrag();
        if (!drag.started) return;
        suppressClick = true;
        setTimeout(() => (suppressClick = false), 0);
        if (target) commit(applyTabDrop(groups, drag.tab, target));
    }

    function endTabDrag() {
        tabDrag = null;
        draggingTab = null;
        dropTarget = null;
        ghost = null;
    }

    function isSplitTarget(position: number): boolean {
        return dropTarget?.kind === 'split' && dropTarget.position === position;
    }

    /** Side of tab `slot` in `group` on which the dragged tab will land. */
    function insertSide(group: number, slot: number): 'before' | 'after' | null {
        if (dropTarget?.kind !== 'insert' || dropTarget.group !== group) return null;
        if (dropTarget.slot === slot) return 'before';
        const count = groups[group]?.tabs.length ?? 0;
        return dropTarget.slot === count && slot === count - 1 ? 'after' : null;
    }

    let resizeDrag: {
        index: number;
        startY: number;
        height: number;
        minFlex: number;
        start: PanelGroup<TabId>[];
    } | null = null;

    /**
     * Total height of the groups, which the fractions divide: headers belong to a group;
     * gaps, borders and panel padding do not.
     */
    function groupsHeight(): number {
        const elements = contentElement?.querySelectorAll<HTMLElement>('.panel-group') ?? [];
        return [...elements].reduce((sum, element) => sum + element.offsetHeight, 0);
    }

    function minGroupFlex(height: number): number {
        return height > 0 ? MIN_GROUP_HEIGHT / height : MIN_GROUP_FLEX;
    }

    function splitPercent(index: number): number {
        const upper = groups[index - 1];
        const lower = groups[index];
        if (!upper || !lower) return 50;
        return Math.round((upper.flex / (upper.flex + lower.flex)) * 100);
    }

    function handleSplitKeyDown(e: KeyboardEvent, index: number) {
        const step = e.shiftKey ? 0.1 : 0.02;
        const minFlex = minGroupFlex(groupsHeight());
        if (e.key === 'ArrowUp') commit(resizeBoundary(groups, index, -step, minFlex));
        else if (e.key === 'ArrowDown') commit(resizeBoundary(groups, index, step, minFlex));
        else return;
        e.preventDefault();
    }

    function startSplitResize(e: PointerEvent, index: number) {
        if (e.button !== 0) return;
        e.preventDefault();
        const height = groupsHeight();
        if (height <= 0) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        resizeDrag = {
            index,
            startY: e.clientY,
            height,
            minFlex: minGroupFlex(height),
            start: groups
        };
    }

    function moveSplitResize(e: PointerEvent) {
        const drag = resizeDrag;
        if (!drag) return;
        const delta = (e.clientY - drag.startY) / drag.height;
        commit(resizeBoundary(drag.start, drag.index, delta, drag.minFlex));
    }

    /** Width follows the left edge because the panel's right edge is pinned to the window. */
    let widthDrag: { startX: number; startWidth: number } | null = null;

    function startWidthResize(e: PointerEvent) {
        if (e.button !== 0) return;
        e.preventDefault();
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        widthDrag = { startX: e.clientX, startWidth: settingsStore.state.designer.rightPanelWidth };
    }

    function moveWidthResize(e: PointerEvent) {
        if (!widthDrag) return;
        settingsStore.setDesignerRightPanelWidth(
            widthDrag.startWidth + (widthDrag.startX - e.clientX)
        );
    }

    function handleWidthKeyDown(e: KeyboardEvent) {
        const step = e.shiftKey ? 40 : 10;
        const width = settingsStore.state.designer.rightPanelWidth;
        if (e.key === 'ArrowLeft') settingsStore.setDesignerRightPanelWidth(width + step);
        else if (e.key === 'ArrowRight') settingsStore.setDesignerRightPanelWidth(width - step);
        else return;
        e.preventDefault();
    }
</script>

{#snippet tabContent(tabId: TabId)}
    {#if tabId === 'layers'}
        <LayersPanel
            embedded
            {onHistory}
            {onMaskOp}
            {onEditStyle}
            {onEditAdjustment}
            {onEditSmartFilter}
            {onNewLayerContent}
            {smartActions}
        />
    {:else if tabId === 'correction'}
        <AdjustmentsPanel
            onAdd={(kind) => onNewLayerContent?.onNewAdjustmentLayer(kind)}
            onEffects={() => onEffects?.()}
        />
    {:else if tabId === 'paths'}
        <PathsPanel
            onSelection={(pathId) => onPathOp?.('selection', pathId)}
            onStroke={(pathId) => onPathOp?.('stroke', pathId)}
            onFill={(pathId) => onPathOp?.('fill', pathId)}
            onRemove={(pathId) => onPathOp?.('remove', pathId)}
        />
    {:else if tabId === 'navigator'}
        <NavigatorPanel embedded {preview} {viewport} onCenter={(x, y) => onCenter?.(x, y)} />
    {:else if tabId === 'histogram'}
        <div class="histogram-tab">
            <HistogramChart histogram={documentHistogram} />
        </div>
    {:else if tabId === 'color'}
        <ColorPanel />
    {:else if tabId === 'channels'}
        <ChannelsPanel
            {preview}
            onLoad={(id, mode) => onLoadChannel?.(id, mode)}
            onSave={() => onSaveChannel?.()}
        />
    {:else if tabId === 'libraries'}
        <LibraryPanel {onHistory} onDefinePattern={onNewLayerContent?.onDefinePattern} />
    {:else if tabId === 'actions'}
        <ActionsPanel onPlay={(steps) => onPlayAction?.(steps)} />
    {:else if tabId === 'history'}
        <HistoryPanel
            embedded
            onJumpTo={onHistoryJump}
            {onNewSnapshot}
            onRestore={onRestoreSnapshot}
        />
    {:else if tabId === 'info'}
        <InfoPanel sample={onSample} />
    {:else if tabId === 'properties'}
        <div class="properties-content">
            {#if correctionTarget}
                <CorrectionProperties
                    layer={correctionTarget}
                    bind:view={correctionView}
                    onchange={(correction) => onEditCorrection?.(correctionTarget.id, correction)}
                    onreset={() => onResetCorrection?.(correctionTarget.id)}
                    histograms={correctionHistograms
                        ? () => correctionHistograms(correctionTarget.id)
                        : undefined}
                    {onMaskOp}
                    {onHistory}
                />
            {:else}
                {@render documentProperties()}
            {/if}
        </div>
    {/if}
{/snippet}

{#snippet documentProperties()}
    {#if colorizeTarget}
        <ColorizePropertiesPanel layer={colorizeTarget} {onColorizeOp} {onHistory} />
        <div class="prop-sep"></div>
    {/if}
    {#if maskTarget}
        <MaskPropertiesPanel layer={maskTarget} {onMaskOp} {onHistory} />
        <div class="prop-sep"></div>
    {/if}
    <div class="prop-row">
        <span class="prop-label">{$t('designer.properties.width')}</span><span class="prop-value">
            {designerStore.state.canvasWidth} px
        </span>
    </div>
    <div class="prop-row">
        <span class="prop-label">{$t('designer.properties.height')}</span><span class="prop-value">
            {designerStore.state.canvasHeight} px
        </span>
    </div>
    <div class="prop-row">
        <span class="prop-label">{$t('designer.properties.layers')}</span><span class="prop-value">
            {designerStore.state.layers.length}
        </span>
    </div>
    <div class="prop-row">
        <span class="prop-label">{$t('designer.properties.zoom')}</span><span class="prop-value">
            {actualPercent(designerStore.state.zoom)}%
        </span>
    </div>
    {#if designerStore.state.selection}
        <div class="prop-sep"></div>
        <div class="prop-row">
            <span class="prop-label">{$t('designer.properties.selection')}</span><span
                class="prop-value"
            >
                {Math.round(designerStore.state.selection.bounds.width)} × {Math.round(
                    designerStore.state.selection.bounds.height
                )}
            </span>
        </div>
    {/if}
{/snippet}

<div class="right-panel" class:collapsed>
    {#if !collapsed}
        <div
            class="width-handle"
            role="slider"
            aria-orientation="horizontal"
            aria-label={$t('designer.panels.resizeWidth')}
            aria-valuemin={220}
            aria-valuemax={520}
            aria-valuenow={settingsStore.state.designer.rightPanelWidth}
            tabindex="0"
            onpointerdown={startWidthResize}
            onpointermove={moveWidthResize}
            onpointerup={() => (widthDrag = null)}
            onpointercancel={() => (widthDrag = null)}
            onkeydown={handleWidthKeyDown}
        ></div>
        <div
            bind:this={contentElement}
            class="right-panel-content"
            style:--panel-group-min-height="{MIN_GROUP_HEIGHT}px"
            transition:slide={{ axis: 'x', duration: motionDuration(150) }}
        >
            <div
                class="drop-slot"
                class:visible={draggingTab !== null}
                class:drop-active={isSplitTarget(0)}
                aria-hidden="true"
            ></div>
            {#each groups as group, gi (gi)}
                {#if gi > 0}
                    <div
                        class="group-divider"
                        class:drop-active={isSplitTarget(gi)}
                        role="slider"
                        aria-orientation="vertical"
                        aria-label={$t('designer.panels.resizeSplit')}
                        aria-valuemin={8}
                        aria-valuemax={92}
                        aria-valuenow={splitPercent(gi)}
                        aria-valuetext="{splitPercent(gi)}%"
                        tabindex="0"
                        onpointerdown={(e) => startSplitResize(e, gi)}
                        onpointermove={moveSplitResize}
                        onpointerup={() => (resizeDrag = null)}
                        onpointercancel={() => (resizeDrag = null)}
                        onkeydown={(e) => handleSplitKeyDown(e, gi)}
                    >
                        <div class="divider-handle"></div>
                    </div>
                {/if}
                <section
                    class="panel-group"
                    class:drop-active={dropTarget?.kind === 'into' && dropTarget.group === gi}
                    style:flex={group.flex}
                    aria-label={groupName(gi)}
                >
                    <div class="group-header" role="tablist" aria-label={groupName(gi)}>
                        <!-- With one group the rail lists the tabs; the header shows one. -->
                        {#each groups.length > 1 ? group.tabs : [group.active] as tabId, ti (tabId)}
                            {@const side = insertSide(gi, ti)}
                            <button
                                id="{uid}-tab-{gi}-{tabId}"
                                class="group-tab"
                                class:active={group.active === tabId}
                                class:dragging={draggingTab === tabId}
                                class:insert-before={side === 'before'}
                                class:insert-after={side === 'after'}
                                role="tab"
                                aria-selected={group.active === tabId}
                                aria-controls="{uid}-panel-{gi}"
                                tabindex={group.active === tabId ? 0 : -1}
                                onkeydown={(e) => handleTabKeyDown(e, gi)}
                                title={$t(getTab(tabId).labelKey)}
                                onpointerdown={(e) => handleTabPointerDown(e, tabId, gi)}
                                onpointermove={handleTabPointerMove}
                                onpointerup={handleTabPointerUp}
                                onpointercancel={endTabDrag}
                                onclick={() => suppressClick || activate(gi, tabId)}
                                oncontextmenu={(e) => openTabMenu(e, tabId, gi)}
                            >
                                <Icon name={getTab(tabId).icon} size={13} strokeWidth={1.5} />
                                {#if group.active === tabId}
                                    <span>{$t(getTab(tabId).labelKey)}</span>
                                {/if}
                            </button>
                        {/each}
                    </div>
                    <div
                        id="{uid}-panel-{gi}"
                        class="group-body"
                        role="tabpanel"
                        aria-labelledby="{uid}-tab-{gi}-{group.active}"
                    >
                        {@render tabContent(group.active)}
                    </div>
                </section>
            {/each}
            <div
                class="drop-slot"
                class:visible={draggingTab !== null}
                class:drop-active={isSplitTarget(groups.length)}
                aria-hidden="true"
            ></div>
        </div>
    {/if}

    <div class="icon-rail" bind:this={railElement}>
        {#each groups as group, gi (gi)}
            {#if gi > 0}
                <div class="rail-separator" aria-hidden="true"></div>
            {/if}
            {#each group.tabs as tabId, ti (tabId)}
                {@const tab = getTab(tabId)}
                {@const side = insertSide(gi, ti)}
                <button
                    class="rail-btn"
                    data-rail-group={gi}
                    class:active={group.active === tabId && !collapsed}
                    class:dragging={draggingTab === tabId}
                    class:insert-before={side === 'before'}
                    class:insert-after={side === 'after'}
                    aria-pressed={group.active === tabId && !collapsed}
                    aria-expanded={group.active === tabId ? !collapsed : undefined}
                    onpointerdown={(e) => handleTabPointerDown(e, tabId, gi)}
                    onpointermove={handleTabPointerMove}
                    onpointerup={handleTabPointerUp}
                    onpointercancel={endTabDrag}
                    onclick={() => handleIconClick(tabId, gi)}
                    oncontextmenu={(e) => openTabMenu(e, tabId, gi)}
                    title={$t(tab.labelKey)}
                >
                    <Icon name={tab.icon} size={16} strokeWidth={1.5} />
                </button>
            {/each}
        {/each}
    </div>
</div>

<!-- The ghost sits outside the panel, whose `backdrop-filter` and `overflow: hidden` would break
     a fixed child. -->
{#if ghost && draggingTab}
    {@const tab = getTab(draggingTab)}
    <div class="tab-ghost" style:left="{ghost.x}px" style:top="{ghost.y}px" aria-hidden="true">
        <Icon name={tab.icon} size={13} strokeWidth={1.5} />
        <span>{$t(tab.labelKey)}</span>
    </div>
{/if}

<style>
    /* Top space is reserved for the window buttons; the panel is flush with the right edge. */
    .right-panel {
        position: absolute;
        right: var(--space-sm);
        top: 46px;
        bottom: var(--space-sm);
        z-index: 20;
        display: flex;
        flex-direction: row;
        background: var(--designer-panel-bg);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow-lg), var(--shadow-sm), var(--shadow-hairline);
        overflow: hidden;
        user-select: none;
        -webkit-user-select: none;
    }

    .width-handle {
        position: absolute;
        left: 0;
        top: 0;
        bottom: 0;
        z-index: 1;
        width: 6px;
        cursor: ew-resize;
        touch-action: none;
        transition: background-color var(--duration-fast);
    }

    .width-handle:hover,
    .width-handle:focus-visible {
        background: var(--on-dark-fill-hover);
        outline: none;
    }

    .right-panel.collapsed {
        width: auto;
    }

    .right-panel-content {
        width: var(--designer-right-panel-width, 270px);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        padding: var(--space-2xs);
        gap: var(--space-2xs);
    }

    .panel-group {
        display: flex;
        flex-direction: column;
        overflow: hidden;
        min-height: var(--panel-group-min-height);
        background: var(--designer-group-bg);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-lg);
        transition: border-color var(--duration-fast);
    }

    .panel-group.drop-active {
        border: 1px dashed var(--on-dark-accent-border);
    }

    .group-header {
        display: flex;
        align-items: center;
        gap: 1px;
        flex-shrink: 0;
        padding: var(--space-3xs);
        border-bottom: 1px solid var(--on-dark-border-soft);
        overflow: hidden;
    }

    .group-tab {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        min-width: 0;
        height: 22px;
        padding: 0 var(--space-xs);
        background: none;
        border: none;
        border-radius: var(--radius-sm);
        color: var(--on-dark-idle);
        font-family: inherit;
        font-size: var(--font-xs);
        white-space: nowrap;
        cursor: pointer;
        touch-action: none;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast);
    }

    .group-tab span {
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .group-tab:hover {
        background: var(--on-dark-fill);
        color: var(--on-dark-secondary);
    }

    .group-tab.active {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark);
    }

    .group-tab.dragging {
        opacity: 0.35;
    }

    .group-tab,
    .rail-btn {
        position: relative;
    }

    .insert-before::before,
    .insert-after::before {
        content: '';
        position: absolute;
        border-radius: var(--radius-xs);
        background: var(--on-dark-accent);
        pointer-events: none;
    }

    .group-tab.insert-before::before,
    .group-tab.insert-after::before {
        top: 2px;
        bottom: 2px;
        width: 2px;
    }

    .group-tab.insert-before::before {
        left: -1.5px;
    }

    .group-tab.insert-after::before {
        right: -1.5px;
    }

    .rail-btn.insert-before::before,
    .rail-btn.insert-after::before {
        left: 2px;
        right: 2px;
        height: 2px;
    }

    .rail-btn.insert-before::before {
        top: -2.5px;
    }

    .rail-btn.insert-after::before {
        bottom: -2.5px;
    }

    .group-tab:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .group-body {
        flex: 1;
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        overflow-x: hidden;
    }

    .group-body > :global(*) {
        flex-shrink: 0;
    }

    .group-divider {
        height: 12px;
        margin: calc(-1 * var(--space-2xs)) 0;
        cursor: row-resize;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        touch-action: none;
    }

    .group-divider:hover .divider-handle,
    .group-divider:focus-visible .divider-handle {
        background: var(--on-dark-fill-active);
        width: 40px;
    }

    .group-divider:focus-visible {
        outline: none;
    }

    .group-divider.drop-active .divider-handle {
        width: 100%;
        height: 4px;
        background: var(--on-dark-accent-border);
    }

    .divider-handle {
        width: 30px;
        height: 2px;
        background: var(--on-dark-fill-hover);
        border-radius: var(--radius-xs);
        transition:
            background-color var(--duration-base),
            width var(--duration-base);
    }

    .drop-slot {
        display: none;
        flex-shrink: 0;
        height: 28px;
        border: 1px dashed var(--on-dark-border);
        border-radius: var(--radius-lg);
    }

    .drop-slot.visible {
        display: block;
    }

    .drop-slot.drop-active {
        background: var(--on-dark-accent-fill);
        border-color: var(--on-dark-accent-border);
    }

    .icon-rail {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        padding: var(--space-xs) var(--space-2xs);
        border-left: 1px solid var(--on-dark-border-soft);
        flex-shrink: 0;
    }

    .rail-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        background: transparent;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark-idle);
        cursor: pointer;
        touch-action: none;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast),
            opacity var(--duration-fast);
    }

    .tab-ghost {
        position: fixed;
        z-index: var(--z-unified-context-menu);
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        height: 24px;
        padding: 0 var(--space-xs);
        transform: translate(-50%, -50%);
        background: var(--designer-popover-bg);
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-md);
        box-shadow: var(--shadow-md);
        color: var(--on-dark);
        font-size: var(--font-xs);
        white-space: nowrap;
        opacity: 0.75;
        pointer-events: none;
    }

    .rail-btn:hover {
        background: var(--on-dark-fill);
        color: var(--on-dark-secondary);
    }

    .rail-btn.active {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark);
    }

    .rail-btn.dragging {
        opacity: 0.35;
    }

    .rail-separator {
        height: 1px;
        margin: var(--space-2xs) var(--space-2xs);
        background: var(--on-dark-fill-hover);
        border-radius: var(--radius-xs);
    }

    .histogram-tab {
        padding: var(--space-md);
    }

    .properties-content {
        padding: var(--space-sm);
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .prop-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
    }

    .prop-label {
        font-size: var(--font-2xs);
        color: var(--on-dark-muted);
    }

    .prop-value {
        font-size: var(--font-2xs);
        color: var(--on-dark-secondary);
        font-family: 'SF Mono', 'Cascadia Code', monospace;
    }

    .prop-sep {
        height: 1px;
        background: var(--on-dark-border-soft);
        margin: var(--space-3xs) 0;
    }
</style>
