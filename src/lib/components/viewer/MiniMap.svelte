<script lang="ts">
    import { onMount } from 'svelte';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import { coalesceFrame } from '#lib/frameThrottle.js';
    import type { FitMode, MiniMapScale } from '#lib/types/index.js';
    import { fittedSize } from './fit';

    interface Props {
        imageData: string | null;
        imageWidth: number;
        imageHeight: number;
        containerWidth: number;
        containerHeight: number;
        /** Fit mode; it determines the frame size at zoom 1. */
        fitMode: FitMode;
        zoom: number;
        panX: number;
        panY: number;
        thumbnailsVisible?: boolean;
        searchVisible?: boolean;
        onPanChange?: (panX: number, panY: number) => void;
        onDraggingChange?: (isDragging: boolean) => void;
    }

    let {
        imageData,
        imageWidth,
        imageHeight,
        containerWidth,
        containerHeight,
        fitMode,
        zoom,
        panX,
        panY,
        thumbnailsVisible = false,
        searchVisible = false,
        onPanChange,
        onDraggingChange
    }: Props = $props();

    const MINI_MAP_BASE_SIZE = 150;
    const MINI_MAP_PADDING = 16;
    const THUMBNAIL_BAR_HEIGHT = 78;
    const SEARCH_BAR_HEIGHT = 44;

    let isResizing = $state(false);
    let resizeStartX = 0;
    let resizeStartY = 0;
    let resizeStartScale = 100;

    let isDraggingNav = $state(false);
    let miniMapRef: HTMLDivElement | undefined = $state();

    onMount(() => {
        return () => {
            window.removeEventListener('mousemove', handleResizeMove);
            window.removeEventListener('mouseup', handleResizeEnd);
            window.removeEventListener('mousemove', handleNavDragMove);
            window.removeEventListener('mouseup', handleNavDragEnd);
        };
    });

    let scale = $derived(settingsStore.state.miniMap.scale);
    let position = $derived(settingsStore.state.miniMap.position);

    let scaledMaxSize = $derived(Math.round(MINI_MAP_BASE_SIZE * (scale / 100)));

    let miniMapWidth = $derived.by(() => {
        if (!imageWidth || !imageHeight) return scaledMaxSize;
        const aspectRatio = imageWidth / imageHeight;
        if (aspectRatio > 1) {
            return scaledMaxSize;
        }
        return Math.round(scaledMaxSize * aspectRatio);
    });

    let miniMapHeight = $derived.by(() => {
        if (!imageWidth || !imageHeight) return scaledMaxSize;
        const aspectRatio = imageWidth / imageHeight;
        if (aspectRatio > 1) {
            return Math.round(scaledMaxSize / aspectRatio);
        }
        return scaledMaxSize;
    });

    let bottomOffset = $derived.by(() => {
        if (position !== 'bottom-right') return MINI_MAP_PADDING;

        let offset = MINI_MAP_PADDING;

        if (thumbnailsVisible) {
            offset += THUMBNAIL_BAR_HEIGHT;
        }

        if (searchVisible && !thumbnailsVisible) {
            offset += SEARCH_BAR_HEIGHT;
        }

        return offset;
    });

    let viewportRect = $derived.by(() => {
        if (!containerWidth || !containerHeight || !imageWidth || !imageHeight || zoom <= 1) {
            return null;
        }

        const { width: displayedWidth, height: displayedHeight } = fittedSize(
            fitMode,
            { width: imageWidth, height: imageHeight },
            { width: containerWidth, height: containerHeight }
        );
        if (!displayedWidth || !displayedHeight) return null;

        const scaleX = miniMapWidth / displayedWidth;
        const scaleY = miniMapHeight / displayedHeight;

        const visibleWidth = Math.min(displayedWidth, containerWidth / zoom);
        const visibleHeight = Math.min(displayedHeight, containerHeight / zoom);

        const offsetX = displayedWidth / 2 - panX / zoom - visibleWidth / 2;
        const offsetY = displayedHeight / 2 - panY / zoom - visibleHeight / 2;

        const rectX = offsetX * scaleX;
        const rectY = offsetY * scaleY;
        const rectWidth = visibleWidth * scaleX;
        const rectHeight = visibleHeight * scaleY;

        return {
            x: Math.max(0, Math.min(miniMapWidth - rectWidth, rectX)),
            y: Math.max(0, Math.min(miniMapHeight - rectHeight, rectY)),
            width: Math.min(miniMapWidth, rectWidth),
            height: Math.min(miniMapHeight, rectHeight)
        };
    });

    let shouldShow = $derived(
        settingsStore.state.miniMap.enabled && imageData && zoom > 1 && viewportRect !== null
    );

    let positionStyles = $derived.by(() => {
        const styles: Record<string, string> = {};

        switch (position) {
            case 'top-left':
                styles.top = `${MINI_MAP_PADDING + 48}px`;
                styles.left = `${MINI_MAP_PADDING}px`;
                break;
            case 'top-right':
                styles.top = `${MINI_MAP_PADDING + 48}px`;
                styles.right = `${MINI_MAP_PADDING}px`;
                break;
            case 'bottom-left':
                styles.bottom = `${MINI_MAP_PADDING + 52}px`;
                styles.left = `${MINI_MAP_PADDING}px`;
                break;
            case 'bottom-right':
            default:
                styles.bottom = `${bottomOffset + 52}px`;
                styles.right = `${MINI_MAP_PADDING}px`;
                break;
        }

        return styles;
    });

    let resizeHandlePosition = $derived.by(() => {
        switch (position) {
            case 'top-left':
                return 'bottom-right';
            case 'top-right':
                return 'bottom-left';
            case 'bottom-left':
                return 'top-right';
            case 'bottom-right':
            default:
                return 'top-left';
        }
    });

    function handleResizeStart(e: MouseEvent) {
        e.preventDefault();
        e.stopPropagation();
        isResizing = true;
        resizeStartX = e.clientX;
        resizeStartY = e.clientY;
        resizeStartScale = scale;

        window.addEventListener('mousemove', handleResizeMove);
        window.addEventListener('mouseup', handleResizeEnd);
    }

    function handleResizeMove(e: MouseEvent) {
        if (!isResizing) return;

        let deltaX = 0;
        let deltaY = 0;

        switch (resizeHandlePosition) {
            case 'bottom-right':
                deltaX = e.clientX - resizeStartX;
                deltaY = e.clientY - resizeStartY;
                break;
            case 'bottom-left':
                deltaX = resizeStartX - e.clientX;
                deltaY = e.clientY - resizeStartY;
                break;
            case 'top-right':
                deltaX = e.clientX - resizeStartX;
                deltaY = resizeStartY - e.clientY;
                break;
            case 'top-left':
                deltaX = resizeStartX - e.clientX;
                deltaY = resizeStartY - e.clientY;
                break;
        }

        const delta = Math.max(deltaX, deltaY);
        const scaleChange = delta * 0.5;
        let newScale = Math.round(resizeStartScale + scaleChange);

        const validScales: MiniMapScale[] = [75, 100, 125, 150, 175, 200];
        const closestScale = validScales.reduce((prev, curr) =>
            Math.abs(curr - newScale) < Math.abs(prev - newScale) ? curr : prev
        );

        if (closestScale !== scale) {
            settingsStore.updateMiniMap({ scale: closestScale });
        }
    }

    function handleResizeEnd() {
        isResizing = false;
        window.removeEventListener('mousemove', handleResizeMove);
        window.removeEventListener('mouseup', handleResizeEnd);
    }

    function handleResizeKeyDown(e: KeyboardEvent) {
        const validScales: MiniMapScale[] = [75, 100, 125, 150, 175, 200];
        const currentIdx = validScales.indexOf(scale as MiniMapScale);
        if (currentIdx === -1) return;

        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = validScales[Math.min(currentIdx + 1, validScales.length - 1)];
            settingsStore.updateMiniMap({ scale: next });
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault();
            const prev = validScales[Math.max(currentIdx - 1, 0)];
            settingsStore.updateMiniMap({ scale: prev });
        }
    }

    // The rect is cached for the duration of a drag, as the minimap does not move meanwhile.
    let navDragRect: DOMRect | null = null;
    const navThrottle = coalesceFrame(
        ({ x, y }: { x: number; y: number }) => {
            if (isDraggingNav) calculatePanFromMiniMapPosition(x, y);
        },
        { x: 0, y: 0 }
    );

    function calculatePanFromMiniMapPosition(clientX: number, clientY: number) {
        if (!onPanChange) return;

        const rect = navDragRect ?? miniMapRef?.getBoundingClientRect();
        if (!rect) return;
        const clickX = clientX - rect.left;
        const clickY = clientY - rect.top;

        const { width: displayedWidth, height: displayedHeight } = fittedSize(
            fitMode,
            { width: imageWidth, height: imageHeight },
            { width: containerWidth, height: containerHeight }
        );
        if (!displayedWidth || !displayedHeight) return;

        const scaleX = displayedWidth / miniMapWidth;
        const scaleY = displayedHeight / miniMapHeight;

        const targetImageX = clickX * scaleX;
        const targetImageY = clickY * scaleY;

        const newPanX = (displayedWidth / 2 - targetImageX) * zoom;
        const newPanY = (displayedHeight / 2 - targetImageY) * zoom;

        onPanChange(newPanX, newPanY);
    }

    function handleNavDragStart(e: MouseEvent) {
        const target = e.target as HTMLElement;
        if (target.closest('.resize-handle')) return;

        e.preventDefault();
        e.stopPropagation();
        isDraggingNav = true;
        onDraggingChange?.(true);

        navDragRect = miniMapRef?.getBoundingClientRect() ?? null;
        calculatePanFromMiniMapPosition(e.clientX, e.clientY);

        window.addEventListener('mousemove', handleNavDragMove);
        window.addEventListener('mouseup', handleNavDragEnd);
    }

    function handleNavDragMove(e: MouseEvent) {
        if (!isDraggingNav) return;
        navThrottle.push({ x: e.clientX, y: e.clientY });
    }

    function handleNavDragEnd() {
        isDraggingNav = false;
        onDraggingChange?.(false);
        navDragRect = null;
        navThrottle.cancel();
        window.removeEventListener('mousemove', handleNavDragMove);
        window.removeEventListener('mouseup', handleNavDragEnd);
    }
</script>

{#if shouldShow}
    <!-- ARIA has no interactive role for a map; keyboard navigation lives on the viewer canvas. -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
        bind:this={miniMapRef}
        class="mini-map"
        role="navigation"
        aria-label={$t('aria.miniMap', { values: { zoom: Math.round(zoom * 100) } })}
        class:resizing={isResizing}
        class:dragging-nav={isDraggingNav}
        class:position-top-left={position === 'top-left'}
        class:position-top-right={position === 'top-right'}
        class:position-bottom-left={position === 'bottom-left'}
        class:position-bottom-right={position === 'bottom-right'}
        style:width="{miniMapWidth}px"
        style:height="{miniMapHeight}px"
        style:top={positionStyles.top}
        style:right={positionStyles.right}
        style:bottom={positionStyles.bottom}
        style:left={positionStyles.left}
        onmousedown={handleNavDragStart}
    >
        <img src={imageData} alt="" class="mini-map-image" draggable="false" />
        {#if viewportRect}
            <div
                class="viewport-rect"
                role="img"
                aria-label={$t('aria.miniMapViewport')}
                style:transform="translate({viewportRect.x}px, {viewportRect.y}px)"
                style:width="{viewportRect.width}px"
                style:height="{viewportRect.height}px"
            ></div>
        {/if}

        <div
            class="resize-handle"
            class:handle-top-left={resizeHandlePosition === 'top-left'}
            class:handle-top-right={resizeHandlePosition === 'top-right'}
            class:handle-bottom-left={resizeHandlePosition === 'bottom-left'}
            class:handle-bottom-right={resizeHandlePosition === 'bottom-right'}
            onmousedown={handleResizeStart}
            onkeydown={handleResizeKeyDown}
            role="slider"
            aria-label={$t('aria.miniMapResize')}
            aria-valuemin={75}
            aria-valuemax={200}
            aria-valuenow={scale}
            aria-valuetext="{scale}%"
            tabindex="0"
        >
            <svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor">
                <circle cx="1.5" cy="1.5" r="1" />
                <circle cx="4.5" cy="1.5" r="1" />
                <circle cx="1.5" cy="4.5" r="1" />
                <circle cx="4.5" cy="4.5" r="1" />
                <circle cx="7" cy="4.5" r="1" />
                <circle cx="4.5" cy="7" r="1" />
                <circle cx="7" cy="7" r="1" />
            </svg>
        </div>

        <!-- Not a live region: the scale changes on every wheel click. -->
        <div class="scale-indicator">{scale}%</div>
    </div>
{/if}

<style>
    .mini-map {
        position: absolute;
        background: var(--on-dark-scrim);
        border: 1px solid var(--on-dark-border-strong);
        border-radius: var(--radius-lg);
        overflow: hidden;
        box-shadow: var(--shadow-md);
        z-index: var(--z-minimap);
        transition: opacity var(--duration-base);
    }

    .mini-map:hover {
        border-color: var(--on-dark-border-bright);
    }

    /* The map's own accent: it is dark in both themes and the light var(--accent) is near black. */
    .mini-map.resizing {
        opacity: 0.9;
        border-color: var(--on-dark-accent);
    }

    .mini-map.dragging-nav {
        cursor: grabbing;
    }

    .mini-map:not(.dragging-nav) {
        cursor: crosshair;
    }

    .mini-map-image {
        width: 100%;
        height: 100%;
        object-fit: contain;
        opacity: 0.8;
        pointer-events: none;
    }

    .viewport-rect {
        position: absolute;
        top: 0;
        left: 0;
        border: 2px solid var(--on-dark-accent);
        background: var(--on-dark-accent-fill);
        border-radius: var(--radius-xs);
        pointer-events: none;
        will-change: transform;
    }

    .resize-handle {
        position: absolute;
        width: 16px;
        height: 16px;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--on-dark-idle);
        cursor: nwse-resize;
        opacity: 0;
        transition:
            opacity var(--duration-base),
            color var(--duration-base);
        z-index: 1;
    }

    .mini-map:hover .resize-handle {
        opacity: 1;
    }

    .resize-handle:hover {
        color: var(--on-dark);
    }

    .resize-handle:focus-visible {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: 2px;
        opacity: 1;
    }

    .resize-handle.handle-top-left {
        top: 2px;
        left: 2px;
        cursor: nwse-resize;
    }

    .resize-handle.handle-top-right {
        top: 2px;
        right: 2px;
        cursor: nesw-resize;
    }

    .resize-handle.handle-bottom-left {
        bottom: 2px;
        left: 2px;
        cursor: nesw-resize;
    }

    .resize-handle.handle-bottom-right {
        bottom: 2px;
        right: 2px;
        cursor: nwse-resize;
    }

    .scale-indicator {
        position: absolute;
        bottom: 4px;
        right: 4px;
        font-size: var(--font-2xs);
        color: var(--on-dark-muted);
        pointer-events: none;
        opacity: 0;
        transition: opacity var(--duration-base);
    }

    .mini-map:hover .scale-indicator,
    .mini-map.resizing .scale-indicator {
        opacity: 1;
    }
</style>
