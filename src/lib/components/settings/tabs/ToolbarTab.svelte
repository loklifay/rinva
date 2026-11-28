<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import {
        Button,
        Icon,
        IconButton,
        Slider,
        Switch,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import HotkeyRecorder from '../HotkeyRecorder.svelte';
    import SettingsSection from '../SettingsSection.svelte';
    import SettingRow from '../SettingRow.svelte';
    import {
        TOOLBAR_ACTIONS,
        TOOLBAR_CATEGORIES,
        TOOLBAR_ZONES,
        TOOLBAR_PRESET_IDS,
        isSeparator,
        getAction,
        priorityOf,
        actionLabelKey,
        categoryLabelKey,
        zoneLabelKey,
        matchPreset,
        layout,
        type ToolbarCategory,
        type ZoneMap
    } from '#lib/toolbar/index.js';
    import type { ToolbarZone } from '#lib/types/index.js';

    let toolbar = $derived(settingsStore.state.toolbar);
    let activePreset = $derived(matchPreset(toolbar));

    let zoneMap = $derived<ZoneMap>({
        left: toolbar.left,
        center: toolbar.center,
        right: toolbar.right
    });

    const commit = (next: ZoneMap) => settingsStore.setToolbarLayout(next);

    let addTo = $state<ToolbarZone>('left');

    let dragging = $state<{ zone: ToolbarZone; index: number } | null>(null);
    let dropAt = $state<{ zone: ToolbarZone; index: number } | null>(null);
    /** Drag from the catalog of available actions. */
    let draggingNew = $state<string | null>(null);

    let usedIds = $derived(
        new Set(TOOLBAR_ZONES.flatMap((z) => toolbar[z]).map((item) => item.id))
    );

    let availableByCategory = $derived(
        TOOLBAR_CATEGORIES.map((category) => ({
            category,
            actions: TOOLBAR_ACTIONS.filter((a) => a.category === category && !usedIds.has(a.id))
        })).filter((group) => group.actions.length > 0)
    );

    function toggleVisible(zone: ToolbarZone, index: number) {
        commit(layout.toggleVisible(zoneMap, zone, index));
    }

    /**
     * An empty field reverts to the previous weight. The field is synced with the stored value
     * after the write too: a typed 140 becomes 100, and if the weight was already 100 the markup
     * would not refresh by itself.
     */
    function setPriority(zone: ToolbarZone, index: number, input: HTMLInputElement) {
        const value = input.valueAsNumber;
        if (Number.isFinite(value)) commit(layout.setPriority(zoneMap, zone, index, value));
        input.value = String(priorityOf(toolbar[zone][index]) ?? '');
    }

    function removeItem(zone: ToolbarZone, index: number) {
        commit(layout.removeItem(zoneMap, zone, index));
    }

    function addAction(id: string) {
        commit(layout.appendItem(zoneMap, id, addTo));
    }

    function addSeparator(zone: ToolbarZone) {
        commit(layout.appendItem(zoneMap, layout.nextSeparatorId(zoneMap), zone));
    }

    function step(zone: ToolbarZone, index: number, delta: -1 | 1) {
        commit(layout.stepItem(zoneMap, zone, index, delta));
    }

    function moveItem(
        fromZone: ToolbarZone,
        fromIndex: number,
        toZone: ToolbarZone,
        toIndex: number
    ) {
        commit(layout.moveItem(zoneMap, fromZone, fromIndex, toZone, toIndex));
    }

    function insertNew(id: string, zone: ToolbarZone, index: number) {
        commit(layout.insertItem(zoneMap, id, zone, index));
    }

    function dropIndexFor(e: DragEvent, index: number): number {
        const el = e.currentTarget as HTMLElement;
        const rect = el.getBoundingClientRect();
        return e.clientY - rect.top > rect.height / 2 ? index + 1 : index;
    }

    function handleRowDragOver(e: DragEvent, zone: ToolbarZone, index: number) {
        if (!dragging && !draggingNew) return;
        e.preventDefault();
        dropAt = { zone, index: dropIndexFor(e, index) };
    }

    function handleZoneDragOver(e: DragEvent, zone: ToolbarZone) {
        if (!dragging && !draggingNew) return;
        e.preventDefault();
        if (dropAt?.zone !== zone) dropAt = { zone, index: toolbar[zone].length };
    }

    function handleDrop(e: DragEvent) {
        e.preventDefault();
        const target = dropAt;

        if (target) {
            if (draggingNew) insertNew(draggingNew, target.zone, target.index);
            else if (dragging) moveItem(dragging.zone, dragging.index, target.zone, target.index);
        }

        dragging = null;
        draggingNew = null;
        dropAt = null;
    }

    function handleDragEnd() {
        dragging = null;
        draggingNew = null;
        dropAt = null;
    }

    function labelFor(id: string): string {
        return isSeparator(id) ? $t('toolbar.separator') : $t(actionLabelKey(id));
    }

    function categoryOf(id: string): ToolbarCategory | null {
        return getAction(id)?.category ?? null;
    }

    function hasShortcut(id: string): boolean {
        return id in settingsStore.state.shortcuts;
    }
</script>

<SettingsSection title={$t('toolbar.layout')} icon="toolbar" wide>
    {#snippet actions()}
        <IconButton
            size="sm"
            title={$t('toolbar.resetLayout')}
            onclick={() => settingsStore.resetToolbar()}
        >
            <Icon name="reset" size={16} />
        </IconButton>
    {/snippet}

    <p class="section-desc">{$t('toolbar.layoutDesc')}</p>

    <SettingRow label={$t('toolbar.preset')} description={$t('toolbar.presetDesc')}>
        <ToggleGroup
            value={activePreset}
            onchange={(preset) => settingsStore.applyToolbarPreset(preset)}
            label={$t('toolbar.preset')}
            minWidth={48}
        >
            {#each TOOLBAR_PRESET_IDS as preset (preset)}
                <ToggleOption value={preset}>{$t(`toolbar.presets.${preset}`)}</ToggleOption>
            {/each}
        </ToggleGroup>
    </SettingRow>

    <div class="zones">
        {#each TOOLBAR_ZONES as zone (zone)}
            <div
                class="zone"
                class:drop-active={dropAt?.zone === zone}
                role="group"
                aria-label={$t(zoneLabelKey(zone))}
                ondragover={(e) => handleZoneDragOver(e, zone)}
                ondrop={handleDrop}
            >
                <div class="zone-header">
                    <span class="zone-title">{$t(zoneLabelKey(zone))}</span>
                    <Button variant="ghost" size="sm" onclick={() => addSeparator(zone)}>
                        <Icon name="separator" size={12} />
                        {$t('toolbar.addSeparator')}
                    </Button>
                </div>

                <ul class="zone-list">
                    {#each toolbar[zone] as item, index (item.id)}
                        {@const cat = categoryOf(item.id)}
                        <li
                            class="row"
                            class:hidden-item={!item.visible}
                            class:is-separator={isSeparator(item.id)}
                            class:dragging={dragging?.zone === zone && dragging?.index === index}
                            class:drop-before={dropAt?.zone === zone && dropAt?.index === index}
                            class:drop-after={dropAt?.zone === zone &&
                                dropAt?.index === index + 1 &&
                                index === toolbar[zone].length - 1}
                            draggable="true"
                            ondragstart={() => (dragging = { zone, index })}
                            ondragover={(e) => handleRowDragOver(e, zone, index)}
                            ondrop={handleDrop}
                            ondragend={handleDragEnd}
                        >
                            <span class="grip" aria-hidden="true">
                                <Icon name="grip" size={14} />
                            </span>

                            <IconButton
                                size={22}
                                active={item.visible}
                                onclick={() => toggleVisible(zone, index)}
                                title={item.visible ? $t('toolbar.hide') : $t('toolbar.show')}
                                label="{item.visible
                                    ? $t('toolbar.hide')
                                    : $t('toolbar.show')}: {labelFor(item.id)}"
                            >
                                <Icon name={item.visible ? 'eye' : 'eyeOff'} size={14} />
                            </IconButton>

                            {#if isSeparator(item.id)}
                                <span class="sep-line"></span>
                                <span class="row-label muted">{$t('toolbar.separator')}</span>
                            {:else}
                                <span class="row-icon">
                                    <Icon
                                        name={getAction(item.id)?.icon ?? 'separator'}
                                        size={16}
                                    />
                                </span>
                                <span class="row-label">{labelFor(item.id)}</span>
                                {#if cat}
                                    <span class="row-cat">{$t(categoryLabelKey(cat))}</span>
                                {/if}
                                {#if hasShortcut(item.id)}
                                    <HotkeyRecorder action={item.id} compact />
                                {/if}
                                <input
                                    class="row-priority"
                                    class:custom={item.priority !== undefined}
                                    type="number"
                                    min="0"
                                    max="100"
                                    step="1"
                                    value={priorityOf(item)}
                                    title={$t('toolbar.priorityHint')}
                                    aria-label="{$t('toolbar.priority')}: {labelFor(item.id)}"
                                    onchange={(e) => setPriority(zone, index, e.currentTarget)}
                                />
                            {/if}

                            <span class="row-actions">
                                <IconButton
                                    size={22}
                                    onclick={() => step(zone, index, -1)}
                                    title={$t('toolbar.moveUp')}
                                    label="{$t('toolbar.moveUp')}: {labelFor(item.id)}"
                                >
                                    <svg
                                        width="12"
                                        height="12"
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="2.5"
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                    >
                                        <path d="m18 15-6-6-6 6" />
                                    </svg>
                                </IconButton>
                                <IconButton
                                    size={22}
                                    onclick={() => step(zone, index, 1)}
                                    title={$t('toolbar.moveDown')}
                                    label="{$t('toolbar.moveDown')}: {labelFor(item.id)}"
                                >
                                    <svg
                                        width="12"
                                        height="12"
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="2.5"
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                    >
                                        <path d="m6 9 6 6 6-6" />
                                    </svg>
                                </IconButton>
                                <IconButton
                                    size={22}
                                    danger
                                    onclick={() => removeItem(zone, index)}
                                    title={$t('toolbar.remove')}
                                    label="{$t('toolbar.remove')}: {labelFor(item.id)}"
                                >
                                    <svg
                                        width="12"
                                        height="12"
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="2.5"
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                    >
                                        <path d="M18 6 6 18M6 6l12 12" />
                                    </svg>
                                </IconButton>
                            </span>
                        </li>
                    {/each}

                    {#if toolbar[zone].length === 0}
                        <li class="zone-empty">{$t('toolbar.zoneEmpty')}</li>
                    {/if}
                </ul>
            </div>
        {/each}
    </div>
</SettingsSection>

<SettingsSection title={$t('toolbar.available')} icon="plus">
    <SettingRow label={$t('toolbar.addTo')} description={$t('toolbar.addToDesc')}>
        <ToggleGroup
            value={addTo}
            onchange={(zone) => (addTo = zone)}
            label={$t('toolbar.addTo')}
            minWidth={48}
        >
            {#each TOOLBAR_ZONES as zone (zone)}
                <ToggleOption value={zone}>{$t(zoneLabelKey(zone))}</ToggleOption>
            {/each}
        </ToggleGroup>
    </SettingRow>

    {#if availableByCategory.length === 0}
        <p class="section-desc">{$t('toolbar.allAdded')}</p>
    {/if}

    {#each availableByCategory as group (group.category)}
        <div class="catalog-group">
            <span class="catalog-title">{$t(categoryLabelKey(group.category))}</span>
            <div class="catalog-items">
                {#each group.actions as action (action.id)}
                    <button
                        class="catalog-item"
                        draggable="true"
                        ondragstart={() => (draggingNew = action.id)}
                        ondragend={handleDragEnd}
                        onclick={() => addAction(action.id)}
                        title={$t('toolbar.addHint')}
                    >
                        <Icon name={action.icon} size={15} />
                        <span>{$t(actionLabelKey(action.id))}</span>
                        <Icon name="plus" size={12} />
                    </button>
                {/each}
            </div>
        </div>
    {/each}
</SettingsSection>

<SettingsSection title={$t('toolbar.appearance')} icon="sliders">
    <SettingRow label={$t('toolbar.position')} description={$t('toolbar.positionDesc')}>
        <ToggleGroup
            value={toolbar.position}
            onchange={(position) => settingsStore.updateToolbar({ position })}
            label={$t('toolbar.position')}
        >
            <ToggleOption value="bottom">{$t('toolbar.positionBottom')}</ToggleOption>
            <ToggleOption value="top">{$t('toolbar.positionTop')}</ToggleOption>
        </ToggleGroup>
    </SettingRow>

    <Switch
        label={$t('toolbar.autoHide')}
        description={$t('toolbar.autoHideDesc')}
        checked={toolbar.autoHide}
        onchange={(autoHide) => settingsStore.updateToolbar({ autoHide })}
    />

    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('toolbar.iconSize')}
            min={14}
            max={28}
            step={1}
            value={toolbar.iconSize}
            format={(value) => `${value}px`}
            onchange={(v) => settingsStore.setToolbarIconSize(v)}
        />
    </div>

    <div class="slider-row">
        <Slider
            layout="inline"
            label={$t('toolbar.gap')}
            min={0}
            max={16}
            step={1}
            value={toolbar.gap}
            format={(value) => `${value}px`}
            onchange={(v) => settingsStore.setToolbarGap(v)}
        />
    </div>

    <Switch
        label={$t('toolbar.hideDisabled')}
        description={$t('toolbar.hideDisabledDesc')}
        checked={toolbar.hideDisabled}
        onchange={(hideDisabled) => settingsStore.updateToolbar({ hideDisabled })}
    />
</SettingsSection>

<style>
    .zones {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
        gap: var(--space-md);
        align-items: start;
    }

    .zone {
        container-type: inline-size;
        border-radius: var(--radius-xl);
        padding: var(--space-sm);
        background: var(--settings-bg);
        transition: box-shadow var(--duration-base);
    }

    .zone.drop-active {
        box-shadow: inset 0 0 0 2px rgba(var(--accent-rgb), 0.5);
    }

    .zone-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 var(--space-2xs) var(--space-xs);
    }

    .zone-title {
        font-size: var(--font-sm);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--settings-text-muted);
    }

    .zone-list {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        list-style: none;
    }

    .row {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-xs) var(--space-sm);
        border-radius: var(--radius-md);
        border-top: 2px solid transparent;
        border-bottom: 2px solid transparent;
        background: var(--settings-card);
        cursor: grab;
        transition: background var(--duration-base);
    }

    .row:hover {
        background: var(--settings-card-hover);
    }

    .row.dragging {
        opacity: 0.4;
    }

    .row.drop-before {
        border-top-color: var(--settings-text);
    }

    .row.drop-after {
        border-bottom-color: var(--settings-text);
    }

    .row.hidden-item .row-icon,
    .row.hidden-item .row-label,
    .row.hidden-item .sep-line {
        opacity: 0.4;
    }

    .row.is-separator {
        padding-top: var(--space-2xs);
        padding-bottom: var(--space-2xs);
    }

    .grip {
        display: flex;
        color: var(--settings-text-dim);
        flex-shrink: 0;
    }

    .row-icon {
        display: flex;
        color: var(--settings-text);
        flex-shrink: 0;
    }

    .sep-line {
        width: 20px;
        height: 1px;
        background: var(--settings-text-dim);
        flex-shrink: 0;
    }

    /* The name wraps by words and never shrinks below its longest word; the shortcut badge yields
       first. */
    .row-label {
        flex: 1;
        min-width: min-content;
        font-size: var(--font-md);
        line-height: 1.25;
        color: var(--settings-text);
    }

    .row-label.muted {
        color: var(--settings-text-dim);
    }

    .row-cat {
        font-size: var(--font-xs);
        color: var(--settings-text-dim);
        white-space: nowrap;
        flex-shrink: 0;
    }

    @container (max-width: 34rem) {
        .row-cat {
            display: none;
        }
    }

    @container (max-width: 26rem) {
        .row {
            gap: var(--space-xs);
        }

        .row .row-actions {
            gap: 0;
        }

        .grip {
            display: none;
        }
    }

    .row-actions :global(.icon-btn.danger) {
        --icon-btn-bg-hover: color-mix(in srgb, var(--danger) 15%, transparent);
    }

    .row-priority {
        width: 34px;
        flex-shrink: 0;
        padding: var(--space-3xs) var(--space-2xs);
        font: inherit;
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        text-align: right;
        color: var(--settings-text-dim);
        background: transparent;
        border: 1px solid transparent;
        border-radius: var(--radius-sm);
        cursor: text;
        transition: border-color var(--duration-base);
    }

    .row-priority::-webkit-inner-spin-button {
        display: none;
    }

    .row-priority:hover,
    .row-priority:focus {
        border-color: var(--border);
        outline: none;
    }

    .row-priority:focus-visible {
        border-color: var(--accent);
    }

    .row-priority.custom {
        color: var(--accent);
    }

    .row-actions {
        display: flex;
        gap: var(--space-3xs);
        flex-shrink: 0;
    }

    .zone-empty {
        list-style: none;
        padding: var(--space-md);
        text-align: center;
        font-size: var(--font-sm);
        color: var(--settings-text-dim);
    }

    .catalog-group {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .catalog-title {
        font-size: var(--font-sm);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--settings-text-muted);
    }

    .catalog-items {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-xs);
    }

    .catalog-item {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding: var(--space-xs) var(--space-md);
        border: none;
        border-radius: var(--radius-pill);
        background: var(--settings-well);
        color: var(--settings-text-muted);
        font-size: var(--font-sm);
        cursor: grab;
        transition:
            background-color var(--duration-base),
            color var(--duration-base),
            transform var(--duration-slow) cubic-bezier(0.34, 1.4, 0.64, 1);
    }

    .catalog-item:hover {
        background: var(--settings-well-hover);
        color: var(--settings-text);
    }

    .catalog-item:active {
        transform: scale(0.95);
    }

    @media (prefers-reduced-motion: reduce) {
        .row,
        .zone,
        .catalog-item {
            transition: none;
        }
    }
</style>
