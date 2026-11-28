<script lang="ts">
    import { ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import PropertySlider from '../PropertySlider.svelte';
    import { saturationScale, temperatureScale, tintScale, toneScale } from '../adjustments/scales';
    import {
        CAMERA_RAW_DEFAULTS,
        CAMERA_RAW_LIMITS,
        type CameraRawField,
        type CameraRawSettings
    } from './types';

    interface Props {
        settings: CameraRawSettings;
        onchange: (patch: Partial<CameraRawSettings>) => void;
    }

    let { settings, onchange }: Props = $props();

    type Tab = 'basic' | 'effects';
    let tab = $state<Tab>('basic');

    const SECTIONS: Record<Tab, { title: string; fields: CameraRawField[] }[]> = {
        basic: [
            { title: 'whiteBalance', fields: ['temperature', 'tint'] },
            {
                title: 'tone',
                fields: ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks']
            },
            {
                title: 'presence',
                fields: ['texture', 'clarity', 'dehaze', 'vibrance', 'saturation']
            }
        ],
        effects: [
            {
                title: 'vignette',
                fields: [
                    'vignetteAmount',
                    'vignetteMidpoint',
                    'vignetteRoundness',
                    'vignetteFeather'
                ]
            },
            { title: 'grain', fields: ['grainAmount', 'grainSize', 'grainRoughness'] }
        ]
    };

    /** White balance sliders get a colour scale, tone sliders a lightness scale. */
    const SCALES: Partial<Record<CameraRawField, () => string>> = {
        temperature: temperatureScale,
        tint: tintScale,
        exposure: toneScale,
        highlights: toneScale,
        shadows: toneScale,
        whites: toneScale,
        blacks: toneScale,
        vibrance: () => saturationScale(),
        saturation: () => saturationScale()
    };
</script>

<div class="camera-raw">
    <ToggleGroup
        value={tab}
        onchange={(value: Tab) => (tab = value)}
        label={$t('designer.filters.kind.cameraRaw')}
    >
        <ToggleOption value="basic">{$t('designer.filters.cameraRaw.basic')}</ToggleOption>
        <ToggleOption value="effects">{$t('designer.filters.cameraRaw.effects')}</ToggleOption>
    </ToggleGroup>

    {#each SECTIONS[tab] as section (section.title)}
        <section class="section">
            <h3 class="section-title">{$t(`designer.filters.cameraRaw.${section.title}`)}</h3>
            {#each section.fields as field (field)}
                <PropertySlider
                    value={settings[field]}
                    min={CAMERA_RAW_LIMITS[field].min}
                    max={CAMERA_RAW_LIMITS[field].max}
                    step={field === 'exposure' ? 0.05 : 1}
                    signed={CAMERA_RAW_LIMITS[field].min < 0}
                    scale={SCALES[field]?.()}
                    label={$t(`designer.filters.cameraRaw.${field}`)}
                    resetValue={CAMERA_RAW_DEFAULTS[field]}
                    onchange={(value) => onchange({ [field]: value })}
                />
            {/each}
        </section>
    {/each}
</div>

<style>
    .camera-raw {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .section {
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
