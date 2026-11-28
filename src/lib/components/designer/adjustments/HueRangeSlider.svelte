<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import {
        hueBoundLabel,
        hueBoundsMask,
        hueBoundsZone,
        moveHueBounds,
        type HueBoundsPart
    } from './hueBounds';
    import type { HueBounds } from './types';

    /** Hue bounds slider: bars mark the full-weight edge, triangles the falloff edge. */
    interface Props {
        bounds: HueBounds;
        /** Bounds restored by a double click on the track. */
        resetBounds: HueBounds;
        onchange: (bounds: HueBounds) => void;
    }

    let { bounds, resetBounds, onchange }: Props = $props();

    const MARKERS: { part: HueBoundsPart; index: number; shape: 'bar' | 'triangle' }[] = [
        { part: 'start', index: 0, shape: 'triangle' },
        { part: 'fullStart', index: 1, shape: 'bar' },
        { part: 'fullEnd', index: 2, shape: 'bar' },
        { part: 'end', index: 3, shape: 'triangle' }
    ];

    let track: HTMLDivElement | undefined = $state();

    const labels = $derived(bounds.map(hueBoundLabel));

    function degreesPerPixel(): number {
        const width = track?.getBoundingClientRect().width ?? 0;
        return width > 0 ? 360 / width : 0;
    }

    /** The offset is measured from the press so per-step rounding does not accumulate. */
    function drag(event: PointerEvent, part: HueBoundsPart): void {
        if (event.button !== 0) return;
        event.preventDefault();
        const target = event.currentTarget as HTMLElement;
        target.setPointerCapture(event.pointerId);
        const from = event.clientX;
        const start = bounds;
        const scale = degreesPerPixel();
        const move = (moved: PointerEvent) => {
            const next = moveHueBounds(start, part, Math.round((moved.clientX - from) * scale));
            if (next.some((value, index) => value !== bounds[index])) onchange(next);
        };
        const up = () => {
            target.removeEventListener('pointermove', move);
            target.removeEventListener('pointerup', up);
            target.removeEventListener('pointercancel', up);
        };
        target.addEventListener('pointermove', move);
        target.addEventListener('pointerup', up);
        target.addEventListener('pointercancel', up);
    }

    function pressTrack(event: PointerEvent): void {
        const rect = track?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        const zone = hueBoundsZone(bounds, ((event.clientX - rect.left) / rect.width) * 360);
        if (zone) drag(event, zone);
    }

    function handleKeyDown(event: KeyboardEvent, part: HueBoundsPart): void {
        const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
        if (step === undefined) return;
        event.preventDefault();
        onchange(moveHueBounds(bounds, part, step * (event.shiftKey ? 10 : 1)));
    }
</script>

<div class="hue-range">
    <div class="readout" aria-hidden="true">
        <span>{labels[0]}°&thinsp;/&thinsp;{labels[1]}°</span>
        <span>{labels[2]}°&thinsp;\&thinsp;{labels[3]}°</span>
    </div>
    <div
        class="track"
        bind:this={track}
        role="group"
        aria-label={$t('designer.adjustments.hueBounds.label')}
        onpointerdown={pressTrack}
        ondblclick={() => onchange(resetBounds)}
    >
        <div class="band" style:mask-image={hueBoundsMask(bounds)}></div>
        {#each MARKERS as { part, index, shape } (part)}
            <div
                class="marker {shape}"
                style:--at={labels[index] / 360}
                role="slider"
                tabindex="0"
                aria-label={$t(`designer.adjustments.hueBounds.${part}`)}
                aria-valuemin={0}
                aria-valuemax={359}
                aria-valuenow={labels[index]}
                aria-valuetext="{labels[index]}°"
                onpointerdown={(event) => {
                    event.stopPropagation();
                    drag(event, part);
                }}
                onkeydown={(event) => handleKeyDown(event, part)}
            >
                {#if shape === 'triangle'}
                    <svg viewBox="0 0 8 6" aria-hidden="true">
                        <polygon points="4,0 8,6 0,6" />
                    </svg>
                {/if}
            </div>
        {/each}
    </div>
</div>

<style>
    .hue-range {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .readout {
        display: flex;
        justify-content: space-between;
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        color: var(--text-secondary);
    }

    /* The track is as wide as the Before/After bars, so a position maps to the same hue. */
    .track {
        position: relative;
        height: 14px;
        border-radius: var(--radius-xs);
        background: var(--slider-track, var(--bg-tertiary));
        cursor: grab;
        touch-action: none;
    }

    .track:active {
        cursor: grabbing;
    }

    .band {
        position: absolute;
        inset: 0 0 6px;
        border-radius: var(--radius-xs);
        background: var(--text-muted);
        pointer-events: none;
    }

    .marker {
        position: absolute;
        left: calc(var(--at) * 100%);
        cursor: ew-resize;
        transform: translateX(-50%);
    }

    .marker.bar {
        top: 0;
        width: 7px;
        height: 8px;
    }

    .marker.bar::before {
        content: '';
        position: absolute;
        inset: 0 3px;
        background: var(--text-primary);
    }

    .marker.triangle {
        bottom: 0;
        width: 8px;
        height: 6px;
    }

    .marker svg {
        display: block;
        width: 100%;
        height: 100%;
    }

    .marker polygon {
        fill: var(--text-primary);
    }

    .marker:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }
</style>
