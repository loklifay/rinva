<script lang="ts">
    import DraggablePanel from '#lib/components/ui/DraggablePanel.svelte';
    import HistogramChart from '#lib/components/ui/HistogramChart.svelte';
    import { locale, t } from '#lib/i18n/index.js';
    import { ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import {
        FULL_RANGE,
        channelStats,
        histogramOfImage,
        type Histogram,
        type HistogramChannel,
        type LevelRange
    } from '#lib/services/histogram.js';
    import type { PanelPosition } from '#lib/stores/panels.svelte.js';

    interface Props {
        /** URL of the displayed frame, the same source as the `<img>`. */
        imageData: string | null;
        imageWidth: number;
        imageHeight: number;
        active: boolean;
        isMaximized?: boolean;
        onActiveChange?: (active: boolean) => void;
    }

    let {
        imageData,
        imageWidth,
        imageHeight,
        active,
        isMaximized = false,
        onActiveChange
    }: Props = $props();

    let histogram = $state<Histogram | null>(null);
    let position = $state<PanelPosition>('top-right');
    let channel = $state<HistogramChannel>('luma');
    let range = $state<LevelRange | null>(null);

    let stats = $derived(histogram ? channelStats(histogram, channel, range ?? FULL_RANGE) : null);

    const CHANNELS: { value: HistogramChannel; label: string }[] = [
        { value: 'luma', label: 'histogram.luma' },
        { value: 'red', label: 'histogram.red' },
        { value: 'green', label: 'histogram.green' },
        { value: 'blue', label: 'histogram.blue' }
    ];

    function formatNumber(value: number | null, digits: number): string {
        if (value === null) return '—';
        return value.toLocaleString($locale ?? undefined, {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits
        });
    }

    /** Current computation id; a late response for a previous frame does not overwrite it. */
    let requestToken = 0;

    $effect(() => {
        void imageData;
        range = null;
    });

    $effect(() => {
        const source = imageData;
        const width = imageWidth;
        const height = imageHeight;
        const enabled = active;

        const token = ++requestToken;
        if (!enabled || !source) {
            histogram = null;
            return;
        }

        // Not the on-screen element, which may be rotated by a CSS transform.
        const image = new Image();
        image.onload = () => {
            if (token !== requestToken) return;
            histogram = histogramOfImage(
                image,
                width || image.naturalWidth,
                height || image.naturalHeight
            );
        };
        image.onerror = () => {
            if (token === requestToken) histogram = null;
        };
        image.src = source;

        return () => {
            image.onload = null;
            image.onerror = null;
        };
    });
</script>

{#if active}
    <DraggablePanel
        panelId="histogram"
        title={$t('histogram.title')}
        {position}
        {isMaximized}
        onClose={() => onActiveChange?.(false)}
        onPositionChange={(next) => (position = next)}
    >
        <HistogramChart {histogram} {range} onRangeChange={(next) => (range = next)} />
        {#if histogram && stats}
            <div class="channel-select">
                <ToggleGroup
                    value={channel}
                    onchange={(next) => (channel = next)}
                    label={$t('histogram.channel')}
                    variant="bare"
                >
                    {#each CHANNELS as option (option.value)}
                        <ToggleOption value={option.value} class="channel-btn">
                            {$t(option.label)}
                        </ToggleOption>
                    {/each}
                </ToggleGroup>
            </div>
            <dl class="stats">
                <dt>{$t('histogram.range')}</dt>
                <dd>{(range ?? FULL_RANGE).from}–{(range ?? FULL_RANGE).to}</dd>
                <dt>{$t('histogram.mean')}</dt>
                <dd>{formatNumber(stats.mean, 1)}</dd>
                <dt>{$t('histogram.stdDev')}</dt>
                <dd>{formatNumber(stats.stdDev, 1)}</dd>
                <dt>{$t('histogram.median')}</dt>
                <dd>{formatNumber(stats.median, 0)}</dd>
                <dt>{$t('histogram.pixels')}</dt>
                <dd>{formatNumber(stats.count, 0)}</dd>
                <dt>{$t('histogram.share')}</dt>
                <dd>{formatNumber(stats.fraction * 100, 1)} %</dd>
            </dl>
        {/if}
    </DraggablePanel>
{/if}

<style>
    .channel-select {
        margin-top: var(--space-sm);
    }

    .channel-select :global(.channel-btn) {
        padding: var(--space-2xs) var(--space-sm);
        border: 1px solid var(--on-dark-border-strong);
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--on-dark-secondary);
        font-size: var(--font-xs);
        cursor: pointer;
    }

    .channel-select :global(.channel-btn.active) {
        background: var(--on-dark-strong);
        color: var(--on-dark-panel);
        border-color: var(--on-dark-strong);
    }

    .stats {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: var(--space-3xs) var(--space-md);
        margin: var(--space-sm) 0 0;
        font-size: var(--font-xs);
    }

    .stats dt {
        color: var(--on-dark-muted);
    }

    .stats dd {
        margin: 0;
        text-align: right;
        color: var(--on-dark-strong);
        font-variant-numeric: tabular-nums;
    }
</style>
