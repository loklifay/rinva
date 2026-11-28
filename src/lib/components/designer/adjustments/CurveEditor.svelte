<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { curveLut } from './apply';
    import type { CurvePoint } from './types';

    interface Props {
        points: CurvePoint[];
        onchange: (points: CurvePoint[]) => void;
    }

    let { points, onchange }: Props = $props();

    /** Side of the plot in document pixels: one point per channel value. */
    const SIDE = 256;
    /** Pointer hit radius of a node. */
    const GRAB = 10;

    let boxRef: HTMLDivElement | undefined = $state();
    let dragging = $state<number | null>(null);
    let selected = $state(0);

    const sorted = $derived([...points].sort((a, b) => a.input - b.input));
    const lut = $derived(curveLut(sorted));

    /** Polyline over all 256 table steps, so the drawn curve is the one the correction uses. */
    const curvePath = $derived(
        Array.from(lut, (value, input) => `${input},${SIDE - 1 - value}`).join(' ')
    );

    function pointerValue(event: PointerEvent): CurvePoint {
        const rect = boxRef?.getBoundingClientRect();
        if (!rect) return { input: 0, output: 0 };
        const x = ((event.clientX - rect.left) / rect.width) * (SIDE - 1);
        const y = ((event.clientY - rect.top) / rect.height) * (SIDE - 1);
        return {
            input: Math.round(Math.min(SIDE - 1, Math.max(0, x))),
            output: Math.round(Math.min(SIDE - 1, Math.max(0, SIDE - 1 - y)))
        };
    }

    function nearestIndex(target: CurvePoint): number | null {
        const rect = boxRef?.getBoundingClientRect();
        if (!rect) return null;
        const scale = rect.width / (SIDE - 1);
        let best: number | null = null;
        let bestDistance = GRAB / scale;
        for (const [index, point] of sorted.entries()) {
            const distance = Math.hypot(point.input - target.input, point.output - target.output);
            if (distance <= bestDistance) {
                best = index;
                bestDistance = distance;
            }
        }
        return best;
    }

    /** Nodes stay sorted by input; the end nodes pin the scale ends and keep their input. */
    function commit(next: CurvePoint[]): void {
        onchange([...next].sort((a, b) => a.input - b.input));
    }

    function handlePointerDown(event: PointerEvent): void {
        if (event.button !== 0) return;
        const value = pointerValue(event);
        const hit = nearestIndex(value);
        const next = [...sorted];

        if (hit === null) {
            next.push(value);
            commit(next);
            selected = next.filter((point) => point.input < value.input).length;
            dragging = selected;
        } else {
            selected = hit;
            dragging = hit;
        }

        boxRef?.setPointerCapture(event.pointerId);
        event.preventDefault();
    }

    function handlePointerMove(event: PointerEvent): void {
        if (dragging === null) return;
        const value = pointerValue(event);
        const next = [...sorted];
        const isEdge = dragging === 0 || dragging === next.length - 1;
        next[dragging] = isEdge ? { input: next[dragging].input, output: value.output } : value;
        commit(next);
    }

    function handlePointerUp(event: PointerEvent): void {
        if (dragging === null) return;
        dragging = null;
        boxRef?.releasePointerCapture(event.pointerId);
    }

    function removeSelected(): void {
        if (sorted.length <= 2 || selected === 0 || selected === sorted.length - 1) return;
        const next = sorted.filter((_, index) => index !== selected);
        selected = Math.max(0, selected - 1);
        commit(next);
    }

    function nudge(deltaInput: number, deltaOutput: number): void {
        const next = [...sorted];
        const point = next[selected];
        if (!point) return;
        const isEdge = selected === 0 || selected === next.length - 1;
        next[selected] = {
            input: isEdge ? point.input : Math.min(SIDE - 1, Math.max(0, point.input + deltaInput)),
            output: Math.min(SIDE - 1, Math.max(0, point.output + deltaOutput))
        };
        commit(next);
    }

    function handleKeyDown(event: KeyboardEvent): void {
        const step = event.shiftKey ? 10 : 1;
        switch (event.key) {
            case 'ArrowUp':
                event.preventDefault();
                nudge(0, step);
                return;
            case 'ArrowDown':
                event.preventDefault();
                nudge(0, -step);
                return;
            case 'ArrowLeft':
                event.preventDefault();
                if (event.altKey) nudge(-step, 0);
                else selected = Math.max(0, selected - 1);
                return;
            case 'ArrowRight':
                event.preventDefault();
                if (event.altKey) nudge(step, 0);
                else selected = Math.min(sorted.length - 1, selected + 1);
                return;
            case 'Delete':
            case 'Backspace':
                event.preventDefault();
                removeSelected();
                return;
        }
    }
</script>

<div
    bind:this={boxRef}
    class="curve-box"
    role="slider"
    tabindex="0"
    aria-label={$t('designer.adjustments.curveEditor')}
    aria-valuemin={0}
    aria-valuemax={SIDE - 1}
    aria-valuenow={sorted[selected]?.output ?? 0}
    aria-valuetext={$t('designer.adjustments.curvePoint', {
        values: {
            input: sorted[selected]?.input ?? 0,
            output: sorted[selected]?.output ?? 0
        }
    })}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onkeydown={handleKeyDown}
>
    <svg viewBox="0 0 {SIDE} {SIDE}" preserveAspectRatio="none" aria-hidden="true">
        <g class="grid">
            {#each [0.25, 0.5, 0.75] as fraction (fraction)}
                <line x1={SIDE * fraction} y1="0" x2={SIDE * fraction} y2={SIDE} />
                <line x1="0" y1={SIDE * fraction} x2={SIDE} y2={SIDE * fraction} />
            {/each}
        </g>
        <line class="diagonal" x1="0" y1={SIDE} x2={SIDE} y2="0" />
        <polyline class="curve" points={curvePath} />
        {#each sorted as point, index (index)}
            <circle
                class="node"
                class:selected={index === selected}
                cx={point.input}
                cy={SIDE - 1 - point.output}
                r="5"
            />
        {/each}
    </svg>
</div>

<p class="curve-hint">{$t('designer.adjustments.curveHint')}</p>

<style>
    .curve-box {
        position: relative;
        width: 100%;
        max-width: 256px;
        aspect-ratio: 1;
        background: var(--bg-secondary);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        cursor: crosshair;
        touch-action: none;
    }

    .curve-box:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
    }

    svg {
        display: block;
        width: 100%;
        height: 100%;
    }

    .grid line {
        stroke: var(--border);
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
    }

    .diagonal {
        stroke: var(--border-strong);
        stroke-width: 1;
        stroke-dasharray: 4 4;
        vector-effect: non-scaling-stroke;
    }

    .curve {
        fill: none;
        stroke: var(--accent);
        stroke-width: 2;
        vector-effect: non-scaling-stroke;
    }

    .node {
        fill: var(--bg-secondary);
        stroke: var(--accent);
        stroke-width: 2;
        vector-effect: non-scaling-stroke;
    }

    .node.selected {
        fill: var(--accent);
    }

    .curve-hint {
        margin: var(--space-2xs) 0 0;
        max-width: 256px;
        font-size: var(--font-sm);
        line-height: 1.4;
        color: var(--text-secondary);
    }
</style>
