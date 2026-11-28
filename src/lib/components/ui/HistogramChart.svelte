<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import type { Histogram, LevelRange } from '#lib/services/histogram.js';

    interface Props {
        histogram: Histogram | null;
        width?: number;
        height?: number;
        range?: LevelRange | null;
        /** Dragging sets the range; a click without dragging clears it. */
        onRangeChange?: (range: LevelRange | null) => void;
    }

    let { histogram, width = 256, height = 120, range = null, onRangeChange }: Props = $props();

    let dragFrom: number | null = null;
    let dragMoved = false;

    function levelAt(e: PointerEvent): number {
        const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
        if (rect.width <= 0) return 0;
        const level = Math.round(((e.clientX - rect.left) / rect.width) * 255);
        return Math.max(0, Math.min(255, level));
    }

    /** Stops the viewer canvas below from treating a drag as a pan. */
    function handlePointerDown(e: PointerEvent) {
        if (!onRangeChange || e.button !== 0) return;
        e.stopPropagation();
        (e.currentTarget as SVGSVGElement).setPointerCapture(e.pointerId);
        dragFrom = levelAt(e);
        dragMoved = false;
    }

    function handlePointerMove(e: PointerEvent) {
        if (dragFrom === null || !onRangeChange) return;
        const level = levelAt(e);
        if (level === dragFrom && !dragMoved) return;
        dragMoved = true;
        onRangeChange({ from: Math.min(dragFrom, level), to: Math.max(dragFrom, level) });
    }

    function handlePointerUp() {
        if (dragFrom === null) return;
        if (!dragMoved) onRangeChange?.(null);
        dragFrom = null;
    }

    /**
     * Channels blend with `screen`, so three overlapping give gray as in Photoshop. Pure 255 is
     * reduced to 64 on the other axes, or the overlap would turn white.
     */
    const CHANNELS = [
        { key: 'red', color: 'rgb(255, 64, 64)' },
        { key: 'green', color: 'rgb(64, 255, 64)' },
        { key: 'blue', color: 'rgb(64, 128, 255)' }
    ] as const;

    function path(values: Uint32Array, peak: number): string {
        if (peak === 0) return '';
        const step = width / 255;
        // Logarithmic, since one or two peak levels would flatten the rest on a linear scale.
        const scale = (value: number) => (Math.log1p(value) / Math.log1p(peak)) * height;

        let d = `M 0 ${height}`;
        for (let level = 0; level < 256; level += 1) {
            d += ` L ${(level * step).toFixed(2)} ${(height - scale(values[level])).toFixed(2)}`;
        }
        return `${d} L ${width} ${height} Z`;
    }

    let paths = $derived.by(() => {
        if (!histogram) return [];
        return CHANNELS.map((channel) => ({
            color: channel.color,
            d: path(histogram[channel.key], histogram.peak)
        }));
    });

    let lumaPath = $derived(histogram ? path(histogram.luma, histogram.peak) : '');
</script>

{#if histogram}
    <figure class="histogram">
        <svg
            viewBox="0 0 {width} {height}"
            preserveAspectRatio="none"
            role="img"
            aria-label={$t('histogram.title')}
            class:selectable={!!onRangeChange}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
        >
            {#if range}
                <rect
                    class="range"
                    x={(range.from / 255) * width}
                    y="0"
                    width={Math.max(1, ((range.to - range.from) / 255) * width)}
                    {height}
                />
            {/if}
            {#each [0.25, 0.5, 0.75] as fraction (fraction)}
                <line
                    x1={width * fraction}
                    y1="0"
                    x2={width * fraction}
                    y2={height}
                    class="grid-line"
                />
            {/each}
            <path class="luma" d={lumaPath} />
            {#each paths as channel (channel.color)}
                <path d={channel.d} fill={channel.color} class="channel" />
            {/each}
        </svg>
        <figcaption class="scale">
            <span>0</span>
            <span>128</span>
            <span>255</span>
        </figcaption>
    </figure>
{:else}
    <p class="empty">{$t('histogram.unavailable')}</p>
{/if}

<style>
    .histogram {
        margin: 0;
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    svg {
        display: block;
        width: 100%;
        height: 120px;
        background: var(--on-dark-scrim);
        border-radius: var(--radius-sm);
    }

    svg.selectable {
        cursor: col-resize;
        touch-action: none;
    }

    .range {
        fill: var(--on-dark-dim);
        opacity: 0.5;
    }

    .grid-line {
        stroke: var(--on-dark-dim);
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
    }

    .luma {
        fill: var(--on-dark-dim);
    }

    .channel {
        mix-blend-mode: screen;
        opacity: 0.75;
    }

    .scale {
        display: flex;
        justify-content: space-between;
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
        font-variant-numeric: tabular-nums;
    }

    .empty {
        margin: 0;
        font-size: var(--font-sm);
        color: var(--on-dark-muted);
    }
</style>
