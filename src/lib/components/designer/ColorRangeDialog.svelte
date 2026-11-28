<script lang="ts">
    import {
        Button,
        Icon,
        Modal,
        Select,
        Slider,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { hexToRgb } from '#lib/utils.js';
    import {
        COLOR_RANGE_PRESETS,
        FUZZINESS_MAX,
        colorRangeCoverage,
        pickFor,
        sampleColor,
        withSample,
        type ColorRangeOptions,
        type ColorRangePick,
        type ColorRangeSource,
        type ColorRangeTarget,
        type Rgb
    } from './colorRange';

    interface Props {
        /** Where the result goes; `null` when the dialog is closed. */
        target: ColorRangeTarget | null;
        /** Downscaled copy of the colour source, captured once per open. */
        pixels: (maxSide: number) => ImageData | null;
        /** Document sample under a window point; `null` when the point is not over the canvas. */
        sampleAt: (clientX: number, clientY: number) => Rgb | null;
        /** Initial sample, as in Photoshop: the foreground colour. */
        foreground: string;
        onapply: (options: ColorRangeOptions, target: ColorRangeTarget) => void;
        onclose: () => void;
    }

    let { target, pixels, sampleAt, foreground, onapply, onclose }: Props = $props();

    const PREVIEW_SIDE = 256;
    const DEFAULT_FUZZINESS = 40;

    let preview = $state.raw<ImageData | null>(null);
    let source = $state<ColorRangeSource>('sampled');
    let samples = $state.raw<readonly Rgb[]>([]);
    let excluded = $state.raw<readonly Rgb[]>([]);
    let fuzziness = $state(DEFAULT_FUZZINESS);
    let invert = $state(false);
    let pick = $state<ColorRangePick>('sample');
    let showImage = $state(false);
    let canvas: HTMLCanvasElement | undefined = $state();

    $effect(() => {
        if (!target) return;
        preview = pixels(PREVIEW_SIDE);
        samples = [hexToRgb(foreground)];
        excluded = [];
        source = 'sampled';
        pick = 'sample';
        showImage = false;
    });

    const options = $derived<ColorRangeOptions>({ source, samples, excluded, fuzziness, invert });

    const sourceOptions = $derived<{ value: ColorRangeSource; label: string }[]>([
        { value: 'sampled', label: $t('designer.colorRange.sampled') },
        ...COLOR_RANGE_PRESETS.map((preset) => ({
            value: preset,
            label: $t(`designer.colorRange.presets.${preset}`)
        }))
    ]);

    $effect(() => {
        const ctx = canvas?.getContext('2d');
        const image = preview;
        if (!ctx || !canvas || !image) return;
        canvas.width = image.width;
        canvas.height = image.height;
        if (showImage) {
            ctx.putImageData(image, 0, 0);
            return;
        }
        const coverage = colorRangeCoverage(image.data, options);
        const gray = ctx.createImageData(image.width, image.height);
        for (let i = 0; i < coverage.length; i++) {
            gray.data.fill(coverage[i], i * 4, i * 4 + 3);
            gray.data[i * 4 + 3] = 255;
        }
        ctx.putImageData(gray, 0, 0);
    });

    function take(color: Rgb, event: MouseEvent) {
        const next = withSample({ samples, excluded }, color, pickFor(event, pick));
        source = 'sampled';
        samples = next.samples;
        excluded = next.excluded;
    }

    /** A keyboard-triggered click carries no point, so it samples nothing. */
    function pickAt(event: MouseEvent) {
        const image = preview;
        if (!image || !canvas || event.detail === 0) return;
        const box = canvas.getBoundingClientRect();
        const x = ((event.clientX - box.left) / box.width) * image.width;
        const y = ((event.clientY - box.top) / box.height) * image.height;
        const color = sampleColor(image.data, image.width, image.height, x, y, 1);
        if (color) take(color, event);
    }

    function pickFromDocument(event: MouseEvent) {
        const color = sampleAt(event.clientX, event.clientY);
        if (color) take(color, event);
    }

    function apply() {
        if (!target) return;
        onapply(options, target);
        onclose();
    }
</script>

<Modal
    open={target !== null}
    title={target === 'mask'
        ? $t('designer.colorRange.titleMask')
        : $t('designer.colorRange.title')}
    icon={target === 'mask' ? 'mask' : 'toolEyedropper'}
    pickThrough={pickFromDocument}
    {onclose}
>
    <div class="range-form">
        <div class="row">
            <span class="row-label">{$t('designer.colorRange.source')}</span>
            <Select
                value={source}
                options={sourceOptions}
                label={$t('designer.colorRange.source')}
                onchange={(value) => (source = value)}
                class="row-control"
            />
        </div>

        <Slider
            value={fuzziness}
            min={0}
            max={FUZZINESS_MAX}
            label={$t('designer.colorRange.fuzziness')}
            onchange={(value) => (fuzziness = value)}
        />

        <div class="row">
            <ToggleGroup
                value={pick}
                onchange={(next) => (pick = next)}
                label={$t('designer.colorRange.pick')}
            >
                <ToggleOption value="sample" title={$t('designer.colorRange.pickSample')}>
                    <Icon name="toolEyedropper" size={14} strokeWidth={1.5} />
                </ToggleOption>
                <ToggleOption value="add" title={$t('designer.colorRange.pickAdd')}>
                    <Icon name="plus" size={14} strokeWidth={1.5} />
                </ToggleOption>
                <ToggleOption value="subtract" title={$t('designer.colorRange.pickSubtract')}>
                    <Icon name="minus" size={14} strokeWidth={1.5} />
                </ToggleOption>
            </ToggleGroup>
            <ToggleGroup
                value={showImage}
                onchange={(next) => (showImage = next)}
                label={$t('designer.colorRange.view')}
            >
                <ToggleOption value={false}>{$t('designer.colorRange.viewMask')}</ToggleOption>
                <ToggleOption value={true}>{$t('designer.colorRange.viewImage')}</ToggleOption>
            </ToggleGroup>
        </div>

        <button
            type="button"
            class="preview"
            aria-label={$t('designer.colorRange.preview')}
            onclick={pickAt}
        >
            <canvas bind:this={canvas}></canvas>
        </button>
        <p class="hint">{$t('designer.colorRange.hint')}</p>

        <label class="check">
            <input
                type="checkbox"
                checked={invert}
                onchange={(e) => (invert = e.currentTarget.checked)}
            />
            <span>{$t('designer.colorRange.invert')}</span>
        </label>
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={onclose}>{$t('common.cancel')}</Button>
        <Button variant="primary" icon="check" disabled={!preview} onclick={apply}>
            {$t('designer.adjustments.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .range-form {
        --select-border: transparent;
        --select-border-hover: transparent;
        --select-bg: transparent;
        --select-bg-hover: var(--bg-tertiary);

        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        min-width: 320px;
    }

    .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
    }

    .row-label {
        flex: 0 0 auto;
        min-width: 120px;
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .row :global(.row-control) {
        flex: 1;
    }

    .preview {
        align-self: center;
        display: flex;
        padding: 0;
        background: none;
        border: none;
        border-radius: var(--radius-sm);
        overflow: hidden;
        cursor: crosshair;
    }

    .preview:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
    }

    .preview canvas {
        max-width: 256px;
        max-height: 256px;
    }

    .check {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        font-size: var(--font-md);
        color: var(--text-secondary);
        cursor: pointer;
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
        line-height: 1.5;
    }
</style>
