<script lang="ts">
    import { Switch, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import PropertySlider from '../PropertySlider.svelte';
    import CameraRawControls from './CameraRawControls.svelte';
    import { bindSliders, FILTER_SLIDERS, type BoundSlider } from './filterSliders';
    import type { Filter, NoiseDistribution, SharpenRemove } from './types';

    interface Props {
        filter: Filter;
        onchange: (filter: Filter) => void;
    }

    let { filter, onchange }: Props = $props();

    function set<K extends Filter>(patch: Partial<K>): void {
        onchange({ ...filter, ...patch } as Filter);
    }
</script>

{#snippet sliders(bound: BoundSlider[])}
    {#each bound as slider (slider.field)}
        <PropertySlider
            value={slider.value}
            min={slider.min}
            max={slider.max}
            step={slider.step}
            resetValue={slider.reset}
            unit={slider.unit}
            label={$t(slider.label)}
            onchange={(value) => set({ [slider.field]: value })}
        />
    {/each}
{/snippet}

<div class="controls">
    {#if filter.kind === 'cameraRaw'}
        <CameraRawControls
            settings={filter}
            onchange={(patch) => onchange({ ...filter, ...patch })}
        />
    {:else if filter.kind === 'shadowsHighlights'}
        <h3 class="section-title">{$t('designer.filters.shadows')}</h3>
        {@render sliders(bindSliders(filter, FILTER_SLIDERS.shadowsHighlights.shadows))}
        <h3 class="section-title">{$t('designer.filters.highlights')}</h3>
        {@render sliders(bindSliders(filter, FILTER_SLIDERS.shadowsHighlights.highlights))}
    {:else if filter.kind === 'smartSharpen'}
        {@render sliders(bindSliders(filter, FILTER_SLIDERS.smartSharpen.main))}
        <ToggleGroup
            value={filter.remove}
            onchange={(value: SharpenRemove) => set({ remove: value })}
            label={$t('designer.filters.remove')}
        >
            <ToggleOption value="gaussian">{$t('designer.filters.kind.gaussianBlur')}</ToggleOption>
            <ToggleOption value="motion">{$t('designer.filters.kind.motionBlur')}</ToggleOption>
        </ToggleGroup>
        {#if filter.remove === 'motion'}
            {@render sliders(bindSliders(filter, FILTER_SLIDERS.smartSharpen.motion))}
        {/if}
    {:else if filter.kind === 'addNoise'}
        {@render sliders(bindSliders(filter, FILTER_SLIDERS.addNoise.main))}
        <ToggleGroup
            value={filter.distribution}
            onchange={(value: NoiseDistribution) => set({ distribution: value })}
            label={$t('designer.filters.distribution')}
        >
            <ToggleOption value="uniform">{$t('designer.filters.uniform')}</ToggleOption>
            <ToggleOption value="gaussian">{$t('designer.filters.gaussian')}</ToggleOption>
        </ToggleGroup>
        <Switch
            checked={filter.monochrome}
            label={$t('designer.filters.monochrome')}
            onchange={(monochrome) => set({ monochrome })}
        />
    {:else}
        {@render sliders(bindSliders(filter, FILTER_SLIDERS[filter.kind].main))}
    {/if}
</div>

<style>
    .controls {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .section-title {
        margin: 0;
        font-size: var(--font-md);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }
</style>
