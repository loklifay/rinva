<script lang="ts">
    import { onDestroy } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import {
        Icon,
        IconButton,
        Slider,
        StepperArrows,
        Switch,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import { clampToViewport } from '#lib/components/designer/panelPlacement.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { pickContrastColor } from '#lib/utils.js';
    import {
        displayedRect,
        imageToScreen as mapImageToScreen,
        screenToImage as mapScreenToImage,
        type ViewportGeometry
    } from './viewportMapping';
    import { MAX_STRAIGHTEN, angleFromLine, clampAngle } from './straighten';
    import { resizeCropBox, type CropHandle } from './cropBox';

    const HANDLE_DIRECTIONS = ['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se'] as const;
    const TOOLBAR_KEY_STEP = 10;

    interface Props {
        geometry: ViewportGeometry;
        active?: boolean;
        /** The file the frame belongs to, `null` while it is being replaced, which blocks apply. */
        source: string | null;
        /**
         * Displayed frame once loaded; `null` while loading, when the grid keeps its previous
         * color.
         */
        frame?: HTMLImageElement | null;
        /** Horizon straightening in degrees clockwise; the canvas rotates the frame. */
        straightenAngle?: number;
        onApply?: (
            x: number,
            y: number,
            width: number,
            height: number,
            straightenAngle: number
        ) => void;
        onCancel?: () => void;
    }

    let {
        geometry,
        active = false,
        source,
        frame = null,
        straightenAngle = $bindable(0),
        onApply,
        onCancel
    }: Props = $props();

    const { imageWidth, imageHeight, containerLeft, containerTop } = $derived(geometry);

    let lineMode = $state(false);
    let line = $state<{ x1: number; y1: number; x2: number; y2: number } | null>(null);

    function setStraighten(value: number) {
        straightenAngle = clampAngle(value);
    }

    let toolbarEl = $state<HTMLDivElement>();
    let toolbarWidth = $state(0);
    let toolbarHeight = $state(0);
    let viewport = $state({ width: window.innerWidth, height: window.innerHeight });
    /**
     * Top-left corner of the moved panel in window pixels; `null` means the default place. Kept
     * while the viewer is open and not persisted between sessions.
     */
    let toolbarPoint = $state<{ x: number; y: number } | null>(null);
    let toolbarGrab = $state<{ dx: number; dy: number } | null>(null);

    const toolbarPosition = $derived(
        toolbarPoint
            ? clampToViewport(
                  toolbarPoint,
                  { width: toolbarWidth, height: toolbarHeight },
                  viewport
              )
            : null
    );

    function toolbarOrigin(): { x: number; y: number } {
        const rect = toolbarEl?.getBoundingClientRect();
        return { x: rect?.left ?? 0, y: rect?.top ?? 0 };
    }

    function handleGripPointerDown(e: PointerEvent) {
        if (e.button !== 0) return;
        e.preventDefault();
        const origin = toolbarOrigin();
        toolbarGrab = { dx: e.clientX - origin.x, dy: e.clientY - origin.y };
        toolbarPoint = origin;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    }

    function handleGripPointerMove(e: PointerEvent) {
        if (!toolbarGrab) return;
        toolbarPoint = { x: e.clientX - toolbarGrab.dx, y: e.clientY - toolbarGrab.dy };
    }

    /** Arrows on the handle move the panel and do not reach window hotkeys like navigation. */
    function handleGripKeyDown(e: KeyboardEvent) {
        const moves: Record<string, [number, number]> = {
            ArrowLeft: [-TOOLBAR_KEY_STEP, 0],
            ArrowRight: [TOOLBAR_KEY_STEP, 0],
            ArrowUp: [0, -TOOLBAR_KEY_STEP],
            ArrowDown: [0, TOOLBAR_KEY_STEP]
        };
        const move = moves[e.key];
        if (move) {
            const from = toolbarPosition ?? toolbarOrigin();
            toolbarPoint = { x: from.x + move[0], y: from.y + move[1] };
        } else if (e.key === 'Home') {
            toolbarPoint = null;
        } else {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    }

    /** Grid color until measured; the grid sits on the frame, so theme tokens do not apply. */
    const GRID_COLOR_FALLBACK = '#ffffff';

    let adaptiveGridColor = $state(GRID_COLOR_FALLBACK);

    /**
     * Grid color chosen against the mean brightness of the displayed frame. The already decoded
     * on-screen frame is reused, since a second `Image` with the same address would decode it
     * again. The mean is rotation-invariant, so EXIF orientation does not matter.
     */
    function calculateAdaptiveColor(img: HTMLImageElement) {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx || img.naturalWidth === 0) {
            adaptiveGridColor = GRID_COLOR_FALLBACK;
            return;
        }

        const sampleSize = 50;
        canvas.width = sampleSize;
        canvas.height = sampleSize;
        let imageDataArray: Uint8ClampedArray;
        try {
            ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
            imageDataArray = ctx.getImageData(0, 0, sampleSize, sampleSize).data;
        } catch {
            adaptiveGridColor = GRID_COLOR_FALLBACK;
            return;
        }

        let totalR = 0,
            totalG = 0,
            totalB = 0;
        let count = 0;

        for (let i = 0; i < imageDataArray.length; i += 4) {
            totalR += imageDataArray[i];
            totalG += imageDataArray[i + 1];
            totalB += imageDataArray[i + 2];
            count++;
        }

        const avgColor = {
            r: Math.round(totalR / count),
            g: Math.round(totalG / count),
            b: Math.round(totalB / count)
        };

        adaptiveGridColor = pickContrastColor(avgColor);
    }

    let effectiveGridColor = $derived.by(() => {
        const cropSettings = settingsStore.state.crop;
        if (!cropSettings || cropSettings.gridMode === 'fixed') {
            return cropSettings?.gridColor || GRID_COLOR_FALLBACK;
        }
        return adaptiveGridColor;
    });

    $effect(() => {
        if (active && frame && settingsStore.state.crop?.gridMode === 'adaptive') {
            calculateAdaptiveColor(frame);
        }
    });

    let overlayEl = $state<HTMLDivElement>();
    let selectionX = $state(0);
    let selectionY = $state(0);
    let selectionWidth = $state(0);
    let selectionHeight = $state(0);

    let isDragging = $state(false);
    let isResizing = $state(false);
    let resizeHandle = $state<CropHandle | null>(null);
    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartSelX = 0;
    let dragStartSelY = 0;

    let firstClickPoint = $state<{ x: number; y: number } | null>(null);

    let aspectRatio = $state<number | null>(null);
    let aspectPreset = $state<'freeform' | 'square' | 'landscape' | 'portrait' | 'photo'>(
        'freeform'
    );

    function screenToImage(screenX: number, screenY: number): { x: number; y: number } {
        const point = mapScreenToImage(geometry, screenX, screenY);
        if (!point) return { x: 0, y: 0 };
        return {
            x: Math.max(0, Math.min(imageWidth, point.x)),
            y: Math.max(0, Math.min(imageHeight, point.y))
        };
    }

    /** The box is positioned inside the container, so the container's padding is subtracted. */
    function imageToScreen(imgX: number, imgY: number): { x: number; y: number } {
        const point = mapImageToScreen(geometry, imgX, imgY);
        if (!point) return { x: 0, y: 0 };
        return { x: point.x - containerLeft, y: point.y - containerTop };
    }

    /** Gesture listeners are on the window so the gesture survives leaving the canvas. */
    function beginGesture() {
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    }

    function endGesture() {
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
    }

    onDestroy(endGesture);

    function handleMouseDown(e: MouseEvent) {
        if (e.button !== 0) return;

        if (lineMode) {
            const x = e.clientX - containerLeft;
            const y = e.clientY - containerTop;
            line = { x1: x, y1: y, x2: x, y2: y };
            beginGesture();
            e.preventDefault();
            return;
        }

        const imgCoords = screenToImage(e.clientX, e.clientY);

        if (hasSelection && isInsideSelection(imgCoords.x, imgCoords.y)) {
            isDragging = true;
            beginGesture();
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            dragStartSelX = selectionX;
            dragStartSelY = selectionY;
            e.preventDefault();
            return;
        }

        if (firstClickPoint) {
            const minX = Math.min(firstClickPoint.x, imgCoords.x);
            const minY = Math.min(firstClickPoint.y, imgCoords.y);
            const maxX = Math.max(firstClickPoint.x, imgCoords.x);
            const maxY = Math.max(firstClickPoint.y, imgCoords.y);

            selectionX = minX;
            selectionY = minY;
            selectionWidth = maxX - minX;
            selectionHeight = maxY - minY;

            if (aspectRatio) {
                adjustToAspectRatio();
            }

            firstClickPoint = null;
        } else {
            firstClickPoint = imgCoords;
            selectionX = imgCoords.x;
            selectionY = imgCoords.y;
            selectionWidth = 0;
            selectionHeight = 0;
            isDragging = true;
            beginGesture();
            dragStartX = e.clientX;
            dragStartY = e.clientY;
        }

        e.preventDefault();
    }

    function handleMouseMove(e: MouseEvent) {
        if (line) {
            line = { ...line, x2: e.clientX - containerLeft, y2: e.clientY - containerTop };
            return;
        }
        if (!isDragging && !isResizing) return;

        if (isDragging && !isResizing) {
            if (firstClickPoint) {
                const imgCoords = screenToImage(e.clientX, e.clientY);
                const minX = Math.min(firstClickPoint.x, imgCoords.x);
                const minY = Math.min(firstClickPoint.y, imgCoords.y);
                const maxX = Math.max(firstClickPoint.x, imgCoords.x);
                const maxY = Math.max(firstClickPoint.y, imgCoords.y);

                selectionX = minX;
                selectionY = minY;
                selectionWidth = maxX - minX;
                selectionHeight = maxY - minY;

                if (aspectRatio) {
                    adjustToAspectRatio();
                }
            } else if (hasSelection) {
                const rect = displayedRect(geometry);
                if (!rect) return;
                const dx = ((e.clientX - dragStartX) / rect.width) * imageWidth;
                const dy = ((e.clientY - dragStartY) / rect.height) * imageHeight;

                let newX = dragStartSelX + dx;
                let newY = dragStartSelY + dy;

                newX = Math.max(0, Math.min(imageWidth - selectionWidth, newX));
                newY = Math.max(0, Math.min(imageHeight - selectionHeight, newY));

                selectionX = newX;
                selectionY = newY;
            }
        } else if (isResizing && resizeHandle) {
            handleResize(e);
        }
    }

    function handleMouseUp() {
        if (line) {
            const angle = angleFromLine(line.x2 - line.x1, line.y2 - line.y1, straightenAngle);
            line = null;
            endGesture();
            if (angle !== null) {
                straightenAngle = angle;
                lineMode = false;
            }
            return;
        }
        if (isDragging && firstClickPoint && selectionWidth > 5 && selectionHeight > 5) {
            firstClickPoint = null;
        }
        isDragging = false;
        isResizing = false;
        resizeHandle = null;
        endGesture();
    }

    function handleResize(e: MouseEvent) {
        if (!resizeHandle) return;
        const imgCoords = screenToImage(e.clientX, e.clientY);

        let width = selectionWidth;
        let height = selectionHeight;
        if (resizeHandle.includes('w')) width = selectionX + selectionWidth - imgCoords.x;
        if (resizeHandle.includes('e')) width = imgCoords.x - selectionX;
        if (resizeHandle.includes('n')) height = selectionY + selectionHeight - imgCoords.y;
        if (resizeHandle.includes('s')) height = imgCoords.y - selectionY;
        resizeSelection(resizeHandle, width, height);
    }

    function resizeSelection(handle: CropHandle, width: number, height: number) {
        const box = resizeCropBox(
            { x: selectionX, y: selectionY, width: selectionWidth, height: selectionHeight },
            handle,
            { width, height },
            aspectRatio,
            { width: imageWidth, height: imageHeight }
        );
        selectionX = box.x;
        selectionY = box.y;
        selectionWidth = box.width;
        selectionHeight = box.height;
    }

    function startResize(handle: CropHandle, e: MouseEvent) {
        e.stopPropagation();
        isResizing = true;
        beginGesture();
        resizeHandle = handle;
        dragStartSelX = selectionX;
        dragStartSelY = selectionY;
    }

    function isInsideSelection(x: number, y: number): boolean {
        return (
            x >= selectionX &&
            x <= selectionX + selectionWidth &&
            y >= selectionY &&
            y <= selectionY + selectionHeight
        );
    }

    /** Proportion of a box being drawn, which may still be smaller than a resize allows. */
    function adjustToAspectRatio() {
        if (!aspectRatio) return;

        const currentRatio = selectionWidth / selectionHeight;
        if (currentRatio > aspectRatio) {
            selectionWidth = selectionHeight * aspectRatio;
        } else {
            selectionHeight = selectionWidth / aspectRatio;
        }

        if (selectionX + selectionWidth > imageWidth) {
            selectionWidth = imageWidth - selectionX;
            selectionHeight = selectionWidth / aspectRatio;
        }
        if (selectionY + selectionHeight > imageHeight) {
            selectionHeight = imageHeight - selectionY;
            selectionWidth = selectionHeight * aspectRatio;
        }
    }

    function setAspectPreset(preset: typeof aspectPreset) {
        aspectPreset = preset;
        switch (preset) {
            case 'freeform':
                aspectRatio = null;
                break;
            case 'square':
                aspectRatio = 1;
                break;
            case 'landscape':
                aspectRatio = 16 / 9;
                break;
            case 'portrait':
                aspectRatio = 9 / 16;
                break;
            case 'photo':
                aspectRatio = 4 / 3;
                break;
        }
        if (hasSelection && aspectRatio) {
            resizeSelection('se', selectionWidth, selectionHeight);
        }
    }

    function resetSelection() {
        selectionX = 0;
        selectionY = 0;
        selectionWidth = 0;
        selectionHeight = 0;
        firstClickPoint = null;
    }

    /**
     * The whole frame, or its largest centered part in the chosen proportion. Focus moves to the
     * frame, where the arrow keys move and resize the box.
     */
    function selectWholeFrame() {
        let width = imageWidth;
        let height = imageHeight;
        if (aspectRatio) {
            if (width / height > aspectRatio) width = height * aspectRatio;
            else height = width / aspectRatio;
        }
        selectionX = (imageWidth - width) / 2;
        selectionY = (imageHeight - height) / 2;
        selectionWidth = width;
        selectionHeight = height;
        firstClickPoint = null;
        overlayEl?.focus();
    }

    /** Both edges are rounded and the size is their difference, so the box stays in the frame. */
    function pixelBox(start: number, length: number, limit: number): [number, number] {
        const from = Math.min(limit - 1, Math.max(0, Math.round(start)));
        const to = Math.min(limit, Math.round(start + length));
        return [from, Math.max(1, to - from)];
    }

    /** Without a box, a straightened frame is saved whole as the entire inscribed rectangle. */
    function handleApply() {
        if (!canApply) return;
        if (hasSelection) {
            const [x, width] = pixelBox(selectionX, selectionWidth, imageWidth);
            const [y, height] = pixelBox(selectionY, selectionHeight, imageHeight);
            onApply?.(x, y, width, height, straightenAngle);
        } else if (straightenAngle !== 0) {
            onApply?.(0, 0, imageWidth, imageHeight, straightenAngle);
        }
    }

    /** Keys the box handles do not reach window hotkeys such as image navigation. */
    function handleCropKeyDown(e: KeyboardEvent) {
        if (!hasSelection) {
            if (e.key === 'Enter' && canApply) {
                e.preventDefault();
                handleApply();
            }
            return;
        }

        const step = e.shiftKey ? 10 : 1;
        const resizing = e.ctrlKey;
        let handled = true;

        switch (e.key) {
            case 'ArrowLeft':
                if (resizing) resizeSelection('e', selectionWidth - step, selectionHeight);
                else selectionX = Math.max(0, selectionX - step);
                break;
            case 'ArrowRight':
                if (resizing) resizeSelection('e', selectionWidth + step, selectionHeight);
                else selectionX = Math.min(imageWidth - selectionWidth, selectionX + step);
                break;
            case 'ArrowUp':
                if (resizing) resizeSelection('s', selectionWidth, selectionHeight - step);
                else selectionY = Math.max(0, selectionY - step);
                break;
            case 'ArrowDown':
                if (resizing) resizeSelection('s', selectionWidth, selectionHeight + step);
                else selectionY = Math.min(imageHeight - selectionHeight, selectionY + step);
                break;
            case 'Enter':
                handleApply();
                break;
            case 'Escape':
                handleCancel();
                break;
            default:
                handled = false;
        }

        if (!handled) return;
        e.preventDefault();
        e.stopPropagation();
    }

    function handleCancel() {
        resetSelection();
        onCancel?.();
    }

    function getScreenBounds(x: number, y: number, width: number, height: number) {
        const topLeft = imageToScreen(x, y);
        const bottomRight = imageToScreen(x + width, y + height);
        return {
            left: topLeft.x,
            top: topLeft.y,
            width: bottomRight.x - topLeft.x,
            height: bottomRight.y - topLeft.y
        };
    }

    /** The frame the box is measured in. A box from another one is dropped with its gesture. */
    let measuredFrame = '';

    $effect(() => {
        if (source === null) return;
        const current = `${source}|${imageWidth}x${imageHeight}`;
        if (current === measuredFrame) return;
        measuredFrame = current;
        isDragging = false;
        isResizing = false;
        resizeHandle = null;
        line = null;
        endGesture();
        resetSelection();
    });

    $effect(() => {
        if (!active) {
            resetSelection();
            straightenAngle = 0;
            lineMode = false;
            line = null;
        }
    });

    let hasSelection = $derived(selectionWidth > 5 && selectionHeight > 5);
    let canApply = $derived(source !== null && (hasSelection || straightenAngle !== 0));
    let screenBounds = $derived(
        getScreenBounds(selectionX, selectionY, selectionWidth, selectionHeight)
    );
    /**
     * Dims everything excluded from the result. Without a box and with rotation, that is the edges
     * of the shown frame, where the canvas pushes the rotated corners.
     */
    let maskBounds = $derived(
        hasSelection
            ? screenBounds
            : straightenAngle !== 0
              ? getScreenBounds(0, 0, imageWidth, imageHeight)
              : null
    );
</script>

<svelte:window
    onresize={() => (viewport = { width: window.innerWidth, height: window.innerHeight })}
/>

{#if active}
    <!-- `role="application"`: the box handles arrows, Enter and Escape itself; a11y checks
         treat the role as non-interactive. -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
        bind:this={overlayEl}
        class="crop-overlay"
        onmousedown={handleMouseDown}
        onkeydown={handleCropKeyDown}
        role="application"
        aria-label={$t('aria.cropArea')}
        tabindex="0"
    >
        {#if maskBounds}
            <div class="dimmed-area top" style="height: {maskBounds.top}px;"></div>
            <div
                class="dimmed-area bottom"
                style="top: {maskBounds.top + maskBounds.height}px;"
            ></div>
            <div
                class="dimmed-area left"
                style="top: {maskBounds.top}px; height: {maskBounds.height}px; width: {maskBounds.left}px;"
            ></div>
            <div
                class="dimmed-area right"
                style="top: {maskBounds.top}px; height: {maskBounds.height}px; left: {maskBounds.left +
                    maskBounds.width}px;"
            ></div>
        {/if}

        {#if !hasSelection && (straightenAngle !== 0 || lineMode)}
            {@const frame = getScreenBounds(0, 0, imageWidth, imageHeight)}
            <div
                class="straighten-grid"
                style="left: {frame.left}px; top: {frame.top}px; width: {frame.width}px; height: {frame.height}px; --grid-color: {effectiveGridColor};"
            ></div>
        {/if}

        {#if line}
            <svg class="straighten-line" aria-hidden="true">
                <line
                    x1={line.x1}
                    y1={line.y1}
                    x2={line.x2}
                    y2={line.y2}
                    stroke={effectiveGridColor}
                />
            </svg>
        {/if}

        {#if hasSelection}
            <div
                class="selection-box"
                style="left: {screenBounds.left}px; top: {screenBounds.top}px; width: {screenBounds.width}px; height: {screenBounds.height}px; border-color: {effectiveGridColor};"
            >
                <div
                    class="grid-line vertical"
                    style="left: 33.33%; background: {effectiveGridColor}; opacity: 0.4;"
                ></div>
                <div
                    class="grid-line vertical"
                    style="left: 66.66%; background: {effectiveGridColor}; opacity: 0.4;"
                ></div>
                <div
                    class="grid-line horizontal"
                    style="top: 33.33%; background: {effectiveGridColor}; opacity: 0.4;"
                ></div>
                <div
                    class="grid-line horizontal"
                    style="top: 66.66%; background: {effectiveGridColor}; opacity: 0.4;"
                ></div>

                <!-- Handles are mouse-only; the keyboard resizes with Ctrl+arrows on the box. -->
                {#each HANDLE_DIRECTIONS as dir (dir)}
                    <div
                        class="resize-handle hit-24 {dir}"
                        style="background: {effectiveGridColor};"
                        aria-hidden="true"
                        onmousedown={(e) => startResize(dir, e)}
                    ></div>
                {/each}
            </div>

            <div
                class="size-display"
                style="left: {screenBounds.left +
                    screenBounds.width / 2}px; top: {screenBounds.top + screenBounds.height + 8}px;"
            >
                {Math.round(selectionWidth)} x {Math.round(selectionHeight)}
            </div>
        {/if}

        {#if lineMode && !line}
            <div class="hint-text">{$t('crop.lineHint')}</div>
        {:else if !hasSelection && straightenAngle === 0 && !line}
            <div class="hint-text">{$t('crop.hint')}</div>
        {/if}
    </div>

    <div
        bind:this={toolbarEl}
        bind:offsetWidth={toolbarWidth}
        bind:offsetHeight={toolbarHeight}
        class="crop-toolbar"
        class:placed={toolbarPosition !== null}
        class:dragging={toolbarGrab !== null}
        style:left={toolbarPosition ? `${toolbarPosition.x}px` : null}
        style:top={toolbarPosition ? `${toolbarPosition.y}px` : null}
        role="group"
        aria-label={$t('crop.toolbar')}
    >
        <button
            type="button"
            class="toolbar-grip"
            aria-label={$t('aria.movePanel', { values: { title: $t('crop.toolbar') } })}
            title={$t('crop.moveHint')}
            onpointerdown={handleGripPointerDown}
            onpointermove={handleGripPointerMove}
            onpointerup={() => (toolbarGrab = null)}
            onpointercancel={() => (toolbarGrab = null)}
            ondblclick={() => (toolbarPoint = null)}
            onkeydown={handleGripKeyDown}
        >
            <Icon name="grip" size={14} />
        </button>

        <div class="toolbar-section">
            <span class="toolbar-label">{$t('crop.selection')}:</span>
            <ToggleGroup
                value={aspectPreset}
                onchange={setAspectPreset}
                label={$t('crop.selection')}
                textIndicator
            >
                <ToggleOption value="freeform">{$t('crop.freeform')}</ToggleOption>
                <ToggleOption value="square">1:1</ToggleOption>
                <ToggleOption value="landscape">16:9</ToggleOption>
                <ToggleOption value="portrait">9:16</ToggleOption>
                <ToggleOption value="photo">4:3</ToggleOption>
            </ToggleGroup>
        </div>

        <div class="toolbar-section">
            <span class="toolbar-label">{$t('crop.straighten')}:</span>
            <Switch
                checked={lineMode}
                label={$t('crop.lineTool')}
                title={$t('crop.lineToolDesc')}
                onchange={(checked) => (lineMode = checked)}
            />
            <div class="angle-slider">
                <Slider
                    value={straightenAngle}
                    min={-MAX_STRAIGHTEN}
                    max={MAX_STRAIGHTEN}
                    step={0.1}
                    label={$t('crop.straightenAngle')}
                    showLabel={false}
                    showValue={false}
                    layout="inline"
                    resetValue={0}
                    onchange={setStraighten}
                />
            </div>
            <span class="angle-field underline-field">
                <input
                    class="angle-input"
                    type="number"
                    min={-MAX_STRAIGHTEN}
                    max={MAX_STRAIGHTEN}
                    step="0.1"
                    aria-label={$t('crop.straightenAngle')}
                    value={straightenAngle}
                    onchange={(e) => setStraighten(Number(e.currentTarget.value))}
                />
                <span class="angle-unit">°</span>
                <StepperArrows
                    increaseLabel={$t('common.increase')}
                    decreaseLabel={$t('common.decrease')}
                    onstep={(delta) =>
                        setStraighten(Math.round((straightenAngle + delta * 0.1) * 10) / 10)}
                />
            </span>
        </div>

        <div class="toolbar-actions">
            {#if hasSelection}
                <IconButton size="sm" title={$t('crop.reset')} onclick={resetSelection}>
                    <Icon name="reset" size={16} />
                </IconButton>
            {:else}
                <IconButton size="sm" title={$t('crop.selectWhole')} onclick={selectWholeFrame}>
                    <Icon name="selectAll" size={16} />
                </IconButton>
            {/if}
            <IconButton size="sm" title={$t('crop.cancel')} onclick={handleCancel}>
                <Icon name="close" size={16} />
            </IconButton>
            <IconButton
                size="sm"
                class="crop-apply"
                title={$t('crop.apply')}
                disabled={!canApply}
                onclick={handleApply}
            >
                <Icon name="check" size={16} />
            </IconButton>
        </div>
    </div>
{/if}

<style>
    .crop-overlay {
        position: absolute;
        inset: 0;
        z-index: 50;
        cursor: crosshair;
    }

    .dimmed-area {
        position: absolute;
        background: var(--on-dark-scrim-soft);
        pointer-events: none;
    }

    .dimmed-area.top {
        top: 0;
        left: 0;
        right: 0;
    }

    .dimmed-area.bottom {
        left: 0;
        right: 0;
        bottom: 0;
    }

    .dimmed-area.left {
        left: 0;
    }

    .dimmed-area.right {
        right: 0;
    }

    /* Box and handle edges are literal black because they sit on the frame, not a dark backing. */
    .selection-box {
        position: absolute;
        border: 2px solid;
        box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.5);
        cursor: move;
    }

    .grid-line {
        position: absolute;
        pointer-events: none;
    }

    .grid-line.vertical {
        width: 1px;
        top: 0;
        bottom: 0;
    }

    .grid-line.horizontal {
        height: 1px;
        left: 0;
        right: 0;
    }

    .resize-handle {
        position: absolute;
        width: 12px;
        height: 12px;
        border: 1px solid rgba(0, 0, 0, 0.3);
        border-radius: var(--radius-xs);
    }

    .resize-handle.nw {
        top: -6px;
        left: -6px;
        cursor: nwse-resize;
    }
    .resize-handle.n {
        top: -6px;
        left: 50%;
        margin-left: calc(-1 * var(--space-xs));
        cursor: ns-resize;
    }
    .resize-handle.ne {
        top: -6px;
        right: -6px;
        cursor: nesw-resize;
    }
    .resize-handle.w {
        top: 50%;
        left: -6px;
        margin-top: calc(-1 * var(--space-xs));
        cursor: ew-resize;
    }
    .resize-handle.e {
        top: 50%;
        right: -6px;
        margin-top: calc(-1 * var(--space-xs));
        cursor: ew-resize;
    }
    .resize-handle.sw {
        bottom: -6px;
        left: -6px;
        cursor: nesw-resize;
    }
    .resize-handle.s {
        bottom: -6px;
        left: 50%;
        margin-left: calc(-1 * var(--space-xs));
        cursor: ns-resize;
    }
    .resize-handle.se {
        bottom: -6px;
        right: -6px;
        cursor: nwse-resize;
    }

    .resize-handle:focus-visible {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: 2px;
    }

    .crop-overlay:focus-visible {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: -2px;
    }

    .size-display {
        position: absolute;
        transform: translateX(-50%);
        background: var(--on-dark-scrim);
        color: var(--on-dark-strong);
        padding: var(--space-2xs) var(--space-sm);
        border-radius: var(--radius-sm);
        font-size: var(--font-sm);
        font-family: monospace;
        white-space: nowrap;
        pointer-events: none;
    }

    .hint-text {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        background: var(--on-dark-scrim);
        color: var(--on-dark-strong);
        padding: var(--space-md) var(--space-lg);
        border-radius: var(--radius-lg);
        font-size: var(--font-lg);
        pointer-events: none;
    }

    /* Cropping hides the thumbnail strip, so the default position is at the canvas bottom edge. */
    .crop-toolbar {
        position: absolute;
        bottom: var(--space-sm);
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: var(--space-lg);
        padding: var(--space-2xs) var(--space-sm) var(--space-2xs) var(--space-2xs);
        background: var(--on-dark-panel);
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow-lg), var(--shadow-hairline);
        backdrop-filter: blur(20px);
        color: var(--on-dark);
        z-index: var(--z-viewer-tool);
        -webkit-app-region: no-drag;

        --toggle-group-bg: var(--on-dark-fill);
        --toggle-bg-active: var(--on-dark-fill-active);
        --toggle-bg-hover: transparent;
        --toggle-fg: var(--on-dark-muted);
        --toggle-fg-hover: var(--on-dark);
        --toggle-fg-active: var(--on-dark-strong);

        --switch-track: var(--on-dark-fill-hover);
        --switch-thumb: var(--on-dark-secondary);
        --switch-track-on: var(--on-dark-accent);
        --switch-thumb-on: var(--on-dark-strong);
        --switch-fg: var(--on-dark-secondary);
        --switch-label-size: var(--font-sm);

        --slider-track: var(--on-dark-track);
        --slider-fill: var(--on-dark-accent);
        --slider-thumb: var(--on-dark-strong);

        --icon-btn-fg: var(--on-dark-secondary);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg-hover: var(--on-dark-fill-hover);
    }

    .crop-toolbar.placed {
        position: fixed;
        bottom: auto;
        transform: none;
    }

    .crop-toolbar.dragging {
        box-shadow: var(--shadow-xl), var(--shadow-hairline);
    }

    .toolbar-grip {
        display: flex;
        align-items: center;
        justify-content: center;
        align-self: stretch;
        width: 16px;
        padding: 0;
        background: none;
        border: none;
        border-radius: var(--radius-sm);
        color: var(--on-dark-idle);
        cursor: grab;
        touch-action: none;
        transition: color var(--duration-fast);
    }

    .toolbar-grip:hover {
        color: var(--on-dark-secondary);
    }

    .dragging > .toolbar-grip {
        cursor: grabbing;
    }

    .toolbar-grip:focus-visible {
        outline: 2px solid var(--on-dark-accent);
        outline-offset: -2px;
    }

    .toolbar-section {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .toolbar-label {
        font-size: var(--font-sm);
        color: var(--on-dark-muted);
        white-space: nowrap;
    }

    .straighten-grid {
        position: absolute;
        pointer-events: none;
        opacity: 0.35;
        background-image:
            linear-gradient(to right, var(--grid-color) 1px, transparent 1px),
            linear-gradient(to bottom, var(--grid-color) 1px, transparent 1px);
        background-size: 12.5% 12.5%;
    }

    .straighten-line {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
        stroke-width: 2;
    }

    .angle-slider {
        width: 140px;
    }

    /* Arrows follow the degree sign and show only on focus; their space is always reserved so the
       panel width stays constant. */
    .angle-field {
        --stepper-fg: var(--on-dark-muted);
        --stepper-fg-hover: var(--on-dark-strong);
        --underline-focus: var(--on-dark-accent);

        display: inline-flex;
        align-items: center;
        gap: var(--space-3xs);
        padding: var(--space-2xs) var(--space-2xs) var(--space-2xs) var(--space-xs);
        color: var(--on-dark-strong);
    }

    .angle-field :global(.stepper) {
        opacity: 0;
        pointer-events: none;
    }

    .angle-field:focus-within :global(.stepper) {
        opacity: 1;
        pointer-events: auto;
    }

    .angle-input {
        width: 36px;
        padding: 0;
        border: none;
        background: transparent;
        color: var(--on-dark-strong);
        font-family: inherit;
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        text-align: center;
    }

    .angle-input:focus {
        outline: none;
    }

    .angle-input::-webkit-inner-spin-button {
        display: none;
    }

    .angle-unit {
        font-size: var(--font-sm);
        color: var(--on-dark-muted);
    }

    .toolbar-actions {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        margin-left: auto;
    }

    .toolbar-actions :global(.crop-apply) {
        --icon-btn-bg: var(--on-dark-accent);
        --icon-btn-fg: var(--on-dark-strong);
        --icon-btn-bg-hover: var(--on-dark-accent);
        --icon-btn-fg-hover: var(--on-dark-strong);
    }

    .toolbar-actions :global(.crop-apply:hover:not(:disabled)) {
        filter: brightness(1.1);
    }
</style>
