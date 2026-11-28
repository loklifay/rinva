<script lang="ts" module>
    import type { BlendIfRange } from '#lib/types/designer.js';

    export type BlendIfPoint = 'black' | 'white';
    export type BlendIfHalf = 0 | 1;

    const MIN = 0;
    const MAX = 255;

    /** Range a point half may occupy to keep `black[0] ≤ black[1] ≤ white[0] ≤ white[1]`. */
    export function blendIfBounds(
        range: BlendIfRange,
        point: BlendIfPoint,
        half: BlendIfHalf
    ): { min: number; max: number } {
        const order = [...range.black, ...range.white];
        const index = (point === 'black' ? 0 : 2) + half;
        return { min: order[index - 1] ?? MIN, max: order[index + 1] ?? MAX };
    }

    /** Moves `half` of `point` to `to`; with `together` both halves move. */
    export function moveBlendIf(
        range: BlendIfRange,
        point: BlendIfPoint,
        half: BlendIfHalf,
        to: number,
        together: boolean
    ): BlendIfRange {
        const pair: [number, number] = [...range[point]];
        if (together) {
            const low = blendIfBounds(range, point, 0).min;
            const high = blendIfBounds(range, point, 1).max;
            const value = Math.round(Math.min(high, Math.max(low, to)));
            return { ...range, [point]: [value, value] };
        }
        const { min, max } = blendIfBounds(range, point, half);
        pair[half] = Math.round(Math.min(max, Math.max(min, to)));
        return { ...range, [point]: pair };
    }
</script>

<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import type { BlendIfChannelKey } from '#lib/types/designer.js';

    interface Props {
        label: string;
        /** Channel the scale is drawn for, from black to the channel's pure colour. */
        channel: BlendIfChannelKey;
        value: BlendIfRange;
        onchange: (value: BlendIfRange) => void;
    }

    let { label, channel, value, onchange }: Props = $props();

    /** Document channel colours, independent of the theme. */
    const CHANNEL_COLORS: Record<BlendIfChannelKey, string> = {
        gray: '#ffffff',
        red: '#ff0000',
        green: '#00ff00',
        blue: '#0000ff'
    };

    const HALVES: { point: BlendIfPoint; half: BlendIfHalf; key: string }[] = [
        { point: 'black', half: 0, key: 'layers.fx.blendIfBlackFrom' },
        { point: 'black', half: 1, key: 'layers.fx.blendIfBlackTo' },
        { point: 'white', half: 0, key: 'layers.fx.blendIfWhiteFrom' },
        { point: 'white', half: 1, key: 'layers.fx.blendIfWhiteTo' }
    ];

    let track: HTMLDivElement | undefined = $state();

    const joined = (range: BlendIfRange, point: BlendIfPoint) =>
        range[point][0] === range[point][1];

    const readout = (pair: [number, number]) =>
        pair[0] === pair[1] ? String(pair[0]) : `${pair[0]}/${pair[1]}`;

    function valueAt(clientX: number): number {
        const rect = track?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return MIN;
        return ((clientX - rect.left) / rect.width) * MAX;
    }

    /**
     * Photoshop behaviour: a joined point moves whole, Alt splits it. With Alt on a joined point,
     * the first step's direction picks the half.
     */
    function grab(event: MouseEvent, point: BlendIfPoint, grabbed: BlendIfHalf): void {
        if (event.button !== 0) return;
        event.preventDefault();
        (event.currentTarget as HTMLElement).focus();
        const start = value;
        const wasJoined = joined(start, point);
        const together = wasJoined && !event.altKey;
        let half: BlendIfHalf | null = wasJoined && !together ? null : grabbed;
        const move = (moved: MouseEvent) => {
            const to = valueAt(moved.clientX);
            if (half === null) {
                if (to === start[point][0]) return;
                half = to > start[point][0] ? 1 : 0;
            }
            onchange(moveBlendIf(value, point, half, to, together));
        };
        const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
    }

    function handleKeyDown(event: KeyboardEvent, point: BlendIfPoint, half: BlendIfHalf): void {
        const step = event.shiftKey ? 10 : 1;
        const current = value[point][half];
        let to: number;
        switch (event.key) {
            case 'ArrowLeft':
            case 'ArrowDown':
                to = current - step;
                break;
            case 'ArrowRight':
            case 'ArrowUp':
                to = current + step;
                break;
            case 'Home':
                to = MIN;
                break;
            case 'End':
                to = MAX;
                break;
            default:
                return;
        }
        event.preventDefault();
        const together = joined(value, point) && !event.altKey;
        onchange(moveBlendIf(value, point, half, to, together));
    }
</script>

<div class="blend-if">
    <div class="blend-if-header">
        <span class="blend-if-label">{label}</span>
        <span class="blend-if-values" aria-hidden="true">
            {readout(value.black)}&ensp;{readout(value.white)}
        </span>
    </div>
    <div
        class="blend-if-track"
        bind:this={track}
        style:--blend-if-end={CHANNEL_COLORS[channel]}
    ></div>
    <div class="blend-if-thumbs">
        {#each HALVES as { point, half, key } (key)}
            {@const bounds = blendIfBounds(value, point, half)}
            <div
                class="blend-if-thumb {point}"
                class:low={half === 0}
                class:high={half === 1}
                style:--at={value[point][half] / MAX}
                role="slider"
                tabindex="0"
                aria-label="{label}: {$t(key)}"
                aria-valuemin={bounds.min}
                aria-valuemax={bounds.max}
                aria-valuenow={value[point][half]}
                onmousedown={(event) => grab(event, point, half)}
                onkeydown={(event) => handleKeyDown(event, point, half)}
            >
                <svg viewBox="0 0 6 10" aria-hidden="true">
                    <polygon points={half === 0 ? '6,0 6,10 0,10' : '0,0 6,10 0,10'} />
                </svg>
            </div>
        {/each}
    </div>
</div>

<style>
    .blend-if {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .blend-if-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: var(--font-md);
    }

    .blend-if-label {
        color: var(--text-secondary);
    }

    .blend-if-values {
        font-variant-numeric: tabular-nums;
        color: var(--text-primary);
    }

    .blend-if-track {
        height: 10px;
        margin: 0 6px;
        border: 1px solid var(--border);
        background: linear-gradient(to right, #000000, var(--blend-if-end));
    }

    /* Triangle halves overhang the track by their width; the track and thumb row margins match. */
    .blend-if-thumbs {
        position: relative;
        height: 12px;
        margin: 0 6px;
    }

    .blend-if-thumb {
        position: absolute;
        top: 0;
        left: calc(var(--at) * 100%);
        width: 6px;
        height: 12px;
        cursor: ew-resize;
    }

    .blend-if-thumb.low {
        transform: translateX(-100%);
    }

    .blend-if-thumb svg {
        display: block;
        width: 100%;
        height: 100%;
    }

    .blend-if-thumb polygon {
        stroke: var(--text-primary);
        stroke-width: 0.8;
    }

    .blend-if-thumb.black polygon {
        fill: var(--bg-primary);
    }

    .blend-if-thumb.white polygon {
        fill: var(--text-primary);
    }

    .blend-if-thumb:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }
</style>
