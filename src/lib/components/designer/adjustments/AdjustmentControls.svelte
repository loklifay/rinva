<script lang="ts">
    import { onDestroy } from 'svelte';
    import {
        Button,
        HexColorField,
        Icon,
        IconButton,
        Select,
        Switch,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import type { IconName } from '#lib/icons.js';
    import { t } from '#lib/i18n/index.js';
    import type { Rgb } from '../colorRange';
    import { documentPick, type DocumentPickRequest } from '../documentPick.svelte';
    import { onImageRange, pickHueBounds, sampledHue, type HuePick } from './huePick';
    import PropertySlider from '../PropertySlider.svelte';
    import CurveEditor from './CurveEditor.svelte';
    import GradientStopsEditor from './GradientStopsEditor.svelte';
    import HueRangePicker from './HueRangePicker.svelte';
    import HueRangeSlider from './HueRangeSlider.svelte';
    import { autoAdjustment, autoModes, type AutoMode, type ChannelHistograms } from './auto';
    import {
        balanceScale,
        channelScale,
        filterScale,
        hueBars,
        hueScale,
        inkScale,
        lightnessScale,
        saturationScale,
        toneScale
    } from './scales';
    import {
        CHANNEL_KEYS,
        COLOR_LOOKS,
        DEFAULT_BW_WEIGHTS,
        defaultHueBounds,
        HUE_RANGE_CENTERS,
        HUE_RANGES,
        hueShiftIsNeutral,
        PHOTO_FILTERS,
        SELECTIVE_RANGES,
        type Adjustment,
        type ChannelKey,
        type ChannelMix,
        type CmykShift,
        type ColorBalanceShift,
        type CurvePoint,
        type HueBounds,
        type HueRange,
        type HueRangeSettings,
        type HueShift,
        type LevelsChannel,
        type PhotoFilterPreset,
        type SelectiveRange
    } from './types';

    interface Props {
        adjustment: Adjustment;
        onchange: (adjustment: Adjustment) => void;
        /** Histograms of the edited data for the auto modes; without them there is no Auto row. */
        histograms?: () => ChannelHistograms | null;
        /** Whether the host samples the document. Without it there are no eyedroppers. */
        picking?: boolean;
    }

    let { adjustment, onchange, histograms, picking = false }: Props = $props();

    let balanceBand = $state<'shadows' | 'midtones' | 'highlights'>('midtones');
    /** Output channel edited by the mixer. */
    let mixerChannel = $state<'red' | 'green' | 'blue'>('red');
    let hueRange = $state<HueRange | 'master'>('master');

    const modes = $derived(histograms ? autoModes(adjustment.kind) : []);

    function applyAuto(mode: AutoMode): void {
        if (adjustment.kind !== 'levels' && adjustment.kind !== 'curves') return;
        const source = histograms?.();
        if (!source) return;
        const next = autoAdjustment(adjustment.kind, mode, source);
        if (next) onchange(next);
    }

    const channelOptions = $derived(
        CHANNEL_KEYS.map((key) => ({
            value: key,
            label: $t(`designer.adjustments.channel.${key}`)
        }))
    );

    function set<K extends Adjustment>(patch: Partial<K>): void {
        onchange({ ...adjustment, ...patch } as Adjustment);
    }

    const BALANCE_FIELDS: readonly (keyof ColorBalanceShift)[] = [
        'redCyan',
        'greenMagenta',
        'blueYellow'
    ];

    function setBalance(field: keyof ColorBalanceShift, value: number): void {
        if (adjustment.kind !== 'colorBalance') return;
        onchange({
            ...adjustment,
            [balanceBand]: { ...adjustment[balanceBand], [field]: value }
        });
    }

    const MIX_SOURCES: readonly ('red' | 'green' | 'blue')[] = ['red', 'green', 'blue'];

    function setMix(field: keyof ChannelMix, value: number): void {
        if (adjustment.kind !== 'channelMixer') return;
        onchange({
            ...adjustment,
            [mixerChannel]: { ...adjustment[mixerChannel], [field]: value }
        });
    }

    let channel = $state<ChannelKey>('rgb');

    function setLevels(patch: Partial<LevelsChannel>): void {
        if (adjustment.kind !== 'levels') return;
        const channels = adjustment.channels;
        onchange({
            ...adjustment,
            channels: { ...channels, [channel]: { ...channels[channel], ...patch } }
        });
    }

    function setCurve(points: CurvePoint[]): void {
        if (adjustment.kind !== 'curves') return;
        onchange({ ...adjustment, channels: { ...adjustment.channels, [channel]: points } });
    }

    function setWeight(range: HueRange, value: number): void {
        if (adjustment.kind !== 'blackWhite') return;
        onchange({ ...adjustment, weights: { ...adjustment.weights, [range]: value } });
    }

    /** Shifts of the selected range; the master range holds the global ones. */
    const hueShift = $derived.by((): HueShift | null => {
        if (adjustment.kind !== 'hueSaturation') return null;
        if (hueRange === 'master' || adjustment.colorize) {
            const { hue, saturation, lightness } = adjustment;
            return { hue, saturation, lightness };
        }
        return adjustment.ranges[hueRange];
    });

    /** Hue that tints the saturation and lightness scales; `null` means all hues. */
    const shiftHue = $derived.by((): number | null => {
        if (adjustment.kind !== 'hueSaturation') return null;
        if (adjustment.colorize) return adjustment.hue;
        return hueRange === 'master' ? null : HUE_RANGE_CENTERS[hueRange];
    });

    const bars = $derived(adjustment.kind === 'hueSaturation' ? hueBars(adjustment) : null);

    /** Selected range with its bounds; master and colorize have no bounds. */
    const rangeSettings = $derived.by(() => {
        if (adjustment.kind !== 'hueSaturation' || adjustment.colorize || hueRange === 'master') {
            return null;
        }
        return { range: hueRange, bounds: adjustment.ranges[hueRange].bounds };
    });

    function setRangeBounds(bounds: HueBounds): void {
        if (adjustment.kind !== 'hueSaturation' || hueRange === 'master') return;
        setRange(hueRange, { bounds });
    }

    function setRange(range: HueRange, patch: Partial<HueRangeSettings>): void {
        if (adjustment.kind !== 'hueSaturation') return;
        onchange({
            ...adjustment,
            ranges: { ...adjustment.ranges, [range]: { ...adjustment.ranges[range], ...patch } }
        });
    }

    /**
     * Eyedroppers and on-image editing. An armed mode is a [`documentPick`] request, which is
     * also cleared on a tool change, so the active button reflects that request.
     */
    type PickMode = HuePick | 'onImage';

    const PICK_MODES: readonly { mode: PickMode; icon: IconName }[] = [
        { mode: 'set', icon: 'toolEyedropper' },
        { mode: 'add', icon: 'eyedropperAdd' },
        { mode: 'subtract', icon: 'eyedropperSubtract' },
        { mode: 'onImage', icon: 'toolHand' }
    ];

    let armed = $state.raw<{ mode: PickMode; request: DocumentPickRequest } | null>(null);

    const activePick = $derived(
        armed && documentPick.request === armed.request ? armed.mode : null
    );

    onDestroy(() => {
        if (armed) documentPick.disarm(armed.request);
    });

    function togglePick(mode: PickMode): void {
        if (armed && activePick === mode) {
            documentPick.disarm(armed.request);
            armed = null;
            return;
        }
        const request = mode === 'onImage' ? onImageRequest() : eyedropperRequest(mode);
        armed = { mode, request };
        documentPick.arm(request);
    }

    /** Shift adds and Alt subtracts on click; dragging after a Set click adds to the range. */
    function eyedropperRequest(mode: HuePick): DocumentPickRequest {
        let dragMode: HuePick = mode;
        const take = (color: Rgb | null, pick: HuePick) => {
            const hue = sampledHue(color);
            if (adjustment.kind !== 'hueSaturation' || adjustment.colorize || hue === null) return;
            const picked = pickHueBounds(adjustment.ranges, hueRange, hue, pick);
            if (!picked) return;
            hueRange = picked.range;
            if (picked.bounds !== adjustment.ranges[picked.range].bounds) {
                setRange(picked.range, { bounds: picked.bounds });
            }
        };
        return {
            cursor: 'crosshair',
            press(sample, event) {
                const kind = event.shiftKey ? 'add' : event.altKey ? 'subtract' : mode;
                dragMode = kind === 'set' ? 'add' : kind;
                take(sample(), kind);
            },
            drag(sample) {
                take(sample(), dragMode);
            }
        };
    }

    /**
     * Pressing selects the range under the sample; dragging horizontally changes its
     * saturation, or its hue with Ctrl, by one unit per screen pixel.
     */
    function onImageRequest(): DocumentPickRequest {
        let gesture: {
            range: HueRange;
            field: 'hue' | 'saturation';
            from: number;
            start: number;
        } | null = null;
        return {
            cursor: 'ew-resize',
            press(sample, event) {
                gesture = null;
                const hue = sampledHue(sample());
                if (adjustment.kind !== 'hueSaturation' || adjustment.colorize || hue === null)
                    return;
                const range = onImageRange(adjustment.ranges, hueRange, hue);
                hueRange = range;
                const field = event.ctrlKey || event.metaKey ? 'hue' : 'saturation';
                gesture = {
                    range,
                    field,
                    from: event.clientX,
                    start: adjustment.ranges[range][field]
                };
            },
            drag(_sample, event) {
                if (!gesture || adjustment.kind !== 'hueSaturation') return;
                const limit = gesture.field === 'hue' ? 180 : 100;
                const steps = Math.round(event.clientX - gesture.from);
                const value = Math.max(-limit, Math.min(limit, gesture.start + steps));
                if (value !== adjustment.ranges[gesture.range][gesture.field]) {
                    setRange(gesture.range, { [gesture.field]: value });
                }
            },
            release() {
                gesture = null;
            }
        };
    }

    function setHueShift(patch: Partial<HueShift>): void {
        if (adjustment.kind !== 'hueSaturation') return;
        if (hueRange === 'master' || adjustment.colorize) {
            onchange({ ...adjustment, ...patch });
            return;
        }
        onchange({
            ...adjustment,
            ranges: {
                ...adjustment.ranges,
                [hueRange]: { ...adjustment.ranges[hueRange], ...patch }
            }
        });
    }

    let selectiveRange = $state<SelectiveRange>('reds');

    const selectiveOptions = $derived(
        SELECTIVE_RANGES.map((range) => ({
            value: range,
            label: $t(`designer.adjustments.range.${range}`)
        }))
    );

    const INK_FIELDS: readonly (keyof CmykShift)[] = ['cyan', 'magenta', 'yellow', 'black'];

    function setInk(field: keyof CmykShift, value: number): void {
        if (adjustment.kind !== 'selectiveColor') return;
        const ranges = adjustment.ranges;
        onchange({
            ...adjustment,
            ranges: { ...ranges, [selectiveRange]: { ...ranges[selectiveRange], [field]: value } }
        });
    }

    const PRESET_IDS = Object.keys(PHOTO_FILTERS) as PhotoFilterPreset[];

    /** Preset whose colour equals the current one, otherwise `custom`. */
    const photoPreset = $derived(
        adjustment.kind === 'photoFilter'
            ? (PRESET_IDS.find((id) => PHOTO_FILTERS[id] === adjustment.color.toLowerCase()) ??
                  'custom')
            : 'custom'
    );

    const presetOptions = $derived([
        ...PRESET_IDS.map((id) => ({
            value: id as PhotoFilterPreset | 'custom',
            label: $t(`designer.adjustments.photoFilter.${id}`)
        })),
        {
            value: 'custom' as const,
            label: $t('designer.adjustments.photoFilter.custom')
        }
    ]);

    const lookOptions = $derived(
        COLOR_LOOKS.map((look) => ({
            value: look,
            label: $t(`designer.adjustments.look.${look}`)
        }))
    );
</script>

<div class="controls">
    {#if modes.length > 0}
        <div class="auto-row">
            <span class="row-label">{$t('designer.adjustments.auto.label')}</span>
            {#each modes as mode (mode)}
                <Button
                    size="sm"
                    title={$t(`designer.adjustments.auto.${mode}Hint`)}
                    onclick={() => applyAuto(mode)}
                >
                    {$t(`designer.adjustments.auto.${mode}`)}
                </Button>
            {/each}
        </div>
    {/if}

    {#if adjustment.kind === 'brightnessContrast'}
        <PropertySlider
            value={adjustment.brightness}
            min={-100}
            max={100}
            resetValue={0}
            scale={toneScale()}
            label={$t('designer.adjustments.brightness')}
            onchange={(value) => set({ brightness: value })}
        />
        <PropertySlider
            value={adjustment.contrast}
            min={-100}
            max={100}
            resetValue={0}
            label={$t('designer.adjustments.contrast')}
            onchange={(value) => set({ contrast: value })}
        />
    {:else if adjustment.kind === 'hueSaturation' && hueShift}
        <HueRangePicker
            value={adjustment.colorize ? 'master' : hueRange}
            disabled={adjustment.colorize}
            edited={HUE_RANGES.filter(
                (range) =>
                    adjustment.kind === 'hueSaturation' &&
                    !hueShiftIsNeutral(adjustment.ranges[range])
            )}
            onchange={(range) => (hueRange = range)}
        />
        <PropertySlider
            value={hueShift.hue}
            min={-180}
            max={180}
            resetValue={0}
            unit="°"
            scale={hueScale(adjustment.colorize ? 0 : (shiftHue ?? 0))}
            label={$t('designer.adjustments.hue')}
            onchange={(value) => setHueShift({ hue: value })}
        />
        <PropertySlider
            value={hueShift.saturation}
            min={-100}
            max={100}
            resetValue={0}
            scale={saturationScale(shiftHue)}
            label={$t('designer.adjustments.saturation')}
            onchange={(value) => setHueShift({ saturation: value })}
        />
        <PropertySlider
            value={hueShift.lightness}
            min={-100}
            max={100}
            resetValue={0}
            scale={lightnessScale(shiftHue)}
            label={$t('designer.adjustments.lightness')}
            onchange={(value) => setHueShift({ lightness: value })}
        />
        <Switch
            checked={adjustment.colorize}
            label={$t('designer.adjustments.colorize')}
            onchange={(colorize) => set({ colorize })}
        />
        {#if picking}
            <div class="picks" role="group" aria-label={$t('designer.adjustments.huePick.label')}>
                {#each PICK_MODES as { mode, icon } (mode)}
                    <IconButton
                        size={24}
                        active={activePick === mode}
                        disabled={adjustment.colorize ||
                            (hueRange === 'master' && (mode === 'add' || mode === 'subtract'))}
                        title={$t(`designer.adjustments.huePick.${mode}`)}
                        onclick={() => togglePick(mode)}
                    >
                        <Icon name={icon} size={14} strokeWidth={1.5} />
                    </IconButton>
                {/each}
            </div>
        {/if}
        {#if bars}
            <div class="bars" role="group" aria-label={$t('designer.adjustments.beforeAfter')}>
                <span class="bars-label" aria-hidden="true">
                    {$t('designer.adjustments.before')}
                </span>
                <span class="bar" style:background={bars.before}></span>
                {#if rangeSettings}
                    <span></span>
                    <HueRangeSlider
                        bounds={rangeSettings.bounds}
                        resetBounds={defaultHueBounds(rangeSettings.range)}
                        onchange={setRangeBounds}
                    />
                {/if}
                <span class="bars-label" aria-hidden="true">
                    {$t('designer.adjustments.after')}
                </span>
                <span class="bar" style:background={bars.after}></span>
            </div>
        {/if}
    {:else if adjustment.kind === 'levels'}
        {@const levels = adjustment.channels[channel]}
        <div class="row">
            <span class="row-label">{$t('designer.adjustments.channelLabel')}</span>
            <Select
                value={channel}
                options={channelOptions}
                label={$t('designer.adjustments.channelLabel')}
                onchange={(value) => (channel = value)}
            />
        </div>
        <PropertySlider
            value={levels.inputBlack}
            min={0}
            max={254}
            resetValue={0}
            scale={toneScale()}
            label={$t('designer.adjustments.inputBlack')}
            onchange={(value) => setLevels({ inputBlack: Math.min(value, levels.inputWhite - 1) })}
        />
        <PropertySlider
            value={levels.gamma}
            min={0.1}
            max={4}
            step={0.01}
            resetValue={1}
            scale={toneScale()}
            label={$t('designer.adjustments.gamma')}
            onchange={(value) => setLevels({ gamma: value })}
        />
        <PropertySlider
            value={levels.inputWhite}
            min={1}
            max={255}
            resetValue={255}
            scale={toneScale()}
            label={$t('designer.adjustments.inputWhite')}
            onchange={(value) => setLevels({ inputWhite: Math.max(value, levels.inputBlack + 1) })}
        />
        <PropertySlider
            value={levels.outputBlack}
            min={0}
            max={255}
            resetValue={0}
            scale={toneScale()}
            label={$t('designer.adjustments.outputBlack')}
            onchange={(value) => setLevels({ outputBlack: value })}
        />
        <PropertySlider
            value={levels.outputWhite}
            min={0}
            max={255}
            resetValue={255}
            scale={toneScale()}
            label={$t('designer.adjustments.outputWhite')}
            onchange={(value) => setLevels({ outputWhite: value })}
        />
    {:else if adjustment.kind === 'curves'}
        <div class="row">
            <span class="row-label">{$t('designer.adjustments.channelLabel')}</span>
            <Select
                value={channel}
                options={channelOptions}
                label={$t('designer.adjustments.channelLabel')}
                onchange={(value) => (channel = value)}
            />
        </div>
        <CurveEditor points={adjustment.channels[channel]} onchange={setCurve} />
    {:else if adjustment.kind === 'colorBalance'}
        <ToggleGroup
            value={balanceBand}
            onchange={(value) => (balanceBand = value)}
            label={$t('designer.adjustments.toneRange')}
        >
            <ToggleOption value="shadows">{$t('designer.options.shadows')}</ToggleOption>
            <ToggleOption value="midtones">{$t('designer.options.midtones')}</ToggleOption>
            <ToggleOption value="highlights">{$t('designer.options.highlights')}</ToggleOption>
        </ToggleGroup>
        {#each BALANCE_FIELDS as field (field)}
            <PropertySlider
                value={adjustment[balanceBand][field]}
                min={-100}
                max={100}
                resetValue={0}
                scale={balanceScale(field)}
                label={$t(`designer.adjustments.${field}`)}
                onchange={(value) => setBalance(field, value)}
            />
        {/each}
        <Switch
            checked={adjustment.preserveLuminosity}
            label={$t('designer.adjustments.preserveLuminosity')}
            onchange={(preserveLuminosity) => set({ preserveLuminosity })}
        />
    {:else if adjustment.kind === 'channelMixer'}
        <div class="row">
            <span class="row-label">{$t('designer.adjustments.outputChannel')}</span>
            <Select
                value={mixerChannel}
                options={MIX_SOURCES.map((source) => ({
                    value: source,
                    label: $t(`designer.adjustments.channel.${source}`)
                }))}
                label={$t('designer.adjustments.outputChannel')}
                onchange={(value) => (mixerChannel = value)}
            />
        </div>
        {#each MIX_SOURCES as source (source)}
            <PropertySlider
                value={adjustment[mixerChannel][source]}
                min={-200}
                max={200}
                resetValue={source === mixerChannel ? 100 : 0}
                unit="%"
                scale={channelScale(source)}
                label={$t(`designer.adjustments.channel.${source}`)}
                onchange={(value) => setMix(source, value)}
            />
        {/each}
        <PropertySlider
            value={adjustment[mixerChannel].constant}
            min={-200}
            max={200}
            resetValue={0}
            unit="%"
            scale={toneScale()}
            label={$t('designer.adjustments.constant')}
            onchange={(value) => setMix('constant', value)}
        />
        <Switch
            checked={adjustment.monochrome}
            label={$t('designer.adjustments.monochrome')}
            onchange={(monochrome) => set({ monochrome })}
        />
        {#if adjustment.monochrome}
            <p class="hint">{$t('designer.adjustments.monochromeHint')}</p>
        {/if}
    {:else if adjustment.kind === 'gradientMap'}
        <GradientStopsEditor stops={adjustment.stops} onchange={(stops) => set({ stops })} />
    {:else if adjustment.kind === 'threshold'}
        <PropertySlider
            value={adjustment.level}
            min={1}
            max={255}
            resetValue={128}
            scale={toneScale()}
            label={$t('designer.adjustments.thresholdLevel')}
            onchange={(value) => set({ level: value })}
        />
    {:else if adjustment.kind === 'posterize'}
        <PropertySlider
            value={adjustment.levels}
            min={2}
            max={64}
            resetValue={4}
            label={$t('designer.adjustments.posterizeLevels')}
            onchange={(value) => set({ levels: value })}
        />
    {:else if adjustment.kind === 'exposure'}
        <PropertySlider
            value={adjustment.exposure}
            min={-20}
            max={20}
            step={0.01}
            resetValue={0}
            signed
            scale={toneScale()}
            label={$t('designer.adjustments.exposureValue')}
            onchange={(value) => set({ exposure: value })}
        />
        <PropertySlider
            value={adjustment.offset}
            min={-0.5}
            max={0.5}
            step={0.001}
            resetValue={0}
            signed
            scale={toneScale()}
            label={$t('designer.adjustments.offset')}
            onchange={(value) => set({ offset: value })}
        />
        <PropertySlider
            value={adjustment.gamma}
            min={0.01}
            max={9.99}
            step={0.01}
            resetValue={1}
            scale={toneScale()}
            label={$t('designer.adjustments.gammaCorrection')}
            onchange={(value) => set({ gamma: value })}
        />
    {:else if adjustment.kind === 'vibrance'}
        <PropertySlider
            value={adjustment.vibrance}
            min={-100}
            max={100}
            resetValue={0}
            scale={saturationScale()}
            label={$t('designer.adjustments.vibrance')}
            onchange={(value) => set({ vibrance: value })}
        />
        <PropertySlider
            value={adjustment.saturation}
            min={-100}
            max={100}
            resetValue={0}
            scale={saturationScale()}
            label={$t('designer.adjustments.saturation')}
            onchange={(value) => set({ saturation: value })}
        />
    {:else if adjustment.kind === 'blackWhite'}
        {#each HUE_RANGES as range (range)}
            <PropertySlider
                value={adjustment.weights[range]}
                min={-200}
                max={300}
                resetValue={DEFAULT_BW_WEIGHTS[range]}
                unit="%"
                scale={lightnessScale(HUE_RANGE_CENTERS[range])}
                label={$t(`designer.adjustments.range.${range}`)}
                onchange={(value) => setWeight(range, value)}
            />
        {/each}
        <Switch
            checked={adjustment.tint}
            label={$t('designer.adjustments.tint')}
            onchange={(tint) => set({ tint })}
        />
        {#if adjustment.tint}
            <HexColorField
                value={adjustment.tintColor}
                label={$t('designer.adjustments.tintColor')}
                onchange={(color) => set({ tintColor: color })}
            />
        {/if}
    {:else if adjustment.kind === 'photoFilter'}
        <div class="row">
            <span class="row-label">{$t('designer.adjustments.photoFilter.label')}</span>
            <Select
                value={photoPreset}
                options={presetOptions}
                label={$t('designer.adjustments.photoFilter.label')}
                onchange={(value) => value !== 'custom' && set({ color: PHOTO_FILTERS[value] })}
            />
        </div>
        <HexColorField
            value={adjustment.color}
            label={$t('designer.adjustments.photoFilter.color')}
            onchange={(color) => set({ color })}
        />
        <PropertySlider
            value={adjustment.density}
            min={0}
            max={100}
            resetValue={25}
            unit="%"
            scale={filterScale(adjustment.color)}
            label={$t('designer.adjustments.photoFilter.density')}
            onchange={(value) => set({ density: value })}
        />
        <Switch
            checked={adjustment.preserveLuminosity}
            label={$t('designer.adjustments.preserveLuminosity')}
            onchange={(preserveLuminosity) => set({ preserveLuminosity })}
        />
    {:else if adjustment.kind === 'colorLookup'}
        <div class="row">
            <span class="row-label">{$t('designer.adjustments.look.label')}</span>
            <Select
                value={adjustment.look}
                options={lookOptions}
                label={$t('designer.adjustments.look.label')}
                onchange={(value) => set({ look: value })}
            />
        </div>
        <PropertySlider
            value={adjustment.intensity}
            min={0}
            max={100}
            resetValue={100}
            unit="%"
            label={$t('designer.adjustments.look.intensity')}
            onchange={(value) => set({ intensity: value })}
        />
        <p class="hint">{$t('designer.adjustments.look.hint')}</p>
    {:else if adjustment.kind === 'selectiveColor'}
        {@const shift = adjustment.ranges[selectiveRange]}
        <div class="row">
            <span class="row-label">{$t('designer.adjustments.selective.colors')}</span>
            <Select
                value={selectiveRange}
                options={selectiveOptions}
                label={$t('designer.adjustments.selective.colors')}
                onchange={(value) => (selectiveRange = value)}
            />
        </div>
        {#each INK_FIELDS as ink (ink)}
            <PropertySlider
                value={shift[ink]}
                min={-100}
                max={100}
                resetValue={0}
                unit="%"
                scale={inkScale(ink)}
                label={$t(`designer.adjustments.selective.${ink}`)}
                onchange={(value) => setInk(ink, value)}
            />
        {/each}
        <ToggleGroup
            value={adjustment.method}
            onchange={(value) => set({ method: value })}
            label={$t('designer.adjustments.selective.method')}
        >
            <ToggleOption value="relative">
                {$t('designer.adjustments.selective.relative')}
            </ToggleOption>
            <ToggleOption value="absolute">
                {$t('designer.adjustments.selective.absolute')}
            </ToggleOption>
        </ToggleGroup>
    {:else}
        <p class="hint">{$t('designer.adjustments.noSettings')}</p>
    {/if}
</div>

<style>
    .controls {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .row,
    .auto-row {
        display: flex;
        align-items: center;
        gap: var(--space-md);
    }

    .row {
        justify-content: space-between;
    }

    .auto-row {
        flex-wrap: wrap;
        gap: var(--space-xs);
    }

    .row-label {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .hint {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }

    .picks {
        display: flex;
        gap: 1px;
    }

    .bars {
        display: grid;
        grid-template-columns: auto 1fr;
        align-items: center;
        column-gap: var(--space-sm);
        row-gap: var(--space-2xs);
    }

    .bars-label {
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .bar {
        height: 10px;
        border-radius: var(--radius-xs);
        box-shadow: inset 0 0 0 1px var(--border);
    }
</style>
