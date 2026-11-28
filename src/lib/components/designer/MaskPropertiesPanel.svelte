<script lang="ts">
    import { Button, Icon, Slider } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { HistoryActionOptions, Layer } from '#lib/types/designer.js';
    import { whenIdle } from './designerCommands';
    import { MASK_DENSITY_MAX, maskDensity, maskFeather, type MaskOp } from './maskProperties';

    interface Props {
        layer: Layer;
        onMaskOp?: (op: MaskOp) => void;
        onHistory?: (action: string, options?: HistoryActionOptions) => void;
    }

    let { layer, onMaskOp, onHistory }: Props = $props();

    /** The feather slider range is shorter than the feather limit, for precision. */
    const FEATHER_SLIDER_MAX = 250;

    const density = $derived(maskDensity(layer));
    const feather = $derived(maskFeather(layer));

    function setDensity(value: number) {
        designerStore.setLayerMaskProperties(layer.id, { density: value });
        onHistory?.('maskProperties', { layerIds: [], merge: `maskDensity:${layer.id}` });
    }

    function setFeather(value: number) {
        designerStore.setLayerMaskProperties(layer.id, { feather: value });
        onHistory?.('maskProperties', { layerIds: [], merge: `maskFeather:${layer.id}` });
    }

    const toggleEnabled = whenIdle(() => {
        designerStore.toggleLayerMask(layer.id);
        onHistory?.('layerMask', { layerIds: [] });
    });
</script>

<section class="mask-properties" aria-label={$t('designer.maskProperties.title')}>
    <div class="title">
        <Icon name="mask" size={14} strokeWidth={1.5} />
        <span>{$t('designer.maskProperties.title')}</span>
    </div>

    <Slider
        value={density}
        min={0}
        max={MASK_DENSITY_MAX}
        label={$t('designer.maskProperties.density')}
        layout="inline"
        format={(value) => `${value}%`}
        onchange={setDensity}
    />
    <Slider
        value={Math.min(feather, FEATHER_SLIDER_MAX)}
        min={0}
        max={FEATHER_SLIDER_MAX}
        step={0.5}
        label={$t('designer.maskProperties.feather')}
        layout="inline"
        format={(value) => `${value} px`}
        onchange={setFeather}
    />

    <div class="actions">
        <Button size="sm" onclick={() => onMaskOp?.('select')}>
            <Icon name="selection" size={14} strokeWidth={1.5} />
            <span>{$t('designer.maskProperties.select')}</span>
        </Button>
        <Button size="sm" onclick={() => onMaskOp?.('colorRange')}>
            <Icon name="toolEyedropper" size={14} strokeWidth={1.5} />
            <span>{$t('designer.maskProperties.colorRange')}</span>
        </Button>
        <Button size="sm" onclick={() => onMaskOp?.('invert')}>
            <Icon name="invertColors" size={14} strokeWidth={1.5} />
            <span>{$t('designer.maskProperties.invert')}</span>
        </Button>
        <Button size="sm" disabled={!layer.canvas} onclick={() => onMaskOp?.('apply')}>
            <Icon name="check" size={14} strokeWidth={1.5} />
            <span>{$t('designer.maskProperties.apply')}</span>
        </Button>
        <Button size="sm" onclick={toggleEnabled}>
            <Icon name={layer.maskEnabled ? 'eyeOff' : 'eye'} size={14} strokeWidth={1.5} />
            <span>
                {layer.maskEnabled
                    ? $t('designer.maskProperties.disable')
                    : $t('designer.maskProperties.enable')}
            </span>
        </Button>
    </div>
</section>

<style>
    .mask-properties {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .title {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        color: var(--fullscreen-text);
    }

    .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-2xs);
    }
</style>
