<script lang="ts">
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { chromePalette } from './chromePalette';
    import { docMatrix } from './viewTransform';

    interface Props {
        canvasWidth: number;
        canvasHeight: number;
        /** A guide was placed; the canvas records the history step. */
        onGuideAdded?: () => void;
    }

    let { canvasWidth, canvasHeight, onGuideAdded }: Props = $props();

    const view = $derived(designerStore.view());
    const zoom = $derived(view.zoom);
    /** Rulers hide on a rotated view, where document axes do not follow the window edges. */
    const visible = $derived(designerStore.state.rulersVisible && view.rotation === 0);

    let hRulerCanvas: HTMLCanvasElement | undefined = $state();
    let vRulerCanvas: HTMLCanvasElement | undefined = $state();
    let containerEl: HTMLElement | undefined = $state();
    let containerW = $state(0);
    let containerH = $state(0);

    /** Where the guide lands if the button is released now. */
    let pending = $state<{ orientation: 'horizontal' | 'vertical'; position: number } | null>(null);

    const RULER_SIZE = 20;

    const hRulerWidth = $derived(Math.max(0, containerW - RULER_SIZE));
    const vRulerHeight = $derived(Math.max(0, containerH - RULER_SIZE));

    function getTickInterval(z: number): number {
        if (z >= 8) return 10;
        if (z >= 4) return 25;
        if (z >= 2) return 50;
        if (z >= 1) return 100;
        if (z >= 0.5) return 200;
        return 500;
    }

    $effect(() => {
        const el = containerEl?.parentElement;
        if (!el) return;
        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                containerW = entry.contentRect.width;
                containerH = entry.contentRect.height;
            }
        });
        observer.observe(el);
        containerW = el.clientWidth;
        containerH = el.clientHeight;
        return () => observer.disconnect();
    });

    $effect(() => {
        if (!visible) return;
        void view;
        void canvasWidth;
        void canvasHeight;
        drawHorizontalRuler();
        drawVerticalRuler();
    });

    /** Raster size comes from the ruler's own CSS box, which is narrower than the container. */
    function prepare(
        canvas: HTMLCanvasElement,
        cssWidth: number,
        cssHeight: number
    ): CanvasRenderingContext2D | null {
        const ratio = window.devicePixelRatio || 1;
        const width = Math.max(1, Math.round(cssWidth * ratio));
        const height = Math.max(1, Math.round(cssHeight * ratio));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;

        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.clearRect(0, 0, cssWidth, cssHeight);
        ctx.fillStyle = chromePalette(canvas).background;
        ctx.fillRect(0, 0, cssWidth, cssHeight);
        return ctx;
    }

    /**
     * Document axis along the ruler strip: position of pixel zero and screen pixels per
     * document pixel. The step is negative on a mirrored view.
     */
    function documentAxis(axis: 'x' | 'y'): { origin: number; step: number } {
        const [a, , , d, e, f] = docMatrix({
            ...view,
            centerX: containerW / 2,
            centerY: containerH / 2
        });
        return axis === 'x'
            ? { origin: e - RULER_SIZE, step: a }
            : { origin: f - RULER_SIZE, step: d };
    }

    /** Ticks visible on a strip of `length`, in document pixels. */
    function tickRange(
        axis: { origin: number; step: number },
        length: number,
        interval: number
    ): { first: number; last: number } {
        const from = -axis.origin / axis.step;
        const to = (length - axis.origin) / axis.step;
        return {
            first: Math.floor(Math.min(from, to) / interval) * interval,
            last: Math.ceil(Math.max(from, to) / interval) * interval
        };
    }

    function drawHorizontalRuler() {
        if (!hRulerCanvas || hRulerWidth <= 0) return;
        const ctx = prepare(hRulerCanvas, hRulerWidth, RULER_SIZE);
        if (!ctx) return;

        const interval = getTickInterval(zoom);
        const axis = documentAxis('x');

        const palette = chromePalette(hRulerCanvas);
        ctx.strokeStyle = palette.tick;
        ctx.fillStyle = palette.text;
        ctx.font = '9px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.lineWidth = 1;

        const { first, last } = tickRange(axis, hRulerWidth, interval);

        for (let px = first; px <= last; px += interval) {
            const x = Math.round(axis.origin + px * axis.step) + 0.5;
            if (x < 0 || x > hRulerWidth) continue;

            const major = px % (interval * 5) === 0;
            ctx.beginPath();
            ctx.moveTo(x, RULER_SIZE);
            ctx.lineTo(x, major ? 0 : RULER_SIZE - 6);
            ctx.stroke();
            if (major) ctx.fillText(String(px), x, 9);
        }

        ctx.strokeStyle = palette.edge;
        ctx.beginPath();
        ctx.moveTo(0, RULER_SIZE - 0.5);
        ctx.lineTo(hRulerWidth, RULER_SIZE - 0.5);
        ctx.stroke();
    }

    function drawVerticalRuler() {
        if (!vRulerCanvas || vRulerHeight <= 0) return;
        const ctx = prepare(vRulerCanvas, RULER_SIZE, vRulerHeight);
        if (!ctx) return;

        const interval = getTickInterval(zoom);
        const axis = documentAxis('y');

        const palette = chromePalette(vRulerCanvas);
        ctx.strokeStyle = palette.tick;
        ctx.fillStyle = palette.text;
        ctx.font = '9px system-ui, sans-serif';
        ctx.lineWidth = 1;

        const { first, last } = tickRange(axis, vRulerHeight, interval);

        for (let px = first; px <= last; px += interval) {
            const y = Math.round(axis.origin + px * axis.step) + 0.5;
            if (y < 0 || y > vRulerHeight) continue;

            const major = px % (interval * 5) === 0;
            ctx.beginPath();
            ctx.moveTo(RULER_SIZE, y);
            ctx.lineTo(major ? 0 : RULER_SIZE - 6, y);
            ctx.stroke();

            if (major) {
                ctx.save();
                ctx.translate(9, y);
                ctx.rotate(-Math.PI / 2);
                ctx.textAlign = 'center';
                ctx.fillText(String(px), 0, 0);
                ctx.restore();
            }
        }

        ctx.strokeStyle = palette.edge;
        ctx.beginPath();
        ctx.moveTo(RULER_SIZE - 0.5, 0);
        ctx.lineTo(RULER_SIZE - 0.5, vRulerHeight);
        ctx.stroke();
    }

    let stopDrag: (() => void) | null = null;

    function startGuideDrag(orientation: 'horizontal' | 'vertical', event: MouseEvent) {
        event.preventDefault();
        stopDrag?.();

        const container = containerEl?.parentElement;
        if (!container) return;
        const rect = container.getBoundingClientRect();

        const positionAt = (e: MouseEvent): number => {
            if (orientation === 'horizontal') {
                const axis = documentAxis('y');
                return (e.clientY - rect.top - RULER_SIZE - axis.origin) / axis.step;
            }
            const axis = documentAxis('x');
            return (e.clientX - rect.left - RULER_SIZE - axis.origin) / axis.step;
        };

        const limit = orientation === 'horizontal' ? canvasHeight : canvasWidth;

        const onMove = (e: MouseEvent) => {
            e.preventDefault();
            const position = positionAt(e);
            pending =
                position >= 0 && position <= limit
                    ? { orientation, position: Math.round(position) }
                    : null;
        };

        const onUp = (e: MouseEvent) => {
            const position = positionAt(e);
            if (position >= 0 && position <= limit) {
                designerStore.addGuide(orientation, Math.round(position));
                onGuideAdded?.();
            }
            pending = null;
            stopDrag?.();
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        stopDrag = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            stopDrag = null;
        };

        onMove(event);
    }

    $effect(() => () => stopDrag?.());

    const pendingStyle = $derived.by(() => {
        if (!pending) return '';
        if (pending.orientation === 'horizontal') {
            const axis = documentAxis('y');
            const y = RULER_SIZE + axis.origin + pending.position * axis.step;
            return `left:${RULER_SIZE}px;right:0;top:${y}px;height:1px;`;
        }
        const axis = documentAxis('x');
        const x = RULER_SIZE + axis.origin + pending.position * axis.step;
        return `top:${RULER_SIZE}px;bottom:0;left:${x}px;width:1px;`;
    });
</script>

<div bind:this={containerEl} class="rulers-anchor">
    {#if visible}
        <canvas
            bind:this={hRulerCanvas}
            class="ruler ruler-horizontal"
            onmousedown={(e) => startGuideDrag('horizontal', e)}
        ></canvas>
        <canvas
            bind:this={vRulerCanvas}
            class="ruler ruler-vertical"
            onmousedown={(e) => startGuideDrag('vertical', e)}
        ></canvas>
        <div class="ruler-corner"></div>
        {#if pending}
            <div class="guide-preview" style={pendingStyle}></div>
        {/if}
    {/if}
</div>

<style>
    .rulers-anchor {
        position: absolute;
        inset: 0;
        pointer-events: none;
        z-index: 10;
    }

    .ruler {
        position: absolute;
        z-index: 10;
        cursor: crosshair;
        pointer-events: auto;
    }

    .ruler-horizontal {
        top: 0;
        left: 20px;
        width: calc(100% - 20px);
        height: 20px;
    }

    .ruler-vertical {
        top: 20px;
        left: 0;
        width: 20px;
        height: calc(100% - 20px);
    }

    .ruler-corner {
        position: absolute;
        top: 0;
        left: 0;
        width: 20px;
        height: 20px;
        background: var(--designer-chrome-bg);
        border-right: 1px solid var(--on-dark-border);
        border-bottom: 1px solid var(--on-dark-border);
        z-index: 11;
    }

    .guide-preview {
        position: absolute;
        z-index: 12;
        background: var(--designer-guide);
        pointer-events: none;
    }
</style>
