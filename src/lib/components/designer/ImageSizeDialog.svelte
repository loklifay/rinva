<script lang="ts">
    import { Button, Modal, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { isImageSide } from '#lib/limits.js';
    import { untrack } from 'svelte';
    import DocumentSizeForm from './DocumentSizeForm.svelte';
    import { fieldPixels, type SizeUnit } from './documentSize';

    interface Props {
        open?: boolean;
        /** Current document size; percentages and proportions are computed from it. */
        width: number;
        height: number;
        /** Values the dialog opens with, from an action step. */
        initial?: { width: number; height: number; smooth: boolean } | null;
        onapply: (size: { width: number; height: number; smooth: boolean }) => void;
    }

    let { open = $bindable(false), width, height, initial = null, onapply }: Props = $props();

    const uid = $props.id();

    let unit = $state<SizeUnit>('px');
    let linked = $state(true);
    let smooth = $state(true);
    let widthInput = $state('');
    let heightInput = $state('');

    const ratio = $derived(height > 0 ? width / height : 1);

    $effect(() => {
        if (!open) return;
        const preset = untrack(() => initial);
        unit = 'px';
        linked = preset === null || preset.width * height === preset.height * width;
        smooth = preset?.smooth ?? true;
        widthInput = String(preset?.width ?? width);
        heightInput = String(preset?.height ?? height);
    });

    const nextWidth = $derived(fieldPixels(widthInput, width, unit));
    const nextHeight = $derived(fieldPixels(heightInput, height, unit));
    const valid = $derived(isImageSide(nextWidth) && isImageSide(nextHeight));
    const unchanged = $derived(nextWidth === width && nextHeight === height);

    function setUnit(next: SizeUnit) {
        if (next === unit) return;
        const currentWidth = nextWidth || width;
        const currentHeight = nextHeight || height;
        unit = next;
        if (next === 'px') {
            widthInput = String(currentWidth);
            heightInput = String(currentHeight);
        } else {
            widthInput = String(Math.round((currentWidth / width) * 1000) / 10);
            heightInput = String(Math.round((currentHeight / height) * 1000) / 10);
        }
    }

    function syncFromWidth(value: string) {
        widthInput = value;
        if (!linked) return;
        heightInput =
            unit === 'percent'
                ? value
                : String(Math.max(1, Math.round(fieldPixels(value, width) / ratio)));
    }

    function syncFromHeight(value: string) {
        heightInput = value;
        if (!linked) return;
        widthInput =
            unit === 'percent'
                ? value
                : String(Math.max(1, Math.round(fieldPixels(value, height) * ratio)));
    }

    function apply() {
        if (!valid || unchanged) return;
        onapply({ width: nextWidth, height: nextHeight, smooth });
        open = false;
    }
</script>

<Modal bind:open title={$t('designer.imageSize.title')} icon="resize">
    <DocumentSizeForm
        {width}
        {height}
        {widthInput}
        {heightInput}
        onwidth={syncFromWidth}
        onheight={syncFromHeight}
        hint={$t('designer.imageSize.smoothHint')}
    >
        <div class="units-row">
            <span class="units-label">{$t('designer.imageSize.units')}</span>
            <ToggleGroup value={unit} onchange={setUnit} label={$t('designer.imageSize.units')}>
                <ToggleOption value="px">{$t('designer.imageSize.pixels')}</ToggleOption>
                <ToggleOption value="percent">{$t('designer.imageSize.percent')}</ToggleOption>
            </ToggleGroup>
        </div>

        <label class="checkbox-row" for="{uid}-linked">
            <input id="{uid}-linked" type="checkbox" bind:checked={linked} />
            <span>{$t('resize.linkAspect')}</span>
        </label>

        <label class="checkbox-row" for="{uid}-smooth">
            <input id="{uid}-smooth" type="checkbox" bind:checked={smooth} />
            <span>{$t('designer.imageSize.smooth')}</span>
        </label>
    </DocumentSizeForm>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" disabled={!valid || unchanged} onclick={apply}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .units-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
    }

    .units-label {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .checkbox-row {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        color: var(--text-primary);
        cursor: pointer;
    }
</style>
