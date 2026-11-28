<script lang="ts">
    import { Icon } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { ADJUSTMENT_KINDS, type AdjustmentKind } from './adjustments';
    import { ADJUSTMENT_SECTION_STARTS } from './adjustments/types';
    import { adjustmentIcon } from './designerMenus';

    interface Props {
        /** Creates an adjustment layer; its settings are edited in the Properties tab. */
        onAdd: (kind: AdjustmentKind) => void;
        onEffects: () => void;
    }

    let { onAdd, onEffects }: Props = $props();

    const hasSelection = $derived(designerStore.state.selection !== null);
</script>

<div class="adjustments-panel">
    <div class="panel-content">
        <ul class="adjustment-list">
            {#each ADJUSTMENT_KINDS as kind (kind)}
                <li class:section-start={ADJUSTMENT_SECTION_STARTS.includes(kind)}>
                    <button class="adjustment-item" onclick={() => onAdd(kind)}>
                        <Icon name={adjustmentIcon(kind)} size={14} strokeWidth={1.5} />
                        <span>{$t(`designer.adjustments.kind.${kind}`)}</span>
                    </button>
                </li>
            {/each}
            <li>
                <button class="adjustment-item" onclick={onEffects}>
                    <Icon name="effects" size={14} strokeWidth={1.5} />
                    <span>{$t('designer.effects.menu')}</span>
                </button>
            </li>
        </ul>

        <div class="selection-indicator">
            <Icon name={hasSelection ? 'selection' : 'layers'} size={14} />
            <span>
                {hasSelection
                    ? $t('designer.adjustments.layerMaskedBySelection')
                    : $t('designer.adjustments.layerOverActive')}
            </span>
        </div>
    </div>
</div>

<style>
    .adjustments-panel {
        display: flex;
        flex-direction: column;
        overflow: hidden;
    }

    .panel-content {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        padding: var(--space-sm);
    }

    .adjustment-list {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .section-start {
        margin-top: var(--space-3xs);
        padding-top: var(--space-3xs);
        border-top: 1px solid var(--fullscreen-panel-border);
    }

    .adjustment-item {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        width: 100%;
        padding: var(--space-2xs) var(--space-xs);
        background: none;
        border: none;
        border-radius: var(--radius-md);
        color: var(--fullscreen-text);
        font-size: var(--font-md);
        font-family: inherit;
        text-align: left;
        cursor: pointer;
        transition: background var(--duration-fast);
    }

    .adjustment-item:hover {
        background: var(--on-dark-fill);
    }

    .adjustment-item:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
    }

    .selection-indicator {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding-top: var(--space-xs);
        border-top: 1px solid var(--fullscreen-panel-border);
        font-size: var(--font-sm);
        color: var(--fullscreen-text-muted);
    }
</style>
