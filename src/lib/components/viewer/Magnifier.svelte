<script lang="ts">
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { createHeldKey, isKeyboardBusy } from '#lib/services/keyboard/index.js';
    import { modifiers } from '#lib/services/modifier-keys.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import { coalesceFrame } from '#lib/frameThrottle.js';
    import { displayedRect, screenToImage, type ViewportGeometry } from './viewportMapping';
    import { isPixelated } from './fit';

    interface Props {
        imageData: string | null;
        geometry: ViewportGeometry;
        active: boolean;
        onActiveChange: (active: boolean) => void;
        /** Pointer position when enabled, before the first mouse move. */
        getPointer?: () => { x: number; y: number } | null;
    }

    let { imageData, geometry, active, onActiveChange, getPointer }: Props = $props();

    const {
        imageWidth,
        imageHeight,
        containerWidth,
        containerHeight,
        containerLeft,
        containerTop
    } = $derived(geometry);

    /** The parent owns the state; there is no local copy of `active`. */
    function setActive(value: boolean) {
        onActiveChange(value);
    }
    let mouseX = $state(0);
    let mouseY = $state(0);
    /** The cursor is known; `isInsideContainer` is not enough as (0, 0) is inside the container. */
    let hasPointer = $state(false);
    let magnifierZoom = $state(settingsStore.state.magnifier.zoom);
    let magnifierSize = $state(settingsStore.state.magnifier.size);

    const magnifierShortcut = $derived(settingsStore.state.shortcuts.magnifier);
    const activationMode = $derived(settingsStore.state.magnifier.activation);
    const enabled = $derived(settingsStore.state.magnifier.enabled);
    const heldKey = createHeldKey();

    function handleKeyDown(e: KeyboardEvent) {
        if (!enabled || isKeyboardBusy(e)) return;

        if (heldKey.press(e, magnifierShortcut)) {
            if (activationMode === 'hold') {
                setActive(true);
            } else if (activationMode === 'toggle') {
                setActive(!active);
            }
        }

        if (active) {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const delta = e.key === 'ArrowUp' ? 0.5 : -0.5;
                if (e.shiftKey) {
                    const newSize = Math.max(
                        100,
                        Math.min(750, magnifierSize + (delta > 0 ? 20 : -20))
                    );
                    magnifierSize = newSize;
                    settingsStore.setMagnifierSize(newSize);
                } else {
                    const newZoom = Math.max(1.5, Math.min(10, magnifierZoom + delta));
                    magnifierZoom = newZoom;
                    settingsStore.setMagnifierZoom(newZoom);
                }
            }
        }
    }

    function handleKeyUp(e: KeyboardEvent) {
        if (heldKey.release(e) && activationMode === 'hold') setActive(false);
    }

    function handleBlur() {
        if (heldKey.reset() && activationMode === 'hold') setActive(false);
    }

    const moveThrottle = coalesceFrame(
        ({ x, y }: { x: number; y: number }) => {
            mouseX = x;
            mouseY = y;
            hasPointer = true;
        },
        { x: 0, y: 0 }
    );

    function handleMouseMove(e: MouseEvent) {
        moveThrottle.push({ x: e.clientX, y: e.clientY });
    }

    const isInsideContainer = $derived(
        mouseX >= containerLeft &&
            mouseX <= containerLeft + containerWidth &&
            mouseY >= containerTop &&
            mouseY <= containerTop + containerHeight
    );

    function handleWheel(e: WheelEvent) {
        if (!active) return;

        e.preventDefault();
        e.stopPropagation();

        const delta = e.deltaY > 0 ? -0.1 : 0.1;

        if (e.shiftKey) {
            const newSize = Math.max(100, Math.min(750, magnifierSize + (delta > 0 ? 20 : -20)));
            magnifierSize = newSize;
            settingsStore.setMagnifierSize(newSize);
        } else {
            const newZoom = Math.max(1.5, Math.min(10, magnifierZoom + delta));
            magnifierZoom = newZoom;
            settingsStore.setMagnifierZoom(newZoom);
        }
    }

    /** Cursor offset from the frame center in frame pixels, and the display scale. */
    function getImagePosition() {
        const rect = displayedRect(geometry);
        const point = screenToImage(geometry, mouseX, mouseY);
        if (!rect || !point) return null;

        return {
            imgX: point.x - imageWidth / 2,
            imgY: point.y - imageHeight / 2,
            totalScale: rect.width / imageWidth
        };
    }

    $effect(() => {
        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        window.addEventListener('blur', handleBlur);

        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
            window.removeEventListener('blur', handleBlur);
        };
    });

    $effect(() => {
        if (!active) return;

        const pointer = getPointer?.();
        if (pointer) {
            mouseX = pointer.x;
            mouseY = pointer.y;
            hasPointer = true;
        }

        window.addEventListener('mousemove', handleMouseMove);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            moveThrottle.cancel();
            hasPointer = false;
        };
    });

    $effect(() => {
        magnifierZoom = settingsStore.state.magnifier.zoom;
        magnifierSize = settingsStore.state.magnifier.size;
    });
</script>

{#if active && imageData && enabled && hasPointer && isInsideContainer}
    {@const pos = getImagePosition()}
    {#if pos}
        {@const magnifiedScale = pos.totalScale * magnifierZoom}
        {@const bgWidth = imageWidth * magnifiedScale}
        {@const bgHeight = imageHeight * magnifiedScale}
        {@const bgX = magnifierSize / 2 - bgWidth / 2 - pos.imgX * magnifiedScale}
        {@const bgY = magnifierSize / 2 - bgHeight / 2 - pos.imgY * magnifiedScale}
        <div
            class="magnifier"
            role="img"
            aria-label={$t('aria.magnifier')}
            aria-describedby="magnifier-info"
            style:transform="translate({mouseX}px, {mouseY}px) translate(-50%, -50%)"
            style:width="{magnifierSize}px"
            style:height="{magnifierSize}px"
            onwheel={handleWheel}
        >
            <div class="magnifier-content">
                <div
                    class="magnifier-image"
                    class:pixelated={isPixelated(magnifiedScale)}
                    style:background-image="url({imageData})"
                    style:background-size="{bgWidth}px {bgHeight}px"
                    style:background-position="{bgX}px {bgY}px"
                ></div>
            </div>
            <!-- Not a live region: the scale is read with the magnifier via `aria-describedby`. -->
            <div class="magnifier-info" id="magnifier-info">
                <span class="zoom-level">{Math.round(magnifierZoom * 100)}%</span>
                {#if modifiers.shift}
                    <span class="size-hint">{magnifierSize}px</span>
                {/if}
            </div>
            <div class="magnifier-crosshair"></div>
        </div>
    {/if}
{/if}

<style>
    /* Position uses transform, not left/top, to avoid a layout pass per mouse move. The ring and
       crosshair sit on the frame; white with a black edge is visible on any image. */
    .magnifier {
        position: fixed;
        top: 0;
        left: 0;
        will-change: transform;
        border-radius: var(--radius-round);
        border: 2px solid rgba(255, 255, 255, 0.8);
        box-shadow:
            var(--shadow-md),
            inset 0 0 0 1px rgba(0, 0, 0, 0.3);
        overflow: hidden;
        pointer-events: auto;
        z-index: var(--z-viewer-tool);
        cursor: none;
    }

    .magnifier-content {
        width: 100%;
        height: 100%;
        position: relative;
        overflow: hidden;
        border-radius: var(--radius-round);
    }

    .magnifier-image {
        position: absolute;
        inset: 0;
        background-repeat: no-repeat;
        image-rendering: auto;
    }

    .magnifier-image.pixelated {
        image-rendering: pixelated;
    }

    .magnifier-crosshair {
        position: absolute;
        top: 50%;
        left: 50%;
        width: 20px;
        height: 20px;
        transform: translate(-50%, -50%);
        pointer-events: none;
    }

    .magnifier-crosshair::before,
    .magnifier-crosshair::after {
        content: '';
        position: absolute;
        background: rgba(255, 255, 255, 0.6);
    }

    .magnifier-crosshair::before {
        top: 50%;
        left: 0;
        right: 0;
        height: 1px;
        transform: translateY(-50%);
    }

    .magnifier-crosshair::after {
        left: 50%;
        top: 0;
        bottom: 0;
        width: 1px;
        transform: translateX(-50%);
    }

    .magnifier-info {
        position: absolute;
        bottom: 8px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        gap: var(--space-xs);
        background: var(--on-dark-scrim);
        padding: var(--space-3xs) var(--space-sm);
        border-radius: var(--radius-lg);
        font-size: var(--font-xs);
        color: var(--on-dark);
        pointer-events: none;
        white-space: nowrap;
    }

    .zoom-level {
        font-weight: var(--weight-medium);
    }

    .size-hint {
        color: var(--on-dark-secondary);
    }
</style>
