<script lang="ts">
    import {
        Button,
        Modal,
        NumberField,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { untrack } from 'svelte';
    import {
        TIMELAPSE_FORMATS,
        TIMELAPSE_LIMITS,
        clampTimelapseValue,
        timelapseDelays,
        timelapseSize,
        timelapseSteps,
        type TimelapseFormat,
        type TimelapseOptions,
        type TimelapsePhase
    } from './timelapse';

    interface Props {
        open?: boolean;
        /** Options of the previous recording; a repeat usually uses the same ones. */
        options: TimelapseOptions;
        /** `null` while idle, otherwise the dialog stays open and shows progress. */
        phase?: TimelapsePhase | null;
        /** Fraction of frames recorded, from 0 to 1. */
        progress?: number;
        onrecord: (options: TimelapseOptions) => void;
        oncancel: () => void;
    }

    let {
        open = $bindable(false),
        options,
        phase = null,
        progress,
        onrecord,
        oncancel
    }: Props = $props();

    const uid = $props.id();

    type NumericKey = keyof typeof TIMELAPSE_LIMITS;
    const NUMERIC_KEYS: NumericKey[] = ['longSide', 'fps', 'holdSeconds', 'maxFrames'];

    let format = $state<TimelapseFormat>('gif');
    let skipIdle = $state(true);
    let inputs = $state<Record<NumericKey, string>>({
        longSide: '',
        fps: '',
        holdSeconds: '',
        maxFrames: ''
    });

    const FORMAT_LABELS: Record<TimelapseFormat, string> = { gif: 'GIF', apng: 'APNG' };

    $effect(() => {
        if (!open) return;
        untrack(() => {
            format = options.format;
            skipIdle = options.skipIdle;
            for (const key of NUMERIC_KEYS) inputs[key] = String(options[key]);
        });
    });

    const chosen = $derived.by((): TimelapseOptions | null => {
        const longSide = clampTimelapseValue('longSide', inputs.longSide);
        const fps = clampTimelapseValue('fps', inputs.fps);
        const holdSeconds = clampTimelapseValue('holdSeconds', inputs.holdSeconds);
        const maxFrames = clampTimelapseValue('maxFrames', inputs.maxFrames);
        if (longSide === null || fps === null || holdSeconds === null || maxFrames === null) {
            return null;
        }
        return { format, longSide, fps, holdSeconds, skipIdle, maxFrames };
    });

    const steps = $derived(
        chosen
            ? timelapseSteps(designerStore.state.history, designerStore.state.historyIndex, chosen)
            : []
    );
    const stepCount = $derived(designerStore.state.historyIndex + 1);
    const size = $derived(
        chosen
            ? timelapseSize(
                  designerStore.state.canvasWidth,
                  designerStore.state.canvasHeight,
                  chosen.longSide
              )
            : null
    );
    const seconds = $derived(
        chosen
            ? timelapseDelays(steps.length, chosen).reduce((sum, delay) => sum + delay, 0) / 1000
            : 0
    );
    const secondsText = $derived(
        new Intl.NumberFormat($locale ?? undefined, { maximumFractionDigits: 1 }).format(seconds)
    );
    const ready = $derived(chosen !== null && steps.length > 1);
    const busyLabel = $derived.by(() => {
        if (phase === 'recording') return $t('designer.timelapse.working');
        if (phase === 'publishing') return $t('designer.timelapse.publishing');
        return undefined;
    });

    function submit() {
        if (chosen && ready) onrecord(chosen);
    }
</script>

<Modal
    bind:open
    title={$t('designer.timelapse.title')}
    icon="history"
    busy={phase !== null}
    {busyLabel}
    busyProgress={progress}
>
    {#snippet busyAction()}
        {#if phase === 'recording'}
            <Button onclick={oncancel}>{$t('common.cancel')}</Button>
        {/if}
    {/snippet}

    <div class="timelapse-form">
        <p class="hint">{$t('designer.timelapse.hint')}</p>

        <div class="row">
            <span class="row-label">{$t('designer.timelapse.format')}</span>
            <ToggleGroup
                value={format}
                onchange={(value) => (format = value)}
                label={$t('designer.timelapse.format')}
            >
                {#each TIMELAPSE_FORMATS as option (option)}
                    <ToggleOption value={option}>{FORMAT_LABELS[option]}</ToggleOption>
                {/each}
            </ToggleGroup>
        </div>

        <NumberField
            label={$t('designer.timelapse.longSide')}
            value={inputs.longSide}
            min={TIMELAPSE_LIMITS.longSide.min}
            max={TIMELAPSE_LIMITS.longSide.max}
            onchange={(value) => (inputs.longSide = value)}
        />
        <NumberField
            label={$t('designer.timelapse.fps')}
            value={inputs.fps}
            min={TIMELAPSE_LIMITS.fps.min}
            max={TIMELAPSE_LIMITS.fps.max}
            onchange={(value) => (inputs.fps = value)}
        />
        <NumberField
            label={$t('designer.timelapse.hold')}
            value={inputs.holdSeconds}
            min={TIMELAPSE_LIMITS.holdSeconds.min}
            max={TIMELAPSE_LIMITS.holdSeconds.max}
            step={0.5}
            onchange={(value) => (inputs.holdSeconds = value)}
        />
        <NumberField
            label={$t('designer.timelapse.maxFrames')}
            value={inputs.maxFrames}
            min={TIMELAPSE_LIMITS.maxFrames.min}
            max={TIMELAPSE_LIMITS.maxFrames.max}
            onchange={(value) => (inputs.maxFrames = value)}
        />

        <label class="checkbox-row" for="{uid}-skip">
            <input id="{uid}-skip" type="checkbox" bind:checked={skipIdle} />
            <span>{$t('designer.timelapse.skipIdle')}</span>
        </label>

        {#if chosen && steps.length <= 1}
            <p class="hint">{$t('designer.timelapse.empty')}</p>
        {/if}

        <dl class="summary">
            <dt>{$t('designer.timelapse.size')}</dt>
            <dd>
                {size
                    ? $t('designer.export.pixels', {
                          values: { width: size.width, height: size.height }
                      })
                    : $t('designer.timelapse.invalid')}
            </dd>
            <dt>{$t('designer.timelapse.frames')}</dt>
            <dd>
                {chosen
                    ? $t('designer.timelapse.frameCount', {
                          values: { frames: steps.length, steps: stepCount }
                      })
                    : '—'}
            </dd>
            <dt>{$t('designer.timelapse.duration')}</dt>
            <dd>
                {chosen
                    ? $t('designer.timelapse.seconds', { values: { seconds: secondsText } })
                    : '—'}
            </dd>
        </dl>
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="saveAs" disabled={!ready} onclick={submit}>
            {$t('designer.timelapse.submit')}
        </Button>
    {/snippet}
</Modal>

<style>
    .timelapse-form {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 340px;
        max-width: 420px;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
    }

    .row-label {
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

    .summary {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: var(--space-2xs) var(--space-md);
        margin: 0;
        font-size: var(--font-sm);
    }

    .summary dt {
        color: var(--text-secondary);
    }

    .summary dd {
        margin: 0;
        color: var(--text-primary);
        font-variant-numeric: tabular-nums;
    }
</style>
