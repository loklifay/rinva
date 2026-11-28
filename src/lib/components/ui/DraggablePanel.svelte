<script lang="ts">
    import type { Snippet } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import { panelsStore, type PanelId, type PanelPosition } from '#lib/stores/panels.svelte.js';
    import CloseButton from './CloseButton.svelte';

    interface Props {
        panelId: PanelId;
        title: string;
        position: PanelPosition;
        visible?: boolean;
        isMaximized?: boolean;
        closable?: boolean;
        locked?: boolean;
        width?: number;
        /** With `onWidthChange`, adds a width handle on the edge facing the window center. */
        minWidth?: number;
        maxWidth?: number;
        onWidthChange?: (width: number) => void;
        backgroundOpacity?: number;
        headerExtra?: Snippet;
        children: Snippet;
        onClose?: () => void;
        onPositionChange?: (position: PanelPosition) => void;
    }

    let {
        panelId,
        title,
        position,
        visible = true,
        isMaximized = false,
        closable = true,
        locked = false,
        width = 300,
        minWidth = width,
        maxWidth = width,
        onWidthChange,
        backgroundOpacity,
        headerExtra,
        children,
        onClose,
        onPositionChange
    }: Props = $props();

    let panelRef: HTMLDivElement | undefined = $state();
    let panelHeight = $state(400);

    let isDragging = $state(false);
    let dragCurrentX = $state(0);
    let dragCurrentY = $state(0);
    let previewPosition = $state<PanelPosition | null>(null);

    let observer: ResizeObserver | undefined;
    let resizeTimer: ReturnType<typeof setTimeout>;

    $effect(() => {
        observer = new ResizeObserver((entries) => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                for (const entry of entries) {
                    panelHeight = entry.contentRect.height;
                    panelsStore.setHeight(panelId, panelHeight);
                }
            }, 150);
        });
        return () => {
            clearTimeout(resizeTimer);
            observer?.disconnect();
            observer = undefined;
        };
    });

    $effect(() => {
        if (!panelRef || !observer || !visible) return;
        observer.observe(panelRef);
        const ref = panelRef;
        const obs = observer;
        return () => obs.unobserve(ref);
    });

    $effect(() => {
        panelsStore.registerPanel(panelId, position, panelHeight, visible);
    });

    $effect(() => {
        const id = panelId;
        return () => {
            panelsStore.setVisible(id, false);
        };
    });

    let positionStyles = $derived(panelsStore.getPositionStyles(panelId, isMaximized));

    function getClosestPosition(x: number, y: number): PanelPosition {
        return panelsStore.getClosestPosition(x, y, window.innerWidth, window.innerHeight);
    }

    function handleMouseDown(e: MouseEvent) {
        isDragging = true;
        dragCurrentX = e.clientX;
        dragCurrentY = e.clientY;
        previewPosition = position;
        e.preventDefault();
        e.stopPropagation();
    }

    function handleMouseMove(e: MouseEvent) {
        if (!isDragging) return;
        dragCurrentX = e.clientX;
        dragCurrentY = e.clientY;
        previewPosition = getClosestPosition(dragCurrentX, dragCurrentY);
    }

    function handleMouseUp() {
        if (isDragging && previewPosition && previewPosition !== position) {
            onPositionChange?.(previewPosition);
        }
        isDragging = false;
        previewPosition = null;
    }

    function handleTitleKeyDown(e: KeyboardEvent) {
        const [vertical, horizontal] = position.split('-');
        let next: PanelPosition;
        switch (e.key) {
            case 'ArrowLeft':
                next = `${vertical}-left` as PanelPosition;
                break;
            case 'ArrowRight':
                next = `${vertical}-right` as PanelPosition;
                break;
            case 'ArrowUp':
                next = `top-${horizontal}` as PanelPosition;
                break;
            case 'ArrowDown':
                next = `bottom-${horizontal}` as PanelPosition;
                break;
            default:
                return;
        }
        e.preventDefault();
        if (next !== position) onPositionChange?.(next);
    }

    /**
     * Panels sit inside the viewer canvas, so dragging a panel must not pan the image. The menu's
     * outside-click handler listens in the capture phase.
     */
    function containPointer(node: HTMLElement) {
        const stop = (event: PointerEvent) => event.stopPropagation();
        node.addEventListener('pointerdown', stop);
        return () => node.removeEventListener('pointerdown', stop);
    }

    let growsLeft = $derived(position.endsWith('-right'));
    const WIDTH_STEP = 16;

    function clampWidth(next: number): number {
        return Math.min(maxWidth, Math.max(minWidth, next));
    }

    function handleResizeDown(e: PointerEvent) {
        if (e.button !== 0) return;
        const handle = e.currentTarget as HTMLElement;
        const startX = e.clientX;
        const startWidth = width;
        handle.setPointerCapture(e.pointerId);
        const move = (event: PointerEvent) => {
            const dx = event.clientX - startX;
            onWidthChange?.(clampWidth(startWidth + (growsLeft ? -dx : dx)));
        };
        const end = () => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
        e.preventDefault();
        e.stopPropagation();
    }

    function handleResizeKeyDown(e: KeyboardEvent) {
        const outward = growsLeft ? 'ArrowLeft' : 'ArrowRight';
        const inward = growsLeft ? 'ArrowRight' : 'ArrowLeft';
        if (e.key !== outward && e.key !== inward) return;
        e.preventDefault();
        onWidthChange?.(clampWidth(width + (e.key === outward ? WIDTH_STEP : -WIDTH_STEP)));
    }

    $effect(() => {
        if (!isDragging) return;
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    });
</script>

{#if visible}
    {#if isDragging}
        <div class="position-zones">
            <div class="position-zone top-left" class:active={previewPosition === 'top-left'}></div>
            <div
                class="position-zone top-right"
                class:active={previewPosition === 'top-right'}
            ></div>
            <div
                class="position-zone bottom-left"
                class:active={previewPosition === 'bottom-left'}
            ></div>
            <div
                class="position-zone bottom-right"
                class:active={previewPosition === 'bottom-right'}
            ></div>
        </div>
    {/if}

    <div
        bind:this={panelRef}
        {@attach containPointer}
        class="draggable-panel"
        role="region"
        aria-label={title}
        class:locked
        class:dragging={isDragging}
        class:position-top-left={position === 'top-left'}
        class:position-top-right={position === 'top-right'}
        class:position-bottom-left={position === 'bottom-left'}
        class:position-bottom-right={position === 'bottom-right'}
        style:width="{width}px"
        style:top={positionStyles.top}
        style:right={positionStyles.right}
        style:bottom={positionStyles.bottom}
        style:left={positionStyles.left}
        style:max-height={positionStyles.maxHeight}
        style:background={backgroundOpacity !== undefined
            ? `rgba(var(--on-dark-panel-rgb), ${backgroundOpacity})`
            : undefined}
    >
        <div class="panel-header">
            <button
                class="panel-title"
                onmousedown={handleMouseDown}
                onkeydown={handleTitleKeyDown}
                aria-label={$t('aria.movePanel', { values: { title } })}
                title={$t('aria.movePanel', { values: { title } })}
            >
                {title}
            </button>
            <div class="panel-controls">
                {#if headerExtra}
                    {@render headerExtra()}
                {/if}
                {#if closable}
                    <CloseButton variant="dark" onclick={onClose} />
                {/if}
            </div>
        </div>

        <div class="panel-body">
            {@render children()}
        </div>

        {#if onWidthChange && maxWidth > minWidth}
            <button
                class="resize-handle"
                class:at-left={growsLeft}
                aria-label={$t('aria.resizePanel', { values: { title } })}
                title={$t('aria.resizePanel', { values: { title } })}
                onpointerdown={handleResizeDown}
                onkeydown={handleResizeKeyDown}
            ></button>
        {/if}
    </div>
{/if}

<style>
    .position-zones {
        position: fixed;
        inset: 0;
        z-index: var(--z-viewer-tool);
        pointer-events: none;
    }

    .position-zone {
        position: absolute;
        width: 50%;
        height: 50%;
        border: 2px dashed transparent;
        transition:
            background-color var(--duration-base),
            border-color var(--duration-base);
    }

    .position-zone.top-left {
        top: 0;
        left: 0;
    }

    .position-zone.top-right {
        top: 0;
        right: 0;
    }

    .position-zone.bottom-left {
        bottom: 0;
        left: 0;
    }

    .position-zone.bottom-right {
        bottom: 0;
        right: 0;
    }

    .position-zone.active {
        background: var(--on-dark-fill);
        border-color: var(--on-dark-border-bright);
    }

    .draggable-panel {
        position: fixed;
        background: var(--on-dark-panel);
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-xl);
        box-shadow: var(--shadow-lg);
        backdrop-filter: blur(20px);
        z-index: calc(var(--z-viewer-tool) + 1);
        cursor: move;
        user-select: none;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        transition:
            top var(--duration-slow),
            right var(--duration-slow),
            bottom var(--duration-slow),
            left var(--duration-slow);
    }

    .draggable-panel.dragging {
        opacity: 0.9;
        transition: none;
    }

    .draggable-panel.locked {
        border-color: var(--on-dark-accent-border);
    }

    .resize-handle {
        position: absolute;
        top: var(--space-lg);
        bottom: var(--space-lg);
        right: 0;
        width: 8px;
        padding: 0;
        border: none;
        background: transparent;
        cursor: ew-resize;
        touch-action: none;
    }

    .resize-handle.at-left {
        right: auto;
        left: 0;
    }

    .resize-handle::after {
        content: '';
        position: absolute;
        top: 50%;
        left: 3px;
        width: 2px;
        height: 32px;
        border-radius: var(--radius-pill);
        background: var(--on-dark-border-bright);
        opacity: 0;
        translate: 0 -50%;
        transition: opacity var(--duration-base);
    }

    .resize-handle:hover::after,
    .resize-handle:focus-visible::after {
        opacity: 1;
    }

    .resize-handle:focus-visible {
        outline: none;
    }

    .panel-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: var(--space-sm) var(--space-md);
        border-bottom: 1px solid var(--on-dark-border-soft);
    }

    .panel-title {
        flex: 1;
        min-width: 0;
        padding: 0;
        background: transparent;
        border: none;
        font-family: inherit;
        font-size: var(--font-md);
        font-weight: var(--weight-semibold);
        color: var(--on-dark-strong);
        text-align: left;
        cursor: move;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .panel-controls {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    /* A scroll-linked edge fade hints at more content; when everything fits the timeline is
       inactive and there is no fade. */
    .panel-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-width: none;
        cursor: default;
        mask-image: linear-gradient(
            to bottom,
            transparent 0,
            black var(--panel-fade-top),
            black calc(100% - var(--panel-fade-bottom)),
            transparent 100%
        );
        animation: panel-scroll-fade linear both;
        animation-timeline: scroll(self);
    }

    .panel-body::-webkit-scrollbar {
        display: none;
    }

    @property --panel-fade-top {
        syntax: '<length>';
        inherits: false;
        initial-value: 0px;
    }

    @property --panel-fade-bottom {
        syntax: '<length>';
        inherits: false;
        initial-value: 0px;
    }

    @keyframes panel-scroll-fade {
        0% {
            --panel-fade-top: 0px;
            --panel-fade-bottom: 24px;
        }
        8% {
            --panel-fade-top: 24px;
        }
        92% {
            --panel-fade-bottom: 24px;
        }
        100% {
            --panel-fade-top: 24px;
            --panel-fade-bottom: 0px;
        }
    }
</style>
