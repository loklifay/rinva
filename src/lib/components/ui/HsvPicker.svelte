<script lang="ts">
    /**
     * HSV rather than HSL: the top-right corner of the square is the pure hue, as in Photoshop.
     */
    import { hsvKeepingHue, hsvToHex, clamp01, type Hsv } from '#lib/services/color.js';

    interface Props {
        /** Color as `#rrggbb`. */
        value: string;
        /**
         * Last meaningful hue (`hsvKeepingHue`). The owner binds it when an H field sits beside the
         * picker so both remember the same hue for grays. `null` derives the hue from the color.
         */
        hue?: number | null;
        areaLabel: string;
        hueLabel: string;
        onchange: (hex: string) => void;
        /** End of a gesture (mouse or key released); `onchange` fires on every move. */
        oncommit?: (hex: string) => void;
    }

    let { value, hue = $bindable(null), areaLabel, hueLabel, onchange, oncommit }: Props = $props();

    const hsv = $derived(hsvKeepingHue(value, hue));

    let areaRef: HTMLDivElement | undefined = $state();

    /** Color emitted since the gesture began; `null` if it has changed nothing yet. */
    let pending: string | null = null;

    function emit(next: Hsv) {
        hue = next.h;
        pending = hsvToHex(next);
        onchange(pending);
    }

    function commit() {
        if (pending !== null) oncommit?.(pending);
        pending = null;
    }

    /** Listeners are on the window, so leaving the square does not end the gesture. */
    function drag(onMove: (event: MouseEvent) => void) {
        const move = (event: MouseEvent) => onMove(event);
        const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
            commit();
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
    }

    function areaFromEvent(event: MouseEvent) {
        if (!areaRef) return;
        const rect = areaRef.getBoundingClientRect();
        emit({
            h: hsv.h,
            s: clamp01((event.clientX - rect.left) / rect.width),
            v: clamp01(1 - (event.clientY - rect.top) / rect.height)
        });
    }

    function hueFromEvent(event: MouseEvent, el: HTMLElement) {
        const rect = el.getBoundingClientRect();
        const h = Math.max(0, Math.min(360, ((event.clientY - rect.top) / rect.height) * 360));
        emit({ ...hsv, h });
    }

    function handleAreaKeyDown(event: KeyboardEvent) {
        const step = event.shiftKey ? 0.1 : 0.01;
        let { s, v } = hsv;
        switch (event.key) {
            case 'ArrowLeft':
                s -= step;
                break;
            case 'ArrowRight':
                s += step;
                break;
            case 'ArrowUp':
                v += step;
                break;
            case 'ArrowDown':
                v -= step;
                break;
            case 'Home':
                s = 0;
                break;
            case 'End':
                s = 1;
                break;
            default:
                return;
        }
        event.preventDefault();
        emit({ h: hsv.h, s: clamp01(s), v: clamp01(v) });
    }

    function handleHueKeyDown(event: KeyboardEvent) {
        const step = event.shiftKey ? 10 : 1;
        let h = hsv.h;
        switch (event.key) {
            case 'ArrowUp':
            case 'ArrowLeft':
                h -= step;
                break;
            case 'ArrowDown':
            case 'ArrowRight':
                h += step;
                break;
            case 'Home':
                h = 0;
                break;
            case 'End':
                h = 359;
                break;
            default:
                return;
        }
        event.preventDefault();
        emit({ ...hsv, h: ((h % 360) + 360) % 360 });
    }
</script>

<div class="hsv-picker">
    <div
        class="hsv-area"
        bind:this={areaRef}
        onmousedown={(event) => {
            areaFromEvent(event);
            drag(areaFromEvent);
        }}
        onkeydown={handleAreaKeyDown}
        onkeyup={commit}
        style:background-color={hsvToHex({ h: hsv.h, s: 1, v: 1 })}
        role="slider"
        tabindex="0"
        aria-label={areaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsv.s * 100)}
        aria-valuetext="S {Math.round(hsv.s * 100)}% · V {Math.round(hsv.v * 100)}%"
    >
        <div class="hsv-white"></div>
        <div class="hsv-black"></div>
        <div class="hsv-cursor" style="left: {hsv.s * 100}%; top: {(1 - hsv.v) * 100}%"></div>
    </div>
    <div
        class="hue-bar"
        onmousedown={(event) => {
            const el = event.currentTarget;
            hueFromEvent(event, el);
            drag((moved) => hueFromEvent(moved, el));
        }}
        onkeydown={handleHueKeyDown}
        onkeyup={commit}
        role="slider"
        tabindex="0"
        aria-label={hueLabel}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={359}
        aria-valuenow={Math.round(hsv.h)}
    >
        <div class="hue-cursor" style="top: {(hsv.h / 360) * 100}%"></div>
    </div>
</div>

<style>
    .hsv-picker {
        display: flex;
        gap: var(--space-xs);
    }

    .hsv-area {
        flex: 1;
        aspect-ratio: 1;
        position: relative;
        border-radius: var(--radius-sm);
        overflow: hidden;
        cursor: crosshair;
    }

    /* Literal colors: here color is a coordinate value, not a theme token. Cursors are white with
       a black edge because any color can sit beneath them. */
    .hsv-white {
        position: absolute;
        inset: 0;
        background: linear-gradient(to right, #fff, transparent);
    }

    .hsv-black {
        position: absolute;
        inset: 0;
        background: linear-gradient(to top, #000, transparent);
    }

    .hsv-cursor {
        position: absolute;
        width: 12px;
        height: 12px;
        border: 2px solid white;
        border-radius: var(--radius-round);
        box-shadow:
            0 0 0 1px rgba(0, 0, 0, 0.4),
            inset 0 0 0 1px rgba(0, 0, 0, 0.2);
        transform: translate(-50%, -50%);
        pointer-events: none;
    }

    .hue-bar {
        width: 18px;
        border-radius: var(--radius-sm);
        position: relative;
        cursor: pointer;
        background: linear-gradient(
            to bottom,
            hsl(0, 100%, 50%),
            hsl(60, 100%, 50%),
            hsl(120, 100%, 50%),
            hsl(180, 100%, 50%),
            hsl(240, 100%, 50%),
            hsl(300, 100%, 50%),
            hsl(360, 100%, 50%)
        );
    }

    .hue-cursor {
        position: absolute;
        left: -1px;
        right: -1px;
        height: 4px;
        border: 1.5px solid white;
        border-radius: var(--radius-xs);
        box-shadow: 0 0 2px rgba(0, 0, 0, 0.5);
        transform: translateY(-50%);
        pointer-events: none;
    }
</style>
