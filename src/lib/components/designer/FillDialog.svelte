<script lang="ts">
    import {
        Button,
        Icon,
        Modal,
        Select,
        Slider,
        Switch,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { FillColorAdaptation, FillRotationAdaptation } from '#lib/services/tauri/index.js';
    import { BLEND_MODES, modeOptions } from './blendModes';
    import { isCorrectionBlend } from './customBlend';
    import type { FillContents, FillOptions } from './fill';

    interface Props {
        open?: boolean;
        options: FillOptions;
        /** A fill is running; the dialog stays open and shows an indicator. */
        busy?: boolean;
        /** Progress from 0 to 1; without it only a spinner is shown. */
        progress?: number;
        onapply: (options: FillOptions) => void;
        oncancel?: () => void;
    }

    let {
        open = $bindable(false),
        options = $bindable(),
        busy = false,
        progress,
        onapply,
        oncancel
    }: Props = $props();

    const uid = $props.id();

    const contentsOptions: { value: FillContents; label: string }[] = $derived([
        { value: 'foreground', label: $t('designer.fill.foreground') },
        { value: 'background', label: $t('designer.fill.background') },
        { value: 'contentAware', label: $t('designer.fill.contentAware') },
        { value: 'color', label: $t('designer.fill.customColor') },
        { value: 'black', label: $t('designer.fill.black') },
        { value: 'gray', label: $t('designer.fill.gray') },
        { value: 'white', label: $t('designer.fill.white') }
    ]);

    /** The fill is composited like a stroke, so Dissolve is the only per-pixel mode. */
    const blendOptions = $derived(
        modeOptions(
            BLEND_MODES.filter((mode) => isCorrectionBlend(mode.value)),
            $t
        )
    );

    const adaptationOptions: { value: FillColorAdaptation; label: string }[] = $derived([
        { value: 'none', label: $t('designer.fill.adaptationNone') },
        { value: 'default', label: $t('designer.fill.adaptationDefault') },
        { value: 'high', label: $t('designer.fill.adaptationHigh') },
        { value: 'veryHigh', label: $t('designer.fill.adaptationVeryHigh') }
    ]);

    const rotationOptions: { value: FillRotationAdaptation; label: string }[] = $derived([
        { value: 'none', label: $t('designer.fill.rotationNone') },
        { value: 'low', label: $t('designer.fill.rotationLow') },
        { value: 'medium', label: $t('designer.fill.rotationMedium') },
        { value: 'high', label: $t('designer.fill.rotationHigh') },
        { value: 'full', label: $t('designer.fill.rotationFull') }
    ]);

    const colorFill = $derived(options.contents !== 'contentAware');

    const hasRegion = $derived(designerStore.getSamplingArea() !== null);

    const samplingHint = $derived.by(() => {
        switch (options.sampling) {
            case 'wholeLayer':
                return $t('designer.fill.samplingWholeLayerHint');
            case 'region':
                return $t('designer.fill.samplingRegionHint');
            case 'nearby':
                return $t('designer.fill.samplingNearbyHint');
            case 'auto':
                return $t('designer.fill.samplingAutoHint');
        }
    });

    function clearRegion() {
        designerStore.clearSamplingArea();
        if (options.sampling === 'region') options.sampling = 'auto';
    }

    let hexDraft = $state('');
    let hexEdited = $state(false);
    const hexValue = $derived(hexEdited ? hexDraft : options.color);

    function commitHex(value: string) {
        hexDraft = value;
        hexEdited = true;
        const normalized = value.trim().replace(/^#?/, '#');
        if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(normalized)) {
            options.color = normalized.length === 4 ? expandShortHex(normalized) : normalized;
        }
    }

    function expandShortHex(hex: string): string {
        return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
    }

    function apply() {
        onapply(options);
    }
</script>

<Modal
    bind:open
    title={$t('designer.fill.title')}
    icon="toolFill"
    {busy}
    busyLabel={busy ? $t('designer.fill.working') : undefined}
    busyProgress={progress}
>
    {#snippet busyAction()}
        {#if oncancel}
            <Button onclick={oncancel}>{$t('common.cancel')}</Button>
        {/if}
    {/snippet}

    <div class="fill-form">
        <div class="row">
            <span class="row-label" id="{uid}-contents">{$t('designer.fill.contents')}</span>
            <Select
                value={options.contents}
                options={contentsOptions}
                label={$t('designer.fill.contents')}
                onchange={(value) => (options.contents = value)}
                class="row-control"
            />
        </div>

        {#if options.contents === 'color'}
            <div class="row">
                <label class="row-label" for="{uid}-hex">{$t('designer.colorPicker.hex')}</label>
                <div class="hex-row">
                    <span class="swatch" style="background: {options.color}"></span>
                    <input
                        id="{uid}-hex"
                        class="hex-input underline-field"
                        type="text"
                        spellcheck="false"
                        maxlength="7"
                        value={hexValue}
                        oninput={(e) => commitHex(e.currentTarget.value)}
                        onblur={() => (hexEdited = false)}
                    />
                </div>
            </div>
        {/if}

        {#if colorFill}
            <div class="row">
                <span class="row-label">{$t('layers.blend')}</span>
                <Select
                    value={options.blendMode}
                    options={blendOptions}
                    label={$t('layers.blend')}
                    onchange={(value) => (options.blendMode = value)}
                    class="row-control"
                >
                    {#snippet leading(mode)}
                        {@const option = blendOptions.find((candidate) => candidate.value === mode)}
                        {#if option}<Icon name={option.icon} size={14} strokeWidth={1.5} />{/if}
                    {/snippet}
                </Select>
            </div>

            <div class="row">
                <div class="row-control">
                    <Slider
                        value={options.opacity}
                        min={0}
                        max={100}
                        label={$t('designer.options.opacity')}
                        format={(v) => `${v}%`}
                        onchange={(value) => (options.opacity = value)}
                    />
                </div>
            </div>

            <Switch
                checked={options.preserveTransparency}
                label={$t('designer.fill.preserveTransparency')}
                onchange={(checked) => (options.preserveTransparency = checked)}
            />
        {:else}
            <div class="row">
                <span class="row-label">{$t('designer.fill.sampling')}</span>
                <ToggleGroup
                    value={options.sampling}
                    onchange={(next) => (options.sampling = next)}
                    label={$t('designer.fill.sampling')}
                >
                    <ToggleOption value="auto">{$t('designer.fill.samplingAuto')}</ToggleOption>
                    <ToggleOption value="nearby">{$t('designer.fill.samplingNearby')}</ToggleOption>
                    <ToggleOption value="wholeLayer">
                        {$t('designer.fill.samplingWholeLayer')}
                    </ToggleOption>
                    <ToggleOption value="region" disabled={!hasRegion}>
                        {$t('designer.fill.samplingRegion')}
                    </ToggleOption>
                </ToggleGroup>
            </div>

            <p class="hint">{samplingHint}</p>

            <Switch
                checked={options.sampleAllLayers}
                label={$t('designer.fill.sampleAllLayers')}
                onchange={(checked) => (options.sampleAllLayers = checked)}
            />

            <div class="row">
                <div class="row-control">
                    <Slider
                        value={options.expand}
                        min={0}
                        max={32}
                        label={$t('designer.fill.expand')}
                        format={(v) => `${v} px`}
                        onchange={(value) => (options.expand = value)}
                    />
                </div>
            </div>

            <div class="row">
                <span class="row-label">{$t('designer.fill.adaptation')}</span>
                <Select
                    value={options.colorAdaptation}
                    options={adaptationOptions}
                    label={$t('designer.fill.adaptation')}
                    onchange={(value) => (options.colorAdaptation = value)}
                    class="row-control"
                />
            </div>

            <div class="row">
                <span class="row-label">{$t('designer.fill.rotation')}</span>
                <Select
                    value={options.rotationAdaptation}
                    options={rotationOptions}
                    label={$t('designer.fill.rotation')}
                    onchange={(value) => (options.rotationAdaptation = value)}
                    class="row-control"
                />
            </div>

            <Switch
                checked={options.scale}
                label={$t('designer.fill.scale')}
                onchange={(checked) => (options.scale = checked)}
            />

            <Switch
                checked={options.mirror}
                label={$t('designer.fill.mirror')}
                onchange={(checked) => (options.mirror = checked)}
            />

            {#if hasRegion}
                <div class="row">
                    <Button onclick={clearRegion} disabled={busy}>
                        {$t('designer.fill.clearRegion')}
                    </Button>
                </div>
            {/if}
        {/if}
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)} disabled={busy}>
            {$t('common.cancel')}
        </Button>
        <Button variant="primary" icon="toolFill" onclick={apply} disabled={busy}>
            {$t('designer.fill.apply')}
        </Button>
    {/snippet}
</Modal>

<style>
    .fill-form {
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

    .hex-row {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        flex: 1;
    }

    .swatch {
        width: 24px;
        height: 24px;
        border-radius: var(--radius-sm);
        border: 1px solid var(--border-strong);
    }

    .hex-input {
        flex: 1;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--text-primary);
        font-family: var(--font-mono, monospace);
        font-size: var(--font-md);
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
        line-height: 1.5;
    }
</style>
