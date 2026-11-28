<script lang="ts">
    import type { Attachment } from 'svelte/attachments';
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import type { DesignerPanelPoint } from '#lib/types/settings.js';
    import { rgbToHex } from '#lib/utils.js';
    import { clampToViewport, toFraction, toPixels } from './panelPlacement';
    import { fitReference, referencePixelAt, zoomReference } from './referenceView';
    import {
        REFERENCE_OPACITY,
        REFERENCE_SIZE,
        referenceWindows,
        type ReferenceWindow
    } from './referenceWindows.svelte';

    interface Props {
        reference: ReferenceWindow;
    }

    let { reference }: Props = $props();

    const WHEEL_ZOOM = 0.0015;
    const OPACITY_STEP = 10;

    let element: HTMLDivElement | undefined = $state();
    let headerHeight = $state(0);
    let frameWidth = $state(0);
    let frameHeight = $state(0);
    let viewport = $state({ width: window.innerWidth, height: window.innerHeight });
    /** Position and size while dragging, in window pixels, before they are saved to state. */
    let livePlace = $state<DesignerPanelPoint | null>(null);
    let liveSize = $state<{ width: number; height: number } | null>(null);
    let grab: { dx: number; dy: number } | null = null;
    let resizeFrom: { x: number; y: number; width: number; height: number } | null = null;
    let panFrom: { x: number; y: number; viewX: number; viewY: number } | null = null;

    const size = $derived.by(() => {
        const width = liveSize?.width ?? reference.width;
        const height = liveSize?.height ?? reference.height;
        return { width, height: reference.collapsed ? headerHeight : height };
    });

    const position = $derived(
        livePlace
            ? clampToViewport(livePlace, size, viewport)
            : toPixels(reference.place, size, viewport)
    );

    const imageSize = $derived({ width: reference.image.width, height: reference.image.height });

    $effect(() => {
        if (reference.view || frameWidth <= 0 || frameHeight <= 0) return;
        referenceWindows.update(reference.id, {
            view: fitReference(imageSize, { width: frameWidth, height: frameHeight })
        });
    });

    const showImage: Attachment<HTMLCanvasElement> = (canvas) => {
        canvas.width = reference.image.width;
        canvas.height = reference.image.height;
        canvas.getContext('2d')?.drawImage(reference.image, 0, 0);
    };

    function handleGripDown(event: PointerEvent): void {
        if (event.button !== 0 || reference.pinned) return;
        if ((event.target as HTMLElement).closest('button')) return;
        event.preventDefault();
        const rect = element?.getBoundingClientRect();
        const start = { x: rect?.left ?? 0, y: rect?.top ?? 0 };
        grab = { dx: event.clientX - start.x, dy: event.clientY - start.y };
        livePlace = start;
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }

    function handleGripMove(event: PointerEvent): void {
        if (!grab) return;
        livePlace = { x: event.clientX - grab.dx, y: event.clientY - grab.dy };
    }

    function handleGripUp(): void {
        if (!grab) return;
        grab = null;
        const point = livePlace;
        livePlace = null;
        if (point)
            referenceWindows.update(reference.id, { place: toFraction(point, size, viewport) });
    }

    function handleResizeDown(event: PointerEvent): void {
        if (event.button !== 0 || reference.pinned) return;
        event.preventDefault();
        event.stopPropagation();
        resizeFrom = {
            x: event.clientX,
            y: event.clientY,
            width: reference.width,
            height: reference.height
        };
        livePlace = { x: position.x, y: position.y };
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }

    function handleResizeMove(event: PointerEvent): void {
        if (!resizeFrom || !livePlace) return;
        liveSize = {
            width: Math.min(
                viewport.width - livePlace.x,
                Math.max(REFERENCE_SIZE.minWidth, resizeFrom.width + event.clientX - resizeFrom.x)
            ),
            height: Math.min(
                viewport.height - livePlace.y,
                Math.max(REFERENCE_SIZE.minHeight, resizeFrom.height + event.clientY - resizeFrom.y)
            )
        };
    }

    /**
     * Position is a fraction of the available travel, recomputed from the on-screen corner when
     * the window size changes.
     */
    function handleResizeUp(): void {
        if (!resizeFrom) return;
        resizeFrom = null;
        const next = liveSize;
        const corner = livePlace;
        liveSize = null;
        livePlace = null;
        if (!next || !corner) return;
        referenceWindows.update(reference.id, {
            width: next.width,
            height: next.height,
            place: toFraction(corner, next, viewport)
        });
    }

    function framePoint(event: MouseEvent): { x: number; y: number } {
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    /**
     * Colour from the sample. The eyedropper with Alt sets the background colour, as on the
     * canvas; for other tools Alt+click is the eyedropper and sets the foreground colour.
     */
    function pickColor(event: PointerEvent): void {
        const view = reference.view;
        if (!view) return;
        const pixel = referencePixelAt(view, framePoint(event), imageSize);
        if (!pixel) return;
        const data = reference.image
            .getContext('2d', { willReadFrequently: true })
            ?.getImageData(pixel.x, pixel.y, 1, 1).data;
        if (!data || data[3] === 0) return;
        const color = rgbToHex({ r: data[0], g: data[1], b: data[2] });
        const eyedropper = designerStore.state.currentTool === 'eyedropper';
        if (eyedropper && event.altKey) {
            designerStore.setBackgroundColor(color);
        } else {
            designerStore.setForegroundColor(color);
            designerStore.addRecentColor(color);
        }
    }

    function handleFrameDown(event: PointerEvent): void {
        if (event.button !== 0 || !reference.view) return;
        event.preventDefault();
        if (event.altKey || designerStore.state.currentTool === 'eyedropper') {
            pickColor(event);
            return;
        }
        panFrom = {
            x: event.clientX,
            y: event.clientY,
            viewX: reference.view.x,
            viewY: reference.view.y
        };
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }

    function handleFrameMove(event: PointerEvent): void {
        if (!panFrom || !reference.view) return;
        referenceWindows.update(reference.id, {
            view: {
                zoom: reference.view.zoom,
                x: panFrom.viewX + event.clientX - panFrom.x,
                y: panFrom.viewY + event.clientY - panFrom.y
            }
        });
    }

    function handleFrameUp(): void {
        panFrom = null;
    }

    function handleWheel(event: WheelEvent): void {
        if (!reference.view) return;
        event.preventDefault();
        referenceWindows.update(reference.id, {
            view: zoomReference(
                reference.view,
                framePoint(event),
                Math.exp(-event.deltaY * WHEEL_ZOOM)
            )
        });
    }

    function fit(): void {
        referenceWindows.update(reference.id, {
            view: fitReference(imageSize, { width: frameWidth, height: frameHeight })
        });
    }

    function toggleCollapsed(): void {
        const collapsed = !reference.collapsed;
        const next = {
            width: reference.width,
            height: collapsed ? headerHeight : reference.height
        };
        referenceWindows.update(reference.id, {
            collapsed,
            place: toFraction(position, next, viewport)
        });
    }

    function stepOpacity(): void {
        const next = reference.opacity - OPACITY_STEP;
        referenceWindows.update(reference.id, {
            opacity: next < REFERENCE_OPACITY.min ? REFERENCE_OPACITY.max : next
        });
    }
</script>

<svelte:window
    onresize={() => (viewport = { width: window.innerWidth, height: window.innerHeight })}
/>

<div
    bind:this={element}
    class="reference-window"
    class:pinned={reference.pinned}
    class:collapsed={reference.collapsed}
    role="dialog"
    aria-label={$t('designer.reference.title')}
    style:left="{position.x}px"
    style:top="{position.y}px"
    style:width="{size.width}px"
    style:height={reference.collapsed ? null : `${size.height}px`}
    style:opacity={reference.opacity / 100}
>
    <div
        class="reference-header"
        bind:offsetHeight={headerHeight}
        role="presentation"
        onpointerdown={handleGripDown}
        onpointermove={handleGripMove}
        onpointerup={handleGripUp}
        onpointercancel={handleGripUp}
    >
        <Icon name="image" size={13} />
        <span class="reference-title">{$t('designer.reference.title')}</span>
        <IconButton size={22} title={$t('designer.reference.fit')} onclick={fit}>
            <Icon name="fitMode" size={13} />
        </IconButton>
        <IconButton
            size={22}
            title={$t('designer.reference.opacity', { values: { value: reference.opacity } })}
            onclick={stepOpacity}
        >
            <Icon name="opacity" size={13} />
        </IconButton>
        <IconButton
            size={22}
            active={reference.pinned}
            title={$t('designer.reference.pin')}
            onclick={() => referenceWindows.update(reference.id, { pinned: !reference.pinned })}
        >
            <Icon name="lock" size={13} />
        </IconButton>
        <IconButton
            size={22}
            active={reference.collapsed}
            title={$t('designer.reference.collapse')}
            onclick={toggleCollapsed}
        >
            <Icon name="minimize" size={13} />
        </IconButton>
        <IconButton
            size={22}
            title={$t('designer.reference.close')}
            onclick={() => referenceWindows.close(reference.id)}
        >
            <Icon name="close" size={13} />
        </IconButton>
    </div>
    {#if !reference.collapsed}
        <div
            class="reference-frame"
            class:picking={designerStore.state.currentTool === 'eyedropper'}
            bind:clientWidth={frameWidth}
            bind:clientHeight={frameHeight}
            role="img"
            aria-label={$t('designer.reference.hint')}
            title={$t('designer.reference.hint')}
            onpointerdown={handleFrameDown}
            onpointermove={handleFrameMove}
            onpointerup={handleFrameUp}
            onpointercancel={handleFrameUp}
            onwheel={handleWheel}
        >
            {#if reference.view}
                <canvas
                    {@attach showImage}
                    class:pixelated={reference.view.zoom >= 2}
                    style:transform="translate({reference.view.x}px, {reference.view.y}px) scale({reference
                        .view.zoom})"
                ></canvas>
            {/if}
        </div>
        {#if !reference.pinned}
            <div
                class="reference-resize"
                role="presentation"
                onpointerdown={handleResizeDown}
                onpointermove={handleResizeMove}
                onpointerup={handleResizeUp}
                onpointercancel={handleResizeUp}
            ></div>
        {/if}
    {/if}
</div>

<style>
    .reference-window {
        position: fixed;
        z-index: 23;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        background: var(--designer-panel-bg);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-lg);
        box-shadow: var(--shadow-lg), var(--shadow-hairline);
        pointer-events: auto;
        -webkit-app-region: no-drag;
    }

    .reference-header {
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
        flex-shrink: 0;
        padding: var(--space-3xs) var(--space-3xs) var(--space-3xs) var(--space-xs);
        color: var(--on-dark-secondary);
        cursor: grab;
        touch-action: none;
        user-select: none;
    }

    .pinned .reference-header {
        cursor: default;
    }

    .reference-title {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        font-size: var(--font-size-xs);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .reference-frame {
        position: relative;
        flex: 1;
        min-height: 0;
        overflow: hidden;
        cursor: grab;
        touch-action: none;
    }

    .reference-frame.picking {
        cursor: crosshair;
    }

    .reference-frame canvas {
        position: absolute;
        top: 0;
        left: 0;
        transform-origin: 0 0;
        pointer-events: none;
    }

    .reference-frame canvas.pixelated {
        image-rendering: pixelated;
    }

    .reference-resize {
        position: absolute;
        right: 0;
        bottom: 0;
        width: 14px;
        height: 14px;
        cursor: nwse-resize;
        touch-action: none;
    }
</style>
