<script lang="ts">
    import { Icon } from '#lib/components/ui/index.js';
    import { onDestroy } from 'svelte';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { coalesceFrame } from '#lib/frameThrottle.js';
    import { fittedSize, isPixelated, screenScale } from './fit';
    import { displayedRect, type ViewportGeometry } from './viewportMapping';
    import { resolveSwipe } from './swipeNavigation';
    import { inscribedScale } from './straighten';
    import StartScreen from './StartScreen.svelte';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { modifiers } from '#lib/services/modifier-keys.svelte.js';
    import {
        getAnyThumbnailFromCache,
        retainThumbUrl,
        releaseThumbUrl
    } from '#lib/services/thumbnail-cache.js';
    import { t } from '#lib/i18n/index.js';
    import { fileUriOf } from '#lib/paths.js';
    import { releaseWarmFrame } from '#lib/boot.js';
    import { observeSize } from '#lib/services/observe-size.js';
    import Magnifier from './Magnifier.svelte';
    import ColorPicker from './ColorPicker.svelte';
    import CropOverlay from './CropOverlay.svelte';
    import MiniMap from './MiniMap.svelte';
    import HistogramPanel from './HistogramPanel.svelte';

    interface Props {
        onNavigate?: (direction: 'next' | 'prev') => void;
        isMaximized?: boolean;
        colorPickerActive?: boolean;
        histogramActive?: boolean;
        magnifierActive?: boolean;
        cropActive?: boolean;
        onCropApply?: (
            x: number,
            y: number,
            width: number,
            height: number,
            straightenAngle: number
        ) => void;
        onCropCancel?: () => void;
        thumbnailsVisible?: boolean;
        searchVisible?: boolean;
    }

    let {
        onNavigate,
        isMaximized = false,
        colorPickerActive: externalColorPickerActive = $bindable(false),
        histogramActive: externalHistogramActive = $bindable(false),
        magnifierActive: externalMagnifierActive = $bindable(false),
        cropActive: externalCropActive = $bindable(false),
        onCropApply,
        onCropCancel,
        thumbnailsVisible = false,
        searchVisible = false
    }: Props = $props();

    let containerRef: HTMLDivElement;
    let isDragging = $state(false);
    let startX = 0;
    let startY = 0;
    let startPanX = 0;
    let startPanY = 0;
    /** When the drag began and where the frame was; by release the pan has moved on. */
    let dragStartedAt = 0;
    let dragStartFrame: ReturnType<typeof displayedRect> = null;
    /** Where the drag has reached; the gesture is computed from it. */
    let dragLastX = 0;
    let dragLastY = 0;
    let containerWidth = $state(0);
    let containerHeight = $state(0);
    let containerLeft = $state(0);
    let containerTop = $state(0);

    /** On-screen frame geometry shared by the magnifier, eyedropper, crop and pan. */
    const viewport: ViewportGeometry = $derived({
        imageWidth: imageStore.state.width,
        imageHeight: imageStore.state.height,
        containerWidth,
        containerHeight,
        containerLeft,
        containerTop,
        fitMode: imageStore.state.fitMode,
        zoom: imageStore.state.zoom,
        panX: imageStore.state.panX,
        panY: imageStore.state.panY
    });

    let isDraggingOut = $state(false);

    /** Not `$state`: read once when the eyedropper or magnifier turns on. */
    let lastPointer: { x: number; y: number } | null = null;

    let isMiniMapDragging = $state(false);

    /** The preview stays until onload; a large file takes noticeable time to decode. */
    let loadedData = $state<string | null>(null);
    let browserLoading = $derived(!!imageStore.state.data && imageStore.state.data !== loadedData);

    function settleFrame() {
        loadedData = imageStore.state.data;
        releaseWarmFrame();
    }

    // A failed load creates no `<img>` whose events would settle the frame.
    $effect(() => {
        if (imageStore.state.error) releaseWarmFrame();
    });

    let frameElement = $state<HTMLImageElement | null>(null);
    /** The displayed frame once loaded, for measuring already decoded pixels. */
    let loadedFrame = $derived(browserLoading ? null : frameElement);

    /**
     * During a gesture SVG zooms with `transform`, then after a pause gets the layout size
     * fit x zoom; without `will-change: transform` Chromium re-rasterizes the vector.
     */
    let snappedZoom = $state(1);
    const SNAP_DELAY = 150;

    /**
     * Layout size set from the formula: of a vector, and of a raster in `cover` mode, whose CSS
     * box would crop the frame before the pan reveals it. `null` leaves the size to CSS.
     */
    let boxSize = $derived.by(() => {
        const { width: iw, height: ih, fitMode, vector } = imageStore.state;
        if (!vector && fitMode !== 'cover') return null;
        if (!iw || !ih || !containerWidth || !containerHeight) return null;
        const fit = fittedSize(
            fitMode,
            { width: iw, height: ih },
            { width: containerWidth, height: containerHeight }
        );
        const scale = vector ? snappedZoom : 1;
        return { w: fit.width * scale, h: fit.height * scale };
    });
    let vectorSized = $derived(boxSize !== null && imageStore.state.vector);

    $effect(() => {
        void imageStore.state.data;
        snappedZoom = 1;
    });

    /** Apply writes the selected file, so the frame on screen must be its own. */
    let cropSource = $derived.by(() => {
        const path = galleryStore.currentImage?.path;
        return path !== undefined && imageStore.shows(path) ? path : null;
    });

    let straightenAngle = $state(0);

    $effect(() => {
        void imageStore.state.data;
        straightenAngle = 0;
    });

    /**
     * Straighten preview is a matrix over the frame, with no pixel resampling. The inscribed
     * rectangle is stretched onto the shown frame's place, so the crop box keeps its coordinates.
     */
    let straightenTransform = $derived.by(() => {
        if (straightenAngle === 0) return '';
        const scale = inscribedScale(
            imageStore.state.width,
            imageStore.state.height,
            straightenAngle
        );
        return ` rotate(${straightenAngle}deg) scale(${1 / scale})`;
    });

    let pixelated = $derived(
        !imageStore.state.vector &&
            isPixelated(
                screenScale(
                    imageStore.state.fitMode,
                    { width: imageStore.state.width, height: imageStore.state.height },
                    { width: containerWidth, height: containerHeight },
                    imageStore.state.zoom
                )
            )
    );

    /**
     * CSS fits a raster by its size in CSS pixels, but under UI scale the real frame is smaller;
     * `transform` covers the remainder.
     */
    let rasterUnscale = $derived.by(() => {
        if (imageStore.state.vector) return 1;
        const image = { width: imageStore.state.width, height: imageStore.state.height };
        const container = { width: containerWidth, height: containerHeight };
        const box = fittedSize(imageStore.state.fitMode, image, container, 1);
        const shown = fittedSize(imageStore.state.fitMode, image, container);
        return box.width > 0 ? shown.width / box.width : 1;
    });

    // The store clamps the pan by these dimensions, which it cannot know itself.
    $effect(() => {
        const fit = fittedSize(
            imageStore.state.fitMode,
            { width: imageStore.state.width, height: imageStore.state.height },
            { width: containerWidth, height: containerHeight }
        );
        imageStore.setViewport({
            containerWidth,
            containerHeight,
            displayedWidth: fit.width,
            displayedHeight: fit.height
        });
    });

    $effect(() => {
        if (!imageStore.state.vector) return;
        const z = imageStore.state.zoom;
        if (z === snappedZoom) return;
        const timer = setTimeout(() => (snappedZoom = z), SNAP_DELAY);
        return () => clearTimeout(timer);
    });

    /** A cached-thumbnail preview shows only on slow loads, or navigation flickers. */
    const PREVIEW_DELAY = 150;
    let previewVisible = $state(false);
    let previewTimer: ReturnType<typeof setTimeout> | null = null;
    $effect(() => {
        const pending = imageStore.state.loading || browserLoading;
        if (pending) {
            if (!previewVisible && !previewTimer) {
                previewTimer = setTimeout(() => {
                    previewTimer = null;
                    previewVisible = true;
                }, PREVIEW_DELAY);
            }
        } else {
            if (previewTimer) {
                clearTimeout(previewTimer);
                previewTimer = null;
            }
            previewVisible = false;
        }
    });

    let previewSrc = $derived.by(() => {
        if (!imageStore.state.loading && !browserLoading) return null;
        const path = galleryStore.currentImage?.path;
        return path ? (getAnyThumbnailFromCache(path)?.data ?? null) : null;
    });

    // The URL belongs to the thumbnail cache; without retain, eviction revokes the shown blob.
    $effect(() => {
        const src = previewSrc;
        if (!src) return;
        retainThumbUrl(src);
        return () => releaseThumbUrl(src);
    });

    onDestroy(() => {
        if (previewTimer) clearTimeout(previewTimer);
        if (zoomRafId !== null) cancelAnimationFrame(zoomRafId);
        endPan();
    });

    /** Losing focus aborts the drag, since a release outside the window never arrives. */
    function handleWindowBlur() {
        isDraggingOut = false;
        endPan();
    }

    function handleImageDragStart(e: DragEvent) {
        if (!modifiers.alt) {
            e.preventDefault();
            return;
        }

        endPan();

        const currentImage = galleryStore.currentImage;
        if (!currentImage || !e.dataTransfer) return;

        isDraggingOut = true;
        e.dataTransfer.setData('text/plain', currentImage.path);
        e.dataTransfer.setData('text/uri-list', fileUriOf(currentImage.path));
        e.dataTransfer.effectAllowed = 'copyMove';
    }

    function handleImageDragEnd() {
        isDraggingOut = false;
    }

    function updateContainerBounds() {
        if (containerRef) {
            const rect = containerRef.getBoundingClientRect();
            containerWidth = rect.width;
            containerHeight = rect.height;
            containerLeft = rect.left;
            containerTop = rect.top;
        }
    }

    // Not the observer size: the tools also need the canvas top-left corner.
    $effect(() => {
        if (!containerRef) return;
        return observeSize(containerRef, updateContainerBounds);
    });

    function handleWheel(e: WheelEvent) {
        if (!imageStore.state.data) return;
        if (externalCropActive) return;

        let wheelMode = settingsStore.state.behavior.wheelMode;
        const loop = settingsStore.state.behavior.loopGallery;
        const ctrlToggle = settingsStore.state.behavior.ctrlWheelToggle;

        if (e.ctrlKey && ctrlToggle) {
            wheelMode = wheelMode === 'zoom' ? 'navigate' : 'zoom';
        }

        e.preventDefault();

        if (wheelMode === 'zoom') {
            const delta = e.deltaY > 0 ? 0.9 : 1.1;
            // The base is the deferred value; high-precision mice fire more often than frames.
            const base = pendingZoom ? pendingZoom.zoom : imageStore.state.zoom;
            requestZoomAtPoint(e.clientX, e.clientY, base * delta);
        } else if (wheelMode === 'navigate') {
            if (e.deltaY > 0) {
                galleryStore.next(loop);
                onNavigate?.('next');
            } else {
                galleryStore.prev(loop);
                onNavigate?.('prev');
            }
        }
    }

    /**
     * Window listeners drive the pan because the canvas does not fill the window. Not
     * `setPointerCapture`, which prevents starting a native file drag-and-drop with Alt.
     */
    function beginPan(e: PointerEvent) {
        isDragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startPanX = imageStore.state.panX;
        startPanY = imageStore.state.panY;
        dragStartedAt = performance.now();
        dragLastX = e.clientX;
        dragLastY = e.clientY;
        dragStartFrame = displayedRect(viewport);
        window.addEventListener('pointermove', handleWindowPan);
        window.addEventListener('pointerup', endPan);
        window.addEventListener('pointercancel', endPan);
    }

    function handlePointerDown(e: PointerEvent) {
        if (externalCropActive) {
            if (e.button === 2) {
                e.preventDefault();
                beginPan(e);
            }
            return;
        }
        if (e.button !== 0) return;
        beginPan(e);
    }

    function handleContextMenu(e: MouseEvent) {
        if (externalCropActive) {
            e.preventDefault();
        }
    }

    const panThrottle = coalesceFrame(
        ({ x, y }: { x: number; y: number }) => imageStore.setPan(x, y),
        { x: 0, y: 0 }
    );

    /** Movement over the canvas itself; the eyedropper and magnifier need the cursor position. */
    function handlePointerMove(e: PointerEvent) {
        lastPointer = { x: e.clientX, y: e.clientY };
    }

    /** Movement during a drag; arrives outside the canvas too. */
    function handleWindowPan(e: PointerEvent) {
        if (!isDragging) return;
        // The release was lost to native DnD or a focus loss.
        if (e.buttons === 0) {
            endPan();
            return;
        }
        dragLastX = e.clientX;
        dragLastY = e.clientY;
        panThrottle.push({
            x: startPanX + (e.clientX - startX),
            y: startPanY + (e.clientY - startY)
        });
    }

    /** An eyedropper enabled after the cursor left does not sample a point the mouse is not at. */
    function handlePointerLeave() {
        lastPointer = null;
    }

    function endPan() {
        const wasDragging = isDragging;
        isDragging = false;
        window.removeEventListener('pointermove', handleWindowPan);
        window.removeEventListener('pointerup', endPan);
        window.removeEventListener('pointercancel', endPan);
        panThrottle.flush();
        if (wasDragging) navigateBySwipe();
    }

    /**
     * Whether the gesture was a swipe. The store clamps the pan to the edges, so an unchanged pan
     * distinguishes "nowhere to move" from "moved the frame".
     */
    function navigateBySwipe() {
        if (!settingsStore.state.behavior.swipeNavigation) return;
        if (externalCropActive || !imageStore.state.data) return;

        const direction = resolveSwipe(
            {
                startX,
                startY,
                endX: dragLastX,
                endY: dragLastY,
                durationMs: performance.now() - dragStartedAt,
                frame: dragStartFrame,
                viewportWidth: containerWidth,
                viewportHeight: containerHeight,
                panMoved: imageStore.state.panX !== startPanX || imageStore.state.panY !== startPanY
            },
            settingsStore.state.behavior.swipeNavigationInvert
        );
        if (!direction) return;

        const loop = settingsStore.state.behavior.loopGallery;
        if (direction === 'next') galleryStore.next(loop);
        else galleryStore.prev(loop);
        onNavigate?.(direction);
    }

    // Wheel zoom goes through rAF: one layout read and one store write per frame.
    let pendingZoom: { x: number; y: number; zoom: number } | null = null;
    let zoomRafId: number | null = null;

    function requestZoomAtPoint(clientX: number, clientY: number, targetZoom: number) {
        pendingZoom = { x: clientX, y: clientY, zoom: targetZoom };
        if (zoomRafId === null) {
            zoomRafId = requestAnimationFrame(() => {
                zoomRafId = null;
                if (pendingZoom) {
                    const p = pendingZoom;
                    pendingZoom = null;
                    zoomAtPoint(p.x, p.y, p.zoom);
                }
            });
        }
    }

    function zoomAtPoint(clientX: number, clientY: number, targetZoom: number) {
        if (!containerRef) return;
        const rect = containerRef.getBoundingClientRect();
        imageStore.zoomAround(
            targetZoom,
            clientX - (rect.left + rect.width / 2),
            clientY - (rect.top + rect.height / 2)
        );
    }

    /**
     * While cropping, a double click does not zoom: the box is placed with two clicks and the crop
     * panel has its own double clicks, resetting the angle and panel position.
     */
    function handleDoubleClick(e: MouseEvent) {
        if (externalCropActive) return;
        if (imageStore.state.zoom === 1) {
            zoomAtPoint(e.clientX, e.clientY, 2);
        } else {
            imageStore.resetZoom();
        }
    }

    function getBackgroundStyle(): string {
        const bg = isMaximized
            ? settingsStore.state.appearance.fullscreenBackground
            : settingsStore.state.appearance.windowedBackground;
        switch (bg.type) {
            case 'transparent':
                return 'transparent';
            case 'checkerboard':
                return `repeating-conic-gradient(var(--checker-dark) 0% 25%, var(--checker-light) 0% 50%) 50% / 20px 20px`;
            case 'color':
                return bg.color;
            default:
                return 'var(--bg-secondary)';
        }
    }
</script>

<svelte:window onblur={handleWindowBlur} />

<!-- `role="application"`: zoom, pan and arrows are handled here; the a11y check treats the
     role as non-interactive. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
    bind:this={containerRef}
    class="image-canvas"
    class:dragging={isDragging}
    style:background={getBackgroundStyle()}
    onwheel={handleWheel}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerleave={handlePointerLeave}
    ondblclick={handleDoubleClick}
    oncontextmenu={handleContextMenu}
    role="application"
    aria-label={$t('aria.imageViewer')}
    tabindex="0"
>
    <!-- The data branch precedes loading, so the previous frame stays while the next loads. -->
    {#if imageStore.state.error}
        <div class="error">
            <Icon name="alert" size={48} strokeWidth={1.5} />
            <p>{imageStore.state.error}</p>
        </div>
    {:else if imageStore.state.data}
        <img
            bind:this={frameElement}
            src={imageStore.state.data}
            alt=""
            fetchpriority="high"
            class="image"
            class:contain={imageStore.state.fitMode === 'contain'}
            class:cover={imageStore.state.fitMode === 'cover'}
            class:width={imageStore.state.fitMode === 'width'}
            class:height={imageStore.state.fitMode === 'height'}
            class:actual={imageStore.state.fitMode === 'actual'}
            class:dragging-out={isDraggingOut}
            class:sized={boxSize !== null}
            class:vector={vectorSized}
            class:pixelated
            style:width={boxSize ? `${boxSize.w}px` : null}
            style:height={boxSize ? `${boxSize.h}px` : null}
            style:transform={`translate(${imageStore.state.panX}px, ${imageStore.state.panY}px) scale(${(imageStore.state.zoom * rasterUnscale) / (vectorSized ? snappedZoom : 1)})${straightenTransform}`}
            draggable={modifiers.alt ? 'true' : 'false'}
            ondragstart={handleImageDragStart}
            ondragend={handleImageDragEnd}
            onload={settleFrame}
            onerror={(event) => {
                settleFrame();
                imageStore.setDecodeError(
                    event.currentTarget.getAttribute('src'),
                    $t('errors.image.decodeFailed')
                );
            }}
        />
        {#if (browserLoading || imageStore.state.loading) && previewVisible && previewSrc}
            <img src={previewSrc} alt="" class="image preview-overlay preview-fill" />
        {/if}
    {:else if imageStore.state.loading}
        <!-- A file is already opening: the canvas stays empty, with no start screen. -->
        {#if previewVisible && previewSrc}
            <img src={previewSrc} alt="" class="image preview-fill" />
        {:else if previewVisible}
            <div class="loading">
                <div class="spinner"></div>
            </div>
        {/if}
    {:else}
        <div class="empty">
            <StartScreen />
        </div>
    {/if}

    <Magnifier
        imageData={imageStore.state.data}
        geometry={viewport}
        active={externalMagnifierActive}
        onActiveChange={(v) => {
            externalMagnifierActive = v;
        }}
        getPointer={() => lastPointer}
    />

    <ColorPicker
        imagePath={imageStore.state.path}
        geometry={viewport}
        rotation={imageStore.state.rotation}
        flipHorizontal={imageStore.state.flipHorizontal}
        flipVertical={imageStore.state.flipVertical}
        inverted={imageStore.state.inverted}
        frameIndex={imageStore.state.frameIndex}
        active={externalColorPickerActive}
        onActiveChange={(v) => {
            externalColorPickerActive = v;
        }}
        {isMaximized}
        isDraggingImage={isDragging || isMiniMapDragging}
        getPointer={() => lastPointer}
    />

    <CropOverlay
        geometry={viewport}
        active={externalCropActive}
        source={cropSource}
        frame={loadedFrame}
        bind:straightenAngle
        onApply={onCropApply}
        onCancel={() => {
            externalCropActive = false;
            onCropCancel?.();
        }}
    />

    <HistogramPanel
        imageData={imageStore.state.data}
        imageWidth={imageStore.state.width}
        imageHeight={imageStore.state.height}
        active={externalHistogramActive}
        {isMaximized}
        onActiveChange={(v) => {
            externalHistogramActive = v;
        }}
    />

    <MiniMap
        imageData={imageStore.state.data}
        imageWidth={imageStore.state.width}
        imageHeight={imageStore.state.height}
        {containerWidth}
        {containerHeight}
        fitMode={imageStore.state.fitMode}
        zoom={imageStore.state.zoom}
        panX={imageStore.state.panX}
        panY={imageStore.state.panY}
        {thumbnailsVisible}
        {searchVisible}
        onPanChange={(newPanX, newPanY) => imageStore.setPan(newPanX, newPanY)}
        onDraggingChange={(dragging) => {
            isMiniMapDragging = dragging;
        }}
    />
</div>

<style>
    .image-canvas {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        cursor: grab;
        user-select: none;
        position: relative;
    }

    .image-canvas.dragging {
        cursor: grabbing;
    }

    .image {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
        transition: transform var(--duration-instant) ease-out;
        pointer-events: auto;
        /* The browser applies EXIF rotation; the backend serves the file as is. */
        image-orientation: from-image;
    }

    .image-canvas.dragging .image {
        transition: none;
    }

    .image.contain {
        object-fit: contain;
    }

    .image.pixelated {
        image-rendering: pixelated;
    }

    .image.sized {
        max-width: none;
        max-height: none;
        flex: none;
    }

    .image.vector {
        /* Committing the zoom changes width and scale in one frame; a transition would blip. */
        transition: none;
    }

    /* The look until the container is measured and `sized` gives the box the whole frame. */
    .image.cover {
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    /* The rules below are `fittedSize()` expressed in CSS at `pixel = 1`, so the browser sizes the
       raster without waiting for a container measurement. Tests catch formula drift. */

    /* Fitting by width also extends upward; pan covers the height beyond the screen. */
    .image.width {
        width: 100%;
        height: auto;
        max-width: 100%;
        max-height: none;
        object-fit: fill;
    }

    .image.height {
        height: 100%;
        width: auto;
        max-height: 100%;
        max-width: none;
        object-fit: fill;
    }

    .image.actual {
        width: auto;
        height: auto;
        max-width: none;
        max-height: none;
        object-fit: fill;
    }

    .image.preview-overlay {
        position: absolute;
        inset: 0;
        margin: auto;
        pointer-events: none;
    }

    /* The preview takes the full frame's size so swapping them does not jump. */
    .image.preview-fill {
        width: 100%;
        height: 100%;
        object-fit: contain;
    }

    .image.dragging-out {
        opacity: 0.7;
        cursor: grabbing;
    }

    .loading,
    .error,
    .empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-lg);
        color: var(--text-secondary);
    }

    .spinner {
        width: 40px;
        height: 40px;
        border: 3px solid var(--bg-tertiary);
        border-top-color: var(--accent);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .error {
        color: var(--danger);
    }

    .error p {
        font-size: var(--font-lg);
        text-align: center;
        max-width: 300px;
    }
</style>
