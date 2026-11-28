<script lang="ts">
    import { HexColorField, Select, Switch } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import GradientStopsEditor from './adjustments/GradientStopsEditor.svelte';
    import PropertySlider from './PropertySlider.svelte';
    import { GRADIENT_FILL_SCALE, GRADIENT_FILL_STYLES, type Fill } from './fills';
    import { PATTERN_IDS, PATTERN_SCALE, type PatternRef } from './patterns';
    import { designerLibrary } from './designerLibrary.svelte';

    interface Props {
        fill: Fill;
        onchange: (fill: Fill) => void;
    }

    let { fill, onchange }: Props = $props();

    const styleOptions = $derived(
        GRADIENT_FILL_STYLES.map((style) => ({
            value: style,
            label: $t(`designer.fills.style.${style}`)
        }))
    );

    const patternOptions = $derived([
        ...PATTERN_IDS.map((id): { value: PatternRef; label: string } => ({
            value: id,
            label: $t(`designer.fills.pattern.${id}`)
        })),
        ...designerLibrary.knownPatterns.map((pattern) => ({
            value: pattern.id,
            label: pattern.name
        }))
    ]);

    function set<K extends Fill>(patch: Partial<K>): void {
        onchange({ ...fill, ...patch } as Fill);
    }
</script>

<div class="controls">
    {#if fill.kind === 'solidFill'}
        <HexColorField
            value={fill.color}
            label={$t('designer.fills.color')}
            onchange={(color) => set({ color })}
        />
    {:else if fill.kind === 'gradientFill'}
        <GradientStopsEditor stops={fill.stops} onchange={(stops) => set({ stops })} />
        <div class="row">
            <span class="row-label">{$t('designer.fills.styleLabel')}</span>
            <Select
                value={fill.style}
                options={styleOptions}
                label={$t('designer.fills.styleLabel')}
                onchange={(value) => set({ style: value })}
            />
        </div>
        <PropertySlider
            value={fill.angle}
            min={-180}
            max={180}
            resetValue={90}
            unit="°"
            label={$t('designer.fills.angle')}
            onchange={(value) => set({ angle: value })}
        />
        <PropertySlider
            value={fill.scale}
            min={GRADIENT_FILL_SCALE.min}
            max={GRADIENT_FILL_SCALE.max}
            resetValue={100}
            unit="%"
            label={$t('designer.fills.scale')}
            onchange={(value) => set({ scale: value })}
        />
        <Switch
            checked={fill.reverse}
            label={$t('designer.fills.reverse')}
            onchange={(reverse) => set({ reverse })}
        />
    {:else if fill.kind === 'patternFill'}
        <div class="row">
            <span class="row-label">{$t('designer.fills.patternLabel')}</span>
            <Select
                value={fill.pattern}
                options={patternOptions}
                label={$t('designer.fills.patternLabel')}
                onchange={(value) => set({ pattern: value })}
            />
        </div>
        <PropertySlider
            value={fill.scale}
            min={PATTERN_SCALE.min}
            max={PATTERN_SCALE.max}
            resetValue={100}
            unit="%"
            label={$t('designer.fills.scale')}
            onchange={(value) => set({ scale: value })}
        />
    {/if}
</div>

<style>
    .controls {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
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
</style>
