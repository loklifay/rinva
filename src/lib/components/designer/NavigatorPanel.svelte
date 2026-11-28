<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { PixelRect } from '#lib/types/designer.js';
    import DesignerSlider from './DesignerSlider.svelte';
    import { sliderToZoom, zoomToSlider } from './viewTransform';
    import { actualPercent } from '#lib/stores/uiScale.svelte.js';

    interface Props {
        /** Downscaled document copy; `null` until one exists. */
        preview: OffscreenCanvas | null;
        /** Visible part of the document, in document pixels. */
        viewport: PixelRect | null;
        onCenter: (x: number, y: number) => void;
        embedded?: boolean;
    }

    let { preview, viewport, onCenter, embedded = false }: Props = $props();

    let boxRef: HTMLDivElement | undefined = $state();
    let previewRef: HTMLCanvasElement | undefined = $state();
    let dragging = $state(false);

    $effect(() => {
        const canvas = previewRef;
        if (!canvas || !preview) return;
        canvas.width = preview.width;
        canvas.height = preview.height;
        canvas.getContext('2d')?.drawImage(preview, 0, 0);
    });

    const width = $derived(designerStore.state.canvasWidth);
    const height = $derived(designerStore.state.canvasHeight);

    const frame = $derived.by(() => {
        if (!viewport || width === 0 || height === 0) return null;
        return {
            left: (Math.max(0, viewport.x) / width) * 100,
            top: (Math.max(0, viewport.y) / height) * 100,
            width: (Math.min(width, viewport.width) / width) * 100,
            height: (Math.min(height, viewport.height) / height) * 100
        };
    });

    function centerAt(event: PointerEvent): void {
        const rect = boxRef?.getBoundingClientRect();
        if (!rect || rect.width === 0 || rect.height === 0) return;
        onCenter(
            ((event.clientX - rect.left) / rect.width) * width,
            ((event.clientY - rect.top) / rect.height) * height
        );
    }

    function handlePointerDown(event: PointerEvent): void {
        if (event.button !== 0) return;
        dragging = true;
        boxRef?.setPointerCapture(event.pointerId);
        centerAt(event);
    }

    function handleKeyDown(event: KeyboardEvent): void {
        if (!viewport) return;
        const step = event.shiftKey ? viewport.width / 2 : viewport.width / 8;
        const centerX = viewport.x + viewport.width / 2;
        const centerY = viewport.y + viewport.height / 2;
        switch (event.key) {
            case 'ArrowLeft':
                event.preventDefault();
                onCenter(centerX - step, centerY);
                return;
            case 'ArrowRight':
                event.preventDefault();
                onCenter(centerX + step, centerY);
                return;
            case 'ArrowUp':
                event.preventDefault();
                onCenter(centerX, centerY - step);
                return;
            case 'ArrowDown':
                event.preventDefault();
                onCenter(centerX, centerY + step);
                return;
        }
    }
</script>

<div class="navigator-panel" class:embedded>
    <div
        bind:this={boxRef}
        class="navigator-box"
        role="button"
        tabindex="0"
        aria-label={$t('designer.navigator.viewport')}
        style:aspect-ratio={width > 0 && height > 0 ? `${width} / ${height}` : '1'}
        onpointerdown={handlePointerDown}
        onpointermove={(event) => dragging && centerAt(event)}
        onpointerup={(event) => {
            dragging = false;
            boxRef?.releasePointerCapture(event.pointerId);
        }}
        onpointercancel={() => (dragging = false)}
        onkeydown={handleKeyDown}
    >
        {#if preview}
            <canvas bind:this={previewRef} aria-hidden="true"></canvas>
        {/if}
        {#if frame}
            <div
                class="viewport-frame"
                style:left="{frame.left}%"
                style:top="{frame.top}%"
                style:width="{frame.width}%"
                style:height="{frame.height}%"
            ></div>
        {/if}
    </div>

    <DesignerSlider
        value={zoomToSlider(designerStore.state.zoom)}
        min={0}
        max={100}
        step={0.1}
        label={$t('designer.statusBar.zoom')}
        format={(value) => `${actualPercent(sliderToZoom(value))}%`}
        onchange={(value) => designerStore.setZoom(sliderToZoom(value))}
    />
</div>

<style>
    .navigator-panel {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        padding: var(--space-sm);
        background: var(--fullscreen-panel-bg);
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: var(--radius-lg);
    }

    .navigator-panel.embedded {
        background: none;
        border: none;
        border-radius: 0;
    }

    .navigator-box {
        position: relative;
        width: 100%;
        max-height: 180px;
        background: var(--on-dark-scrim-soft);
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: var(--radius-sm);
        overflow: hidden;
        cursor: pointer;
        touch-action: none;
    }

    .navigator-box:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
    }

    .navigator-box canvas {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: contain;
    }

    .viewport-frame {
        position: absolute;
        border: 1px solid var(--accent);
        background: var(--on-dark-fill);
        pointer-events: none;
    }
</style>
