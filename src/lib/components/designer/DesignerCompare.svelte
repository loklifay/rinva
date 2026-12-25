<script lang="ts">
    import {
        CloseButton,
        Icon,
        IconButton,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { errorText } from '#lib/errors.js';
    import { logError } from '#lib/services/diagnostics.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { onMount, untrack } from 'svelte';
    import { fade } from 'svelte/transition';
    import { devicePixelRatio } from 'svelte/reactivity/window';
    import { initialFocus, trapTab } from '#lib/components/ui/focusTrap.js';
    import { isPixelated, screenScale } from '#lib/components/viewer/fit.js';
    import { motionDuration } from '#lib/motion.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { releaseImageUrl } from './imageLoader';
    import { zoomReference, type ReferenceView, type ZoomLimits } from './referenceView';

    interface Props {
        /** Blob URL of the document as it is now, freed by the window. */
        loadCurrent: () => Promise<string>;
        onClose: () => void;
    }

    let { loadCurrent, onClose }: Props = $props();

    /** `null` while the document is being encoded. */
    let currentData = $state<string | null>(null);

    $effect(() => {
        let closed = false;
        untrack(loadCurrent).then(
            (url) => {
                if (closed) releaseImageUrl(url);
                else currentData = url;
            },
            (error: unknown) => {
                logError('Compare failed to encode the document', error);
                if (closed) return;
                toast.error(errorText(error));
                onClose();
            }
        );
        return () => {
            closed = true;
            releaseImageUrl(untrack(() => currentData));
        };
    });

    const originalData = $derived(designerStore.state.originalImageData);

    const uid = $props.id();

    /** Pan and zoom over the fitted images, shared by both; never smaller than the fit. */
    const FIT: ReferenceView = { zoom: 1, x: 0, y: 0 };
    const COMPARE_ZOOM: ZoomLimits = { min: 1, max: 32 };
    const WHEEL_ZOOM = 0.0015;
    const KEY_ZOOM = 1.25;

    let mode = $state<'split' | 'overlay'>('split');
    let splitPosition = $state(50);
    let overlayOpacity = $state(50);
    let view = $state<ReferenceView>(FIT);
    let viewportRef: HTMLDivElement | undefined = $state();
    let overlayRef: HTMLDivElement | undefined = $state();

    let panFrom: { x: number; y: number; viewX: number; viewY: number } | null = null;
    let panning = $state(false);
    let splitting = false;

    let viewportWidth = $state(0);
    let viewportHeight = $state(0);

    const fitted = $derived(view.zoom === 1 && view.x === 0 && view.y === 0);
    const stageTransform = $derived(
        fitted ? undefined : `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`
    );

    /**
     * Screen pixels per document pixel, as the status bar percentage. `contain` mirrors how
     * `max-width`/`max-height` fit the images; 0 means the area is not measured yet.
     */
    const documentScale = $derived(
        screenScale(
            'contain',
            { width: designerStore.state.canvasWidth, height: designerStore.state.canvasHeight },
            { width: viewportWidth, height: viewportHeight },
            view.zoom
        )
    );
    const atActualSize = $derived(Math.abs(documentScale - 1) < 1e-6);

    /** One render mode for all images, since the original may differ in size. */
    const pixelated = $derived(isPixelated(documentScale * (devicePixelRatio.current ?? 1)));

    function zoomAt(at: { x: number; y: number }, factor: number): void {
        const next = zoomReference(view, at, factor, COMPARE_ZOOM);
        view = next.zoom <= COMPARE_ZOOM.min ? FIT : next;
    }

    function zoomToActualSize(): void {
        if (documentScale <= 0) return;
        zoomAt(viewportCenter(), 1 / documentScale);
    }

    function viewportPoint(event: MouseEvent): { x: number; y: number } {
        const rect = viewportRef?.getBoundingClientRect();
        return rect
            ? { x: event.clientX - rect.left, y: event.clientY - rect.top }
            : { x: 0, y: 0 };
    }

    function viewportCenter(): { x: number; y: number } {
        return { x: (viewportRef?.clientWidth ?? 0) / 2, y: (viewportRef?.clientHeight ?? 0) / 2 };
    }

    function handleWheel(event: WheelEvent): void {
        event.preventDefault();
        zoomAt(viewportPoint(event), Math.exp(-event.deltaY * WHEEL_ZOOM));
    }

    function handlePanStart(event: PointerEvent): void {
        if (event.button !== 0) return;
        event.preventDefault();
        panFrom = { x: event.clientX, y: event.clientY, viewX: view.x, viewY: view.y };
        panning = true;
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }

    function handlePanMove(event: PointerEvent): void {
        if (!panFrom) return;
        view = {
            zoom: view.zoom,
            x: panFrom.viewX + event.clientX - panFrom.x,
            y: panFrom.viewY + event.clientY - panFrom.y
        };
    }

    function handlePanEnd(): void {
        panFrom = null;
        panning = false;
    }

    /** Stops propagation so the same press does not start a pan under the divider. */
    function handleSplitPointerDown(event: PointerEvent): void {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        splitting = true;
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    }

    function handleSplitPointerMove(event: PointerEvent): void {
        if (!splitting || !viewportRef) return;
        const rect = viewportRef.getBoundingClientRect();
        splitPosition = Math.max(
            0,
            Math.min(100, ((event.clientX - rect.left) / rect.width) * 100)
        );
    }

    function handleSplitPointerEnd(): void {
        splitting = false;
    }

    function handleDoubleClick(event: MouseEvent): void {
        if ((event.target as Element).closest('.split-divider')) return;
        view = FIT;
    }

    /** Focus moves into the window so Escape does not reach the designer and close it. */
    onMount(() => {
        const previouslyFocused = document.activeElement as HTMLElement | null;
        if (overlayRef) (initialFocus(overlayRef) ?? overlayRef).focus();
        return () => {
            if (previouslyFocused?.isConnected) previouslyFocused.focus();
        };
    });

    function handleSplitKeyDown(e: KeyboardEvent) {
        const step = e.shiftKey ? 10 : 1;
        switch (e.key) {
            case 'ArrowLeft':
                splitPosition = Math.max(0, splitPosition - step);
                break;
            case 'ArrowRight':
                splitPosition = Math.min(100, splitPosition + step);
                break;
            case 'Home':
                splitPosition = 0;
                break;
            case 'End':
                splitPosition = 100;
                break;
            default:
                return;
        }
        e.preventDefault();
    }

    /** Ctrl is optional: nothing is typed here, so `+`, `−`, `0` and `1` are free. */
    function handleViewKey(e: KeyboardEvent): boolean {
        if (e.altKey || e.shiftKey) return false;
        switch (e.key) {
            case '+':
            case '=':
                zoomAt(viewportCenter(), KEY_ZOOM);
                return true;
            case '-':
                zoomAt(viewportCenter(), 1 / KEY_ZOOM);
                return true;
            case '0':
                view = FIT;
                return true;
            case '1':
                zoomToActualSize();
                return true;
            default:
                return false;
        }
    }

    function handleKeyDown(e: KeyboardEvent) {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
            return;
        }
        if (handleViewKey(e)) {
            e.preventDefault();
            return;
        }
        if (overlayRef) trapTab(e, overlayRef, overlayRef);
    }
</script>

<div
    bind:this={overlayRef}
    class="compare-overlay"
    role="dialog"
    aria-modal="true"
    aria-label={$t('compare.title')}
    tabindex="-1"
    onkeydown={handleKeyDown}
    transition:fade={{ duration: motionDuration(150) }}
>
    <div class="compare-header">
        <ToggleGroup
            value={mode}
            onchange={(next) => (mode = next)}
            label={$t('compare.title')}
            prominent
        >
            <ToggleOption value="split">
                <Icon name="compare" size={16} />
                {$t('compare.sideBySide')}
            </ToggleOption>
            <ToggleOption value="overlay">
                <Icon name="opacity" size={16} />
                {$t('compare.overlay')}
            </ToggleOption>
        </ToggleGroup>

        {#if mode === 'overlay'}
            <div class="opacity-control">
                <label class="label" for="{uid}-opacity">{$t('compare.opacity')}</label>
                <input
                    id="{uid}-opacity"
                    type="range"
                    min="0"
                    max="100"
                    bind:value={overlayOpacity}
                    class="opacity-slider"
                />
                <span class="value">{overlayOpacity}%</span>
            </div>
        {/if}

        <div class="header-end">
            {#if documentScale > 0}
                <span class="value zoom-value" title={$t('designer.statusBar.zoom')}>
                    {Math.round(documentScale * 100)}%
                </span>
            {/if}
            <IconButton
                size={28}
                disabled={atActualSize || documentScale <= 0}
                title={$t('designer.statusBar.fitReset')}
                onclick={zoomToActualSize}
            >
                <Icon name="zoomActual" size={16} />
            </IconButton>
            <IconButton
                size={28}
                disabled={fitted}
                title={$t('designer.statusBar.fitWindow')}
                onclick={() => (view = FIT)}
            >
                <Icon name="fitMode" size={16} />
            </IconButton>
            <CloseButton size={28} variant="dark" onclick={onClose} />
        </div>
    </div>

    <!-- Halves are split by clip-path so their scales match. Role group: ARIA has no
         interactive role for a zoomable area. -->
    <div
        bind:this={viewportRef}
        bind:clientWidth={viewportWidth}
        bind:clientHeight={viewportHeight}
        class="compare-viewport"
        class:panning
        class:pixelated
        role="group"
        aria-label={$t('compare.zoomArea')}
        onwheel={handleWheel}
        onpointerdown={handlePanStart}
        onpointermove={handlePanMove}
        onpointerup={handlePanEnd}
        onpointercancel={handlePanEnd}
        ondblclick={handleDoubleClick}
    >
        {#if mode === 'split'}
            {#if originalData}
                <div class="compare-pane" style="clip-path: inset(0 {100 - splitPosition}% 0 0)">
                    <div class="compare-stage" style:transform={stageTransform}>
                        <img
                            src={originalData}
                            alt={$t('compare.original')}
                            class="compare-img"
                            draggable="false"
                        />
                    </div>
                </div>
            {/if}
            <div class="compare-pane" style="clip-path: inset(0 0 0 {splitPosition}%)">
                <div class="compare-stage" style:transform={stageTransform}>
                    {#if currentData}
                        <img
                            src={currentData}
                            alt={$t('compare.current')}
                            class="compare-img"
                            draggable="false"
                        />
                    {/if}
                </div>
            </div>

            <div class="split-label left">{$t('compare.original')}</div>
            <div class="split-label right">{$t('compare.current')}</div>

            <div
                class="split-divider"
                style="left: {splitPosition}%"
                onpointerdown={handleSplitPointerDown}
                onpointermove={handleSplitPointerMove}
                onpointerup={handleSplitPointerEnd}
                onpointercancel={handleSplitPointerEnd}
                onkeydown={handleSplitKeyDown}
                role="slider"
                tabindex="0"
                aria-label={$t('compare.splitPosition')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(splitPosition)}
                aria-valuetext="{Math.round(splitPosition)}%"
            >
                <div class="divider-handle"></div>
            </div>
        {:else}
            <div class="compare-pane">
                <div class="compare-stage" style:transform={stageTransform}>
                    {#if originalData}
                        <img
                            src={originalData}
                            alt={$t('compare.original')}
                            class="compare-img"
                            draggable="false"
                        />
                    {/if}
                    {#if currentData}
                        <img
                            src={currentData}
                            alt={$t('compare.current')}
                            class="compare-img overlay"
                            style="opacity: {overlayOpacity / 100}"
                            draggable="false"
                        />
                    {/if}
                </div>
            </div>
        {/if}
    </div>
</div>

<style>
    .compare-overlay {
        --toggle-group-bg: var(--on-dark-fill);
        --toggle-bg-active: var(--on-dark-fill-active);
        --toggle-fg: var(--on-dark-secondary);
        --toggle-fg-hover: var(--on-dark-strong);
        --toggle-fg-active: var(--on-dark-strong);

        position: absolute;
        inset: 0;
        z-index: 50;
        background: var(--on-dark-scrim-strong);
        display: flex;
        flex-direction: column;
        -webkit-app-region: no-drag;
    }

    .compare-header {
        display: flex;
        align-items: center;
        gap: var(--space-lg);
        padding: var(--space-sm) var(--space-lg);
        padding-right: calc(var(--window-controls-reserve) + var(--space-sm));
        background: var(--fullscreen-panel-bg);
        border-bottom: 1px solid var(--fullscreen-panel-border);
        -webkit-app-region: drag;
    }

    .compare-header > :global(*),
    :global(:root[data-window-fullscreen]) .compare-header {
        -webkit-app-region: no-drag;
    }

    .header-end {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        margin-inline-start: auto;
    }

    .opacity-control {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .label {
        font-size: var(--font-sm);
        color: var(--fullscreen-text-muted);
    }

    .opacity-slider {
        width: 100px;
        height: 4px;
        -webkit-appearance: none;
        appearance: none;
        background: var(--bg-tertiary);
        border-radius: var(--radius-xs);
    }

    .opacity-slider::-webkit-slider-thumb {
        -webkit-appearance: none;
        width: 12px;
        height: 12px;
        background: var(--accent);
        border-radius: var(--radius-round);
        cursor: pointer;
    }

    .value {
        font-size: var(--font-sm);
        color: var(--fullscreen-text-muted);
        font-family: monospace;
        min-width: 35px;
    }

    .zoom-value {
        min-width: 5ch;
        padding-inline-end: var(--space-xs);
        text-align: end;
    }

    .compare-viewport {
        flex: 1;
        position: relative;
        overflow: hidden;
        cursor: grab;
        touch-action: none;
    }

    .compare-viewport.panning {
        cursor: grabbing;
    }

    .compare-pane {
        position: absolute;
        inset: 0;
        overflow: hidden;
    }

    /* The view origin is the area's top-left corner; `zoomReference` computes pan from it. */
    .compare-stage {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        transform-origin: 0 0;
    }

    .split-label {
        position: absolute;
        top: 12px;
        background: var(--on-dark-scrim);
        color: var(--on-dark-strong);
        padding: var(--space-2xs) var(--space-sm);
        border-radius: var(--radius-sm);
        font-size: var(--font-sm);
        z-index: 2;
        pointer-events: none;
    }

    .split-label.left {
        left: 12px;
    }

    .split-label.right {
        right: 12px;
    }

    .split-divider {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 4px;
        background: var(--accent);
        cursor: col-resize;
        z-index: 3;
        transform: translateX(-50%);
        touch-action: none;
    }

    .divider-handle {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        width: 16px;
        height: 40px;
        background: var(--accent);
        border-radius: var(--radius-lg);
    }

    .compare-img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
        user-select: none;
    }

    .pixelated .compare-img {
        image-rendering: pixelated;
    }

    .compare-img.overlay {
        position: absolute;
        inset: 0;
        margin: auto;
    }
</style>
