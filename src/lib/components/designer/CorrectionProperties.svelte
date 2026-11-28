<script lang="ts">
    import { Button, Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { HistoryActionOptions, Layer } from '#lib/types/designer.js';
    import CorrectionControls from './CorrectionControls.svelte';
    import MaskPropertiesPanel from './MaskPropertiesPanel.svelte';
    import type { ChannelHistograms } from './adjustments/auto';
    import { correctionLabelKey, type Correction } from './corrections';
    import { correctionIcon } from './designerMenus';
    import { whenIdle } from './designerCommands';
    import { toggleLayerMask } from './layerOps.svelte';
    import type { MaskOp } from './maskProperties';

    /** Properties of an adjustment layer, filter or fill; edits apply live with no Apply step. */
    interface Props {
        layer: Layer & { adjustment: Correction };
        view: 'settings' | 'mask';
        onchange: (correction: Correction) => void;
        onreset: () => void;
        histograms?: () => ChannelHistograms | null;
        onMaskOp?: (op: MaskOp) => void;
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
    }

    let {
        layer,
        view = $bindable(),
        onchange,
        onreset,
        histograms,
        onMaskOp,
        onHistory
    }: Props = $props();

    const correction = $derived(layer.adjustment);

    const addMask = whenIdle(() => {
        if (onHistory) toggleLayerMask(layer.id, onHistory);
    });
</script>

<section
    class="correction-properties"
    data-live-correction
    aria-label={$t(correctionLabelKey(correction.kind))}
>
    <header class="header">
        <Icon name={correctionIcon(correction)} size={16} strokeWidth={1.5} />
        <span class="title">{$t(correctionLabelKey(correction.kind))}</span>
        <div class="views" role="group" aria-label={$t('designer.properties.view')}>
            <IconButton
                size={24}
                active={view === 'settings'}
                title={$t('designer.properties.settings')}
                onclick={() => (view = 'settings')}
            >
                <Icon name="properties" size={14} strokeWidth={1.5} />
            </IconButton>
            <IconButton
                size={24}
                active={view === 'mask'}
                title={$t('designer.properties.mask')}
                onclick={() => (view = 'mask')}
            >
                <Icon name="mask" size={14} strokeWidth={1.5} />
            </IconButton>
        </div>
    </header>

    {#if view === 'mask'}
        {#if layer.mask}
            <MaskPropertiesPanel {layer} {onMaskOp} {onHistory} />
        {:else}
            <p class="hint">{$t('designer.properties.noMask')}</p>
            <div>
                <Button size="sm" onclick={addMask}>
                    <Icon name="mask" size={14} strokeWidth={1.5} />
                    <span>{$t('designer.properties.addMask')}</span>
                </Button>
            </div>
        {/if}
    {:else}
        {#key layer.id}
            <CorrectionControls {correction} {onchange} {histograms} picking />
        {/key}
        <footer class="footer">
            <IconButton
                size={24}
                title={$t('designer.properties.resetCorrection')}
                onclick={onreset}
            >
                <Icon name="reset" size={14} strokeWidth={1.5} />
            </IconButton>
        </footer>
    {/if}
</section>

<style>
    /* The panel is dark in every theme, so theme tokens are overridden with dark values. */
    .correction-properties {
        --text-primary: var(--on-dark-strong);
        --text-secondary: var(--on-dark-secondary);
        --text-muted: var(--on-dark-muted);
        --border: var(--on-dark-border);
        --border-strong: var(--on-dark-border-strong);
        --select-border: transparent;
        --select-border-hover: transparent;
        --select-bg: transparent;
        --select-bg-hover: var(--on-dark-fill-hover);
        --switch-label-size: var(--font-md);

        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .header {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding-bottom: var(--space-xs);
        border-bottom: 1px solid var(--on-dark-border-soft);
        color: var(--on-dark-strong);
    }

    .title {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .views {
        display: flex;
        gap: 1px;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--on-dark-secondary);
    }

    .footer {
        display: flex;
        justify-content: flex-end;
        padding-top: var(--space-xs);
        border-top: 1px solid var(--on-dark-border-soft);
    }
</style>
