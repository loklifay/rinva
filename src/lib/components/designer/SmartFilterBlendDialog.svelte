<script lang="ts">
    import { Button, Modal, Slider } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { BlendMode, SmartFilter } from '#lib/types/designer.js';
    import MenuSelect from './MenuSelect.svelte';
    import { BLEND_MODES, modeOptions } from './blendModes';
    import { isCorrectionBlend } from './customBlend';

    interface Props {
        /** Filter whose blending is edited; `null` when the dialog is closed. */
        filter: SmartFilter | null;
        name: string;
        onchange: (patch: { blendMode?: BlendMode; opacity?: number }) => void;
        onaccept: () => void;
        oncancel: () => void;
    }

    let { filter, name, onchange, onaccept, oncancel }: Props = $props();

    /**
     * A filter applies to the result of the layers below, like an adjustment layer, so Dissolve
     * is the only per-pixel mode offered.
     */
    const options = $derived(
        modeOptions(
            BLEND_MODES.filter((mode) => isCorrectionBlend(mode.value)),
            $t
        )
    );
</script>

<Modal
    open={filter !== null}
    title={$t('designer.smart.blendTitle', { values: { name } })}
    icon="blendOptions"
    compact
    onclose={oncancel}
>
    {#if filter}
        <div class="blend-form">
            <MenuSelect
                value={filter.blendMode}
                {options}
                label={$t('layers.blend')}
                stretch
                onchange={(blendMode) => onchange({ blendMode })}
            />
            <Slider
                value={filter.opacity}
                min={0}
                max={100}
                label={$t('layers.opacity')}
                format={(value) => `${value} %`}
                onchange={(opacity) => onchange({ opacity })}
            />
        </div>
    {/if}

    {#snippet footer()}
        <Button icon="close" onclick={oncancel}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" onclick={onaccept}>{$t('layers.fx.ok')}</Button>
    {/snippet}
</Modal>

<style>
    .blend-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        min-width: 320px;
    }
</style>
