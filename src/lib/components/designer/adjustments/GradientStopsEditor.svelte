<script lang="ts">
    import { Button, HexColorField, Slider } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { GradientStop } from './types';

    interface Props {
        stops: GradientStop[];
        onchange: (stops: GradientStop[]) => void;
    }

    let { stops, onchange }: Props = $props();

    function setStop(index: number, patch: { offset?: number; color?: string }): void {
        onchange(stops.map((stop, at) => (at === index ? { ...stop, ...patch } : stop)));
    }

    function addStop(): void {
        // Document colour: independent of the UI theme.
        onchange([...stops, { offset: 0.5, color: '#808080' }].sort((a, b) => a.offset - b.offset));
    }

    function removeStop(index: number): void {
        if (stops.length <= 2) return;
        onchange(stops.filter((_, at) => at !== index));
    }
</script>

<div
    class="gradient-preview"
    style:background="linear-gradient(to right, {stops
        .map((stop) => `${stop.color} ${Math.round(stop.offset * 100)}%`)
        .join(', ')})"
></div>
{#each stops as stop, index (index)}
    <div class="stop-row">
        <HexColorField
            value={stop.color}
            label={$t('designer.adjustments.stopColor')}
            onchange={(color) => setStop(index, { color })}
        />
        <Slider
            value={Math.round(stop.offset * 100)}
            min={0}
            max={100}
            showLabel={false}
            label={$t('designer.adjustments.stopPosition')}
            onchange={(value) => setStop(index, { offset: value / 100 })}
        />
        <Button size="sm" disabled={stops.length <= 2} onclick={() => removeStop(index)}>
            {$t('designer.adjustments.removeStop')}
        </Button>
    </div>
{/each}
<Button size="sm" onclick={addStop}>{$t('designer.adjustments.addStop')}</Button>

<style>
    .gradient-preview {
        height: 24px;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
    }

    .stop-row {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }
</style>
