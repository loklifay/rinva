<script lang="ts">
    import { ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { SvelteSet } from 'svelte/reactivity';
    import { MARK_LABELS, type MarkLabel } from '#lib/services/tauri/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { FILE_TYPE_FILTERS, NO_TYPE_FILTER, type TypeFilter } from '#lib/utils.js';
    import type { GroupBy, SortBy, SortOrder } from '#lib/types/index.js';
    import {
        ASPECT_PRESETS,
        NO_PROPERTY_FILTER,
        parseByteSize,
        type AspectPreset,
        type PropertyFilter
    } from '#lib/components/gallery/propertyFilter.js';

    interface Props {
        sortBy: SortBy;
        sortOrder: SortOrder;
        groupBy: GroupBy;
        groupOrder: SortOrder;
        /** File type filter; the section is drawn only together with its handler. */
        typeFilter?: TypeFilter;
        onTypeFilterChange?: (typeFilter: TypeFilter) => void;
        /** Selected ratings; an empty set does not filter by rating. */
        ratings?: ReadonlySet<number>;
        onRatingsChange?: (ratings: Set<number>) => void;
        /** Selected label colors; an empty set does not filter by label. */
        labels?: ReadonlySet<MarkLabel>;
        onLabelsChange?: (labels: Set<MarkLabel>) => void;
        /**
         * Filter by aspect ratio, size and capture date. Grid only: it loads dimensions and dates,
         * and viewer navigation is not narrowed by them.
         */
        propertyFilter?: PropertyFilter;
        onPropertyFilterChange?: (filter: PropertyFilter) => void;
        /** Archive pages are not read ahead, so criteria that depend on their content are off. */
        contentUnread?: boolean;
        onSortByChange: (sortBy: SortBy) => void;
        onSortOrderChange: (sortOrder: SortOrder) => void;
        onGroupByChange: (groupBy: GroupBy) => void;
        onGroupOrderChange: (groupOrder: SortOrder) => void;
        onClose: () => void;
    }

    let {
        sortBy,
        sortOrder,
        groupBy,
        groupOrder,
        typeFilter = NO_TYPE_FILTER,
        onTypeFilterChange,
        ratings = new SvelteSet(),
        onRatingsChange,
        labels = new SvelteSet(),
        onLabelsChange,
        propertyFilter = NO_PROPERTY_FILTER,
        onPropertyFilterChange,
        contentUnread = false,
        onSortByChange,
        onSortOrderChange,
        onGroupByChange,
        onGroupOrderChange,
        onClose
    }: Props = $props();

    const RATINGS = [1, 2, 3, 4, 5];

    /**
     * Keys are spelled out instead of `sort.${type}`: the unused i18n key check does not
     * recognize dynamic prefixes shorter than six letters.
     */
    const TYPE_LABELS: Record<(typeof FILE_TYPE_FILTERS)[number] | 'all', string> = {
        all: 'sort.all',
        jpg: 'sort.jpg',
        png: 'sort.png',
        webp: 'sort.webp',
        gif: 'sort.gif',
        bmp: 'sort.bmp',
        tiff: 'sort.tiff',
        ico: 'sort.ico',
        svg: 'sort.svg',
        other: 'sort.other'
    };

    const TYPE_FILTERS = ['all', ...FILE_TYPE_FILTERS] as const;

    let showRatings = $derived(settingsStore.state.behavior.showRatings);
    let showLabels = $derived(settingsStore.state.behavior.showLabels);

    /** Shift range start: the star of the previous click. */
    let ratingAnchor = $state<number | null>(null);

    /**
     * A click toggles the category in the included set, Shift+click in the excluded set;
     * switching mode starts the set over.
     */
    function handleTypeFilterClick(type: string, e: MouseEvent) {
        if (!onTypeFilterChange) return;

        if (type === 'all') {
            onTypeFilterChange(NO_TYPE_FILTER);
            return;
        }

        const mode = e.shiftKey ? 'exclude' : 'include';
        const next = new SvelteSet(typeFilter.mode === mode ? typeFilter.types : []);
        if (next.has(type)) next.delete(type);
        else next.add(type);

        onTypeFilterChange({ mode, types: next });
    }

    function isTypeActive(type: string): boolean {
        if (type === 'all') return typeFilter.types.size === 0;
        return typeFilter.mode === 'include' && typeFilter.types.has(type);
    }

    function isTypeExcluded(type: string): boolean {
        return typeFilter.mode === 'exclude' && typeFilter.types.has(type);
    }

    /**
     * The set behaves like a list selection; clicking the only selected rating again clears the
     * filter.
     */
    function pickRating(star: number, e: MouseEvent) {
        const next = new SvelteSet(ratings);

        if (e.shiftKey) {
            const from = ratingAnchor ?? star;
            if (!e.ctrlKey) next.clear();
            for (let value = Math.min(from, star); value <= Math.max(from, star); value += 1) {
                next.add(value);
            }
        } else if (e.ctrlKey) {
            if (next.has(star)) next.delete(star);
            else next.add(star);
            ratingAnchor = star;
        } else {
            const onlyThis = next.size === 1 && next.has(star);
            next.clear();
            if (!onlyThis) next.add(star);
            ratingAnchor = star;
        }

        onRatingsChange?.(next);
    }

    function toggleLabel(color: MarkLabel) {
        const next = new SvelteSet(labels);
        if (next.has(color)) next.delete(color);
        else next.add(color);
        onLabelsChange?.(next);
    }

    /** Portrait and landscape labels are translated; ratio labels read the same everywhere. */
    const ASPECT_LABELS: Partial<Record<AspectPreset, string>> = {
        portrait: 'sort.portrait',
        landscape: 'sort.landscape'
    };

    function patchProperties(patch: Partial<PropertyFilter>) {
        onPropertyFilterChange?.({ ...propertyFilter, ...patch });
    }

    function toggleAspect(preset: AspectPreset) {
        const next = new SvelteSet(propertyFilter.aspects);
        if (next.has(preset)) next.delete(preset);
        else next.add(preset);
        patchProperties({ aspects: next });
    }

    function sizeInvalid(text: string): boolean {
        return Number.isNaN(parseByteSize(text));
    }
</script>

{#snippet orderToggle(
    order: SortOrder,
    onchange: (next: SortOrder) => void,
    name: string,
    ascLabel: string,
    descLabel: string
)}
    <button
        type="button"
        class="order-toggle"
        class:asc={order === 'asc'}
        class:desc={order === 'desc'}
        title="{name}: {order === 'asc' ? ascLabel : descLabel}"
        aria-label="{name}: {order === 'asc' ? ascLabel : descLabel}"
        onclick={() => onchange(order === 'asc' ? 'desc' : 'asc')}
    >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path class="up" d="M8 1.5 11.8 6.4 4.2 6.4Z" />
            <path class="down" d="M8 14.5 4.2 9.6 11.8 9.6Z" />
        </svg>
    </button>
{/snippet}

<div class="sort-menu-backdrop" role="none" onclick={onClose} oncontextmenu={onClose}></div>
<div class="sort-menu">
    <div class="sort-menu-section">
        <div class="sort-menu-label">{$t('sort.sortBy')}</div>
        <div class="sort-menu-row">
            <ToggleGroup
                value={sortBy}
                onchange={onSortByChange}
                label={$t('sort.sortBy')}
                variant="plain"
                wrap
            >
                <ToggleOption value="name">{$t('sort.byName')}</ToggleOption>
                <ToggleOption value="date">{$t('sort.byDate')}</ToggleOption>
                <ToggleOption value="created">{$t('sort.byDateCreated')}</ToggleOption>
                <ToggleOption
                    value="taken"
                    disabled={contentUnread}
                    title={contentUnread ? $t('sort.unavailableInArchive') : undefined}
                >
                    {$t('sort.byDateTaken')}
                </ToggleOption>
                <ToggleOption value="type">{$t('sort.byType')}</ToggleOption>
                <ToggleOption value="size">{$t('sort.bySize')}</ToggleOption>
                {#if showRatings}
                    <ToggleOption value="rating">{$t('sort.byRating')}</ToggleOption>
                {/if}
            </ToggleGroup>
            {@render orderToggle(
                sortOrder,
                onSortOrderChange,
                $t('sort.order'),
                $t('sort.ascending'),
                $t('sort.descending')
            )}
        </div>
    </div>

    <div class="sort-menu-divider"></div>

    <div class="sort-menu-section">
        <div class="sort-menu-label">{$t('sort.grouping')}</div>
        <div class="sort-menu-row">
            <ToggleGroup
                value={groupBy}
                onchange={onGroupByChange}
                label={$t('sort.grouping')}
                variant="plain"
                wrap
            >
                <ToggleOption value="none">{$t('sort.groupNone')}</ToggleOption>
                <ToggleOption value="name">{$t('sort.byName')}</ToggleOption>
                <ToggleOption value="date">{$t('sort.byDate')}</ToggleOption>
                <ToggleOption value="type">{$t('sort.byType')}</ToggleOption>
                <ToggleOption value="size">{$t('sort.bySize')}</ToggleOption>
            </ToggleGroup>
            {#if groupBy !== 'none'}
                {@render orderToggle(
                    groupOrder,
                    onGroupOrderChange,
                    $t('sort.groupOrder'),
                    groupBy === 'date' ? $t('sort.oldestFirst') : $t('sort.ascending'),
                    groupBy === 'date' ? $t('sort.newestFirst') : $t('sort.descending')
                )}
            {/if}
        </div>
    </div>

    {#if onRatingsChange && showRatings}
        <div class="sort-menu-divider"></div>

        <div class="sort-menu-section">
            <div class="sort-menu-label">
                {$t('sort.filterByRating')}
                <span class="sort-hint">{$t('sort.multiSelectHint')}</span>
            </div>
            <div class="sort-menu-row" role="group" aria-label={$t('sort.filterByRating')}>
                <ToggleOption
                    active={ratings.size === 0}
                    onclick={() => onRatingsChange(new Set())}
                >
                    {$t('sort.all')}
                </ToggleOption>
                {#each RATINGS as star (star)}
                    <ToggleOption
                        icon
                        active={ratings.has(star)}
                        title={$t('marks.ratingValue', { values: { count: star } })}
                        onclick={(e) => pickRating(star, e)}
                    >
                        <svg
                            class="filter-star"
                            class:filled={ratings.has(star)}
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                        >
                            <path
                                d="M12 2.5l2.9 5.9 6.6.9-4.8 4.6 1.2 6.5L12 17.3 6.1 20.4l1.2-6.5L2.5 9.3l6.6-.9z"
                            />
                        </svg>
                    </ToggleOption>
                {/each}
            </div>
        </div>
    {/if}

    {#if onLabelsChange && showLabels}
        <div class="sort-menu-divider"></div>

        <div class="sort-menu-section">
            <div class="sort-menu-label">{$t('sort.filterByLabel')}</div>
            <div class="sort-menu-row" role="group" aria-label={$t('sort.filterByLabel')}>
                <ToggleOption active={labels.size === 0} onclick={() => onLabelsChange(new Set())}>
                    {$t('sort.all')}
                </ToggleOption>
                {#each MARK_LABELS as color (color)}
                    <ToggleOption
                        icon
                        active={labels.has(color)}
                        title={$t(`marks.labels.${color.toLowerCase()}`)}
                        onclick={() => toggleLabel(color)}
                    >
                        <span
                            class="filter-label {color.toLowerCase()}"
                            class:selected={labels.has(color)}
                        ></span>
                    </ToggleOption>
                {/each}
            </div>
        </div>
    {/if}

    {#if onPropertyFilterChange}
        <div class="sort-menu-divider"></div>

        <div class="sort-menu-section">
            <div class="sort-menu-label">
                {$t('sort.filterByAspect')}
                <span class="sort-hint">
                    {contentUnread ? $t('sort.unavailableInArchive') : $t('sort.aspectHint')}
                </span>
            </div>
            <div class="sort-menu-row" role="group" aria-label={$t('sort.filterByAspect')}>
                <ToggleOption
                    active={propertyFilter.aspects.size === 0}
                    disabled={contentUnread}
                    onclick={() => patchProperties({ aspects: new Set() })}
                >
                    {$t('sort.all')}
                </ToggleOption>
                {#each ASPECT_PRESETS as preset (preset)}
                    {@const labelKey = ASPECT_LABELS[preset]}
                    <ToggleOption
                        active={propertyFilter.aspects.has(preset)}
                        disabled={contentUnread}
                        onclick={() => toggleAspect(preset)}
                    >
                        {labelKey ? $t(labelKey) : preset}
                    </ToggleOption>
                {/each}
            </div>
        </div>

        <div class="sort-menu-divider"></div>

        <div class="sort-menu-section">
            <div class="sort-menu-label">
                {$t('sort.filterBySize')} <span class="sort-hint">{$t('sort.sizeHint')}</span>
            </div>
            <div class="range-row">
                <input
                    class="range-input underline-field"
                    type="text"
                    spellcheck="false"
                    value={propertyFilter.minSize}
                    placeholder={$t('sort.sizeFromPlaceholder')}
                    aria-label={$t('sort.sizeFrom')}
                    aria-invalid={sizeInvalid(propertyFilter.minSize)}
                    oninput={(e) => patchProperties({ minSize: e.currentTarget.value })}
                />
                <span class="range-dash">—</span>
                <input
                    class="range-input underline-field"
                    type="text"
                    spellcheck="false"
                    value={propertyFilter.maxSize}
                    placeholder={$t('sort.sizeToPlaceholder')}
                    aria-label={$t('sort.sizeTo')}
                    aria-invalid={sizeInvalid(propertyFilter.maxSize)}
                    oninput={(e) => patchProperties({ maxSize: e.currentTarget.value })}
                />
            </div>
        </div>

        <div class="sort-menu-divider"></div>

        <div class="sort-menu-section">
            <div class="sort-menu-label">
                {$t('sort.filterByDate')}
                <span class="sort-hint">
                    {contentUnread ? $t('sort.unavailableInArchive') : $t('sort.dateHint')}
                </span>
            </div>
            <div class="range-row">
                <input
                    class="range-input underline-field"
                    type="date"
                    value={propertyFilter.takenFrom}
                    disabled={contentUnread}
                    aria-label={$t('sort.dateFrom')}
                    title={$t('sort.dateFrom')}
                    onchange={(e) => patchProperties({ takenFrom: e.currentTarget.value })}
                />
                <span class="range-dash">—</span>
                <input
                    class="range-input underline-field"
                    type="date"
                    value={propertyFilter.takenTo}
                    disabled={contentUnread}
                    aria-label={$t('sort.dateTo')}
                    title={$t('sort.dateTo')}
                    onchange={(e) => patchProperties({ takenTo: e.currentTarget.value })}
                />
            </div>
        </div>
    {/if}

    {#if onTypeFilterChange}
        <div class="sort-menu-divider"></div>

        <div class="sort-menu-section">
            <div class="sort-menu-label">
                {$t('sort.filterByType')} <span class="sort-hint">{$t('sort.typeHint')}</span>
            </div>
            <div class="type-grid">
                {#each TYPE_FILTERS as type (type)}
                    <ToggleOption
                        active={isTypeActive(type)}
                        excluded={isTypeExcluded(type)}
                        onclick={(e) => handleTypeFilterClick(type, e)}
                    >
                        {$t(TYPE_LABELS[type])}
                    </ToggleOption>
                {/each}
            </div>
        </div>
    {/if}
</div>

<style>
    .sort-menu-backdrop {
        position: fixed;
        inset: 0;
        z-index: var(--z-sidebar);
    }

    .sort-menu {
        --toggle-bg-hover: var(--bg-tertiary);
        --toggle-min-width: 52px;

        position: absolute;
        left: 16px;
        bottom: 60px;
        /* Fixed width, or the widest row would determine it. */
        width: 380px;
        max-height: calc(100vh - 80px);
        overflow-y: auto;
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(12px);
        border-radius: var(--radius-lg);
        border: 1px solid var(--fullscreen-panel-border);
        z-index: var(--z-sort-menu);
        box-shadow: var(--shadow-md);
        padding: var(--space-sm) 0;
        animation: fadeInUp 0.15s ease;
    }

    @keyframes fadeInUp {
        from {
            opacity: 0;
            transform: translateY(8px);
        }
        to {
            opacity: 1;
            transform: translateY(0);
        }
    }

    .sort-menu-section {
        padding: var(--space-2xs) var(--space-md);
    }

    .sort-menu-label {
        font-size: var(--font-xs);
        text-transform: uppercase;
        letter-spacing: 0.5px;
        color: var(--text-muted);
        padding: var(--space-2xs) var(--space-2xs) var(--space-sm);
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-sm);
    }

    .sort-hint {
        font-size: var(--font-2xs);
        text-transform: none;
        letter-spacing: normal;
        opacity: 0.6;
    }

    .sort-menu-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-2xs);
    }

    .sort-menu-row :global(.toggle-group) {
        flex: 1;
        min-width: 0;
    }

    .order-toggle {
        display: flex;
        flex-shrink: 0;
        padding: var(--space-2xs);
        border: none;
        border-radius: var(--radius-md);
        background: transparent;
        color: var(--text-secondary);
        cursor: pointer;
        transition: background-color var(--duration-base);
    }

    .order-toggle:hover {
        background: var(--bg-tertiary);
    }

    .order-toggle svg {
        display: block;
        fill: currentColor;
    }

    .order-toggle path {
        opacity: 0.3;
        transition:
            opacity var(--duration-base),
            fill var(--duration-base);
    }

    .order-toggle.asc .up,
    .order-toggle.desc .down {
        opacity: 1;
        fill: var(--accent);
    }

    .filter-star {
        display: block;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.6;
        stroke-linejoin: round;
    }

    .filter-star.filled {
        fill: currentColor;
    }

    .filter-label {
        display: block;
        width: 14px;
        height: 14px;
        border: 1px solid var(--border);
        border-radius: 50%;
        background: var(--label-color);
        opacity: 0.45;
        transition: opacity var(--duration-base);
    }

    .filter-label.selected {
        opacity: 1;
        box-shadow: 0 0 0 2px var(--accent);
    }

    .filter-label.red {
        --label-color: var(--label-red);
    }
    .filter-label.yellow {
        --label-color: var(--label-yellow);
    }
    .filter-label.green {
        --label-color: var(--label-green);
    }
    .filter-label.blue {
        --label-color: var(--label-blue);
    }
    .filter-label.purple {
        --label-color: var(--label-purple);
    }

    .type-grid {
        display: grid;
        grid-template-columns: repeat(5, 1fr);
        gap: var(--space-2xs);
    }

    /* At the shared option font size the "Other" label does not fit in the column. */
    .type-grid :global(.toggle-option) {
        min-width: 0;
        padding: var(--space-xs) var(--space-2xs);
        font-size: var(--font-sm);
    }

    .range-row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
    }

    .range-input {
        flex: 1;
        min-width: 0;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--text-primary);
        font-size: var(--font-sm);
    }

    .range-input:disabled {
        opacity: 0.4;
    }

    .range-input[aria-invalid='true'] {
        --underline-focus: var(--danger);

        box-shadow: inset 0 -2px 0 var(--danger);
    }

    .range-dash {
        color: var(--text-muted);
    }

    .sort-menu-divider {
        height: 1px;
        background: var(--border);
        margin: var(--space-sm) 0;
    }
</style>
