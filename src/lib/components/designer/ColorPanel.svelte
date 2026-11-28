<script lang="ts">
    import {
        HsvPicker,
        Icon,
        IconButton,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import ColorFields from './ColorFields.svelte';
    let editingColor = $state<'foreground' | 'background'>('foreground');
    let hue = $state<number | null>(null);

    const currentColor = $derived(
        editingColor === 'foreground'
            ? designerStore.state.foregroundColor
            : designerStore.state.backgroundColor
    );

    function previewColor(hex: string) {
        if (editingColor === 'foreground') designerStore.setForegroundColor(hex);
        else designerStore.setBackgroundColor(hex);
    }

    /** Only the final colour becomes recent; `previewColor` fires on every move. */
    function applyColor(hex: string) {
        previewColor(hex);
        designerStore.addRecentColor(hex);
    }

    function switchTarget(target: 'foreground' | 'background') {
        editingColor = target;
        hue = null;
    }
</script>

{#snippet target(value: 'foreground' | 'background', color: string)}
    <ToggleOption {value} class="color-target">
        <span class="color-tile" style:background-color={color}></span>
        <span class="color-target-text">
            <span class="color-target-name">{$t(`designer.colors.${value}`)}</span>
            <span class="color-target-hex">{color.toUpperCase()}</span>
        </span>
    </ToggleOption>
{/snippet}

<div class="color-panel">
    <div class="color-target-switch">
        <ToggleGroup
            value={editingColor}
            onchange={switchTarget}
            label={$t('designer.tabs.color')}
            variant="bare"
        >
            {@render target('foreground', designerStore.state.foregroundColor)}
            {@render target('background', designerStore.state.backgroundColor)}
        </ToggleGroup>
        <IconButton
            size={24}
            title={$t('designer.colors.swap')}
            onclick={() => {
                designerStore.swapColors();
                hue = null;
            }}
        >
            <Icon name="swapColors" size={13} strokeWidth={1.75} />
        </IconButton>
    </div>

    <HsvPicker
        value={currentColor}
        bind:hue
        areaLabel={$t('designer.colorPicker.saturationValue')}
        hueLabel={$t('designer.colorPicker.hue')}
        onchange={previewColor}
        oncommit={(hex) => designerStore.addRecentColor(hex)}
    />

    <ColorFields
        value={currentColor}
        bind:hue
        onchange={previewColor}
        oncommit={(hex) => designerStore.addRecentColor(hex)}
    />

    {#if designerStore.state.recentColors.length > 0}
        <div class="recent-colors">
            <span class="section-label">{$t('designer.colorPicker.recent')}</span>
            <div class="color-grid">
                {#each designerStore.state.recentColors as color (color)}
                    <button
                        class="color-cell"
                        style:background-color={color}
                        onclick={() => applyColor(color)}
                        title={color}
                        aria-label={color}
                    ></button>
                {/each}
            </div>
        </div>
    {/if}
</div>

<style>
    .color-panel {
        padding: var(--space-sm);
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .color-target-switch {
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
        --icon-btn-fg: var(--on-dark-idle);
        --icon-btn-fg-hover: var(--on-dark);
        --icon-btn-bg-hover: var(--on-dark-fill);
    }

    .color-panel :global(.color-target) {
        flex: 1;
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        min-width: 0;
        padding: var(--space-2xs);
        background: transparent;
        border: none;
        border-radius: var(--radius-md);
        color: var(--on-dark-idle);
        font-family: inherit;
        text-align: left;
        cursor: pointer;
        transition:
            background-color var(--duration-fast),
            color var(--duration-fast);
    }

    .color-panel :global(.color-target:hover) {
        background: var(--on-dark-fill);
        color: var(--on-dark-secondary);
    }

    .color-panel :global(.color-target.active) {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark);
    }

    .color-panel :global(.color-target:focus-visible) {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    /* The ring keeps a tile matching the panel background visible. */
    .color-tile {
        flex-shrink: 0;
        width: 22px;
        height: 22px;
        border-radius: var(--radius-sm);
        box-shadow: inset 0 0 0 1px var(--on-dark-border-soft);
        scale: 0.82;
        transition: scale var(--duration-fast);
    }

    :global(.color-target.active) .color-tile {
        scale: 1;
    }

    .color-target-text {
        display: flex;
        flex-direction: column;
        min-width: 0;
        line-height: 1.2;
    }

    .color-target-name {
        overflow: hidden;
        font-size: var(--font-2xs);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .color-target-hex {
        color: var(--on-dark-muted);
        font-size: var(--font-3xs);
        font-variant-numeric: tabular-nums;
    }

    .recent-colors {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .section-label {
        font-size: var(--font-3xs);
        color: var(--on-dark-muted);
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .color-grid {
        display: grid;
        grid-template-columns: repeat(8, 1fr);
        gap: var(--space-3xs);
    }

    .color-cell {
        aspect-ratio: 1;
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-sm);
        cursor: pointer;
        padding: 0;
        transition:
            border-color var(--duration-fast),
            transform var(--duration-fast);
    }

    .color-cell:hover {
        border-color: var(--on-dark-border-bright);
        transform: scale(1.1);
        z-index: 1;
    }
</style>
