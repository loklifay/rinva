<script lang="ts">
    import { Button, Modal, NumberField, Slider } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { MAX_IMAGE_SIDE, isImageSide } from '#lib/limits.js';
    import { untrack } from 'svelte';
    import { rotatedCanvasSize } from './documentSize';

    interface Props {
        open?: boolean;
        width: number;
        height: number;
        /** Angle the dialog opens with (an action step). */
        initial?: { angle: number; smooth: boolean } | null;
        onapply: (options: { angle: number; smooth: boolean }) => void;
    }

    let { open = $bindable(false), width, height, initial = null, onapply }: Props = $props();

    const uid = $props.id();

    let angle = $state(0);
    let smooth = $state(true);

    $effect(() => {
        if (!open) return;
        const preset = untrack(() => initial);
        angle = preset ? Math.max(-360, Math.min(360, preset.angle)) : 0;
        smooth = preset?.smooth ?? true;
    });

    const result = $derived(rotatedCanvasSize(width, height, angle));
    const exact = $derived((((angle % 360) + 360) % 360) % 90 === 0);
    /** A quarter turn only swaps the sides, so it never outgrows the limit. */
    const tooLarge = $derived(!exact && !(isImageSide(result.width) && isImageSide(result.height)));
    const valid = $derived(angle !== 0 && !tooLarge);

    function setAngle(value: string) {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) angle = Math.max(-360, Math.min(360, parsed));
    }

    function apply() {
        if (!valid) return;
        onapply({ angle, smooth });
        open = false;
    }
</script>

<Modal bind:open title={$t('designer.rotate.title')} icon="rotateLeft" compact>
    <div class="rotate-form">
        <NumberField
            label={$t('designer.rotate.angle')}
            value={String(angle)}
            min={-360}
            max={360}
            step={0.1}
            onchange={setAngle}
        />

        <Slider
            value={angle}
            min={-180}
            max={180}
            step={1}
            label={$t('designer.rotate.angle')}
            onchange={(value) => (angle = value)}
        />

        <p class="current">
            {$t('designer.rotate.result', { values: result })}
            {#if tooLarge}
                <strong>{$t('resize.tooLarge', { values: { max: MAX_IMAGE_SIDE } })}</strong>
            {/if}
        </p>

        <!-- A multiple of 90° only permutes pixels, so there is nothing to smooth. -->
        <label class="checkbox-row" class:muted={exact} for="{uid}-smooth">
            <input id="{uid}-smooth" type="checkbox" bind:checked={smooth} disabled={exact} />
            <span>{$t('designer.imageSize.smooth')}</span>
        </label>

        <p class="hint">{$t('designer.rotate.hint')}</p>
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" disabled={!valid} onclick={apply}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .rotate-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 320px;
    }

    .current {
        margin: 0;
        font-size: var(--font-sm);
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

    .checkbox-row.muted {
        opacity: 0.5;
        cursor: default;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }
</style>
