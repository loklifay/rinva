<script lang="ts">
    import {
        Button,
        CloseButton,
        Icon,
        IconButton,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import type { Snippet } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import { coalesceFrame } from '#lib/frameThrottle.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { loadImage } from '#lib/services/tauri/imageService.js';
    import { MAX_COMPARE, compareGrid, supportsPairModes } from './compareLayout';
    import { isPixelated } from './fit';
    import { observeSize } from '#lib/services/observe-size.js';
    import { fileNameOf } from '#lib/paths.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText } from '#lib/errors.js';

    interface Props {
        leftImagePath: string;
        leftImageData: string;
        onClose: () => void;
    }

    let { leftImagePath, leftImageData, onClose }: Props = $props();

    type CompareMode = 'side-by-side' | 'overlay' | 'difference';

    /** A frame in the comparison: path and an address already usable by `<img>`. */
    interface Pane {
        path: string;
        src: string;
    }

    let mode = $state<CompareMode>('side-by-side');
    /** Frames added to the open one, which is always first. */
    let added = $state<Pane[]>([]);
    let pickerOpen = $state(false);
    let overlayOpacity = $state(50);
    let syncZoom = $state(true);
    let zoom = $state(1);
    let panX = $state(0);
    let panY = $state(0);
    let isDragging = $state(false);
    let dragStartX = 0;
    let dragStartY = 0;
    let startPanX = 0;
    let startPanY = 0;

    let panes = $derived<Pane[]>([{ path: leftImagePath, src: leftImageData }, ...added]);
    let grid = $derived(compareGrid(panes.length));
    let pairModes = $derived(supportsPairModes(panes.length));

    $effect(() => {
        if (!pairModes && mode !== 'side-by-side') mode = 'side-by-side';
    });

    let selectToken = 0;

    async function addImage(path: string) {
        if (panes.length >= MAX_COMPARE) return;
        if (panes.some((pane) => pane.path === path)) return;

        const token = ++selectToken;
        try {
            const result = await loadImage(path);
            if (token !== selectToken) return;
            added = [...added, { path, src: result.data }];
            pickerOpen = false;
        } catch (e) {
            if (token === selectToken) {
                toast.error(`${$t('toast.fileLoadFailed')}: ${errorText(e)}`);
            }
        }
    }

    function removePane(path: string) {
        added = added.filter((pane) => pane.path !== path);
    }

    function handleWheel(e: WheelEvent) {
        e.preventDefault();
        const delta = e.deltaY > 0 ? 0.9 : 1.1;
        zoom = Math.max(0.1, Math.min(10, zoom * delta));
    }

    function handleMouseDown(e: MouseEvent) {
        isDragging = true;
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        startPanX = panX;
        startPanY = panY;
    }

    const panThrottle = coalesceFrame(
        ({ x, y }: { x: number; y: number }) => {
            panX = x;
            panY = y;
        },
        { x: 0, y: 0 }
    );

    function handleMouseMove(e: MouseEvent) {
        if (!isDragging) return;
        panThrottle.push({
            x: startPanX + (e.clientX - dragStartX),
            y: startPanY + (e.clientY - dragStartY)
        });
    }

    function handleMouseUp() {
        if (!isDragging) return;
        isDragging = false;
        panThrottle.flush();
    }

    function handleKeydown(e: KeyboardEvent) {
        if (e.key !== 'Escape') return;
        if (pickerOpen) {
            pickerOpen = false;
            return;
        }
        onClose();
    }

    /** Frame transform; an unsynchronized frame stays put. */
    function paneTransform(index: number): string {
        if (index > 0 && !syncZoom) return 'none';
        return `scale(${zoom}) translate(${panX / zoom}px, ${panY / zoom}px)`;
    }

    /**
     * Screen points per frame pixel at zoom 1, keyed by frame address. CSS fits the frames, so the
     * scale is measured from the element rather than computed.
     */
    let fitScales = $state<Record<string, number>>({});

    function trackFitScale(node: HTMLImageElement) {
        const measure = () => {
            const src = node.getAttribute('src');
            if (src && node.naturalWidth > 0) {
                fitScales[src] = node.clientWidth / node.naturalWidth;
            }
        };
        node.addEventListener('load', measure);
        const stopObserving = observeSize(node, measure);
        return {
            destroy() {
                node.removeEventListener('load', measure);
                stopObserving();
            }
        };
    }

    function panePixelated(index: number, src: string): boolean {
        const paneZoom = index > 0 && !syncZoom ? 1 : zoom;
        return isPixelated((fitScales[src] ?? 0) * paneZoom);
    }

    let candidates = $derived(
        galleryStore.state.images.filter(
            (img) => !img.isArchive && !panes.some((pane) => pane.path === img.path)
        )
    );

    /** The picker is not virtualized: a button per folder file slows opening. */
    const PICKER_LIMIT = 200;
    let pickerQuery = $state('');
    let pickerMatches = $derived.by(() => {
        const q = pickerQuery.trim().toLowerCase();
        const filtered = q
            ? candidates.filter((i) => i.name.toLowerCase().includes(q))
            : candidates;
        return filtered.slice(0, PICKER_LIMIT);
    });
</script>

<svelte:window onkeydown={handleKeydown} onmousemove={handleMouseMove} onmouseup={handleMouseUp} />

<!-- ARIA has no interactive role for a zoomable canvas; `group` only announces the region. -->
{#snippet zoomPane(content: Snippet, interactive: boolean = true)}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
        class="image-container"
        role="group"
        aria-label={$t('compare.zoomArea')}
        onwheel={interactive ? handleWheel : undefined}
        onmousedown={interactive ? handleMouseDown : undefined}
    >
        {@render content()}
    </div>
{/snippet}

{#snippet pickerList(showEmpty: boolean)}
    <input
        class="picker-filter"
        type="text"
        placeholder={$t('compare.filter')}
        bind:value={pickerQuery}
    />
    <div class="image-list">
        {#each pickerMatches as img (img.path)}
            <button class="image-pick-btn" onclick={() => addImage(img.path)}>
                {img.name}
            </button>
        {:else}
            {#if showEmpty}
                <p class="select-hint">{$t('search.noResults')}</p>
            {/if}
        {/each}
    </div>
{/snippet}

{#snippet overlayImages()}
    <img
        src={panes[0].src}
        alt={$t('compare.original')}
        class="overlay-base"
        class:pixelated={panePixelated(0, panes[0].src)}
        use:trackFitScale
        style:transform={paneTransform(0)}
        draggable="false"
    />
    <img
        src={panes[1].src}
        alt={$t('compare.current')}
        class="overlay-top"
        class:difference={mode === 'difference'}
        class:pixelated={panePixelated(0, panes[1].src)}
        use:trackFitScale
        style:transform={paneTransform(0)}
        style:opacity={mode === 'overlay' ? overlayOpacity / 100 : 1}
        draggable="false"
    />
{/snippet}

<div class="compare-overlay">
    <div class="compare-header">
        <h3>{$t('compare.title')}</h3>
        <div class="compare-modes">
            <ToggleGroup
                value={mode}
                onchange={(next) => (mode = next)}
                label={$t('compare.title')}
                variant="bare"
            >
                <ToggleOption value="side-by-side" class="mode-btn">
                    {$t('compare.sideBySide')}
                </ToggleOption>
                <ToggleOption
                    value="overlay"
                    class="mode-btn"
                    disabled={!pairModes}
                    title={pairModes ? undefined : $t('compare.pairOnly')}
                >
                    {$t('compare.overlay')}
                </ToggleOption>
                <ToggleOption
                    value="difference"
                    class="mode-btn"
                    disabled={!pairModes}
                    title={pairModes ? undefined : $t('compare.pairOnly')}
                >
                    {$t('compare.difference')}
                </ToggleOption>
            </ToggleGroup>
        </div>
        {#if mode === 'overlay'}
            <div class="opacity-control">
                <span>{$t('compare.opacity')}: {overlayOpacity}%</span>
                <input type="range" min="0" max="100" bind:value={overlayOpacity} />
            </div>
        {/if}
        <div class="header-end">
            <span class="compare-count">{panes.length} / {MAX_COMPARE}</span>
            <Button
                size="sm"
                onclick={() => (pickerOpen = true)}
                disabled={panes.length >= MAX_COMPARE || candidates.length === 0}
            >
                <Icon name="plus" size={14} />
                {$t('compare.add')}
            </Button>
            <label class="sync-label">
                <input type="checkbox" bind:checked={syncZoom} />
                {$t('compare.syncZoom')}
            </label>
            <CloseButton size={32} onclick={onClose} />
        </div>
    </div>

    <div class="compare-body">
        {#if panes.length === 1}
            <div class="compare-panel">
                {#snippet lone()}
                    <img
                        src={panes[0].src}
                        alt={$t('compare.original')}
                        class:pixelated={panePixelated(0, panes[0].src)}
                        use:trackFitScale
                        style:transform={paneTransform(0)}
                        draggable="false"
                    />
                {/snippet}
                {@render zoomPane(lone)}
                <span class="panel-label">{fileNameOf(panes[0].path)}</span>
            </div>
            <div class="compare-panel picker inline">
                <p class="select-hint">{$t('compare.select')}</p>
                {@render pickerList(false)}
            </div>
        {:else if mode === 'side-by-side'}
            <div
                class="compare-grid"
                style:--compare-columns={grid.columns}
                style:--compare-rows={grid.rows}
            >
                {#each panes as pane, index (pane.path)}
                    <div class="compare-panel">
                        {#snippet paneImage()}
                            <img
                                src={pane.src}
                                alt={fileNameOf(pane.path)}
                                class:pixelated={panePixelated(index, pane.src)}
                                use:trackFitScale
                                style:transform={paneTransform(index)}
                                draggable="false"
                            />
                        {/snippet}
                        {@render zoomPane(paneImage, index === 0 || syncZoom)}
                        {#if index > 0}
                            <div class="panel-remove">
                                <IconButton
                                    size={28}
                                    title={$t('compare.remove')}
                                    label="{$t('compare.remove')}: {fileNameOf(pane.path)}"
                                    onclick={() => removePane(pane.path)}
                                >
                                    <Icon name="close" size={14} strokeWidth={2} />
                                </IconButton>
                            </div>
                        {/if}
                        <span class="panel-label">{fileNameOf(pane.path)}</span>
                    </div>
                {/each}
            </div>
        {:else}
            <div class="compare-panel overlay-panel">
                {@render zoomPane(overlayImages)}
            </div>
        {/if}
    </div>

    {#if pickerOpen}
        <div class="picker-sheet">
            <div class="picker-head">
                <span>{$t('compare.select')}</span>
                <CloseButton size={28} onclick={() => (pickerOpen = false)} />
            </div>
            {@render pickerList(true)}
        </div>
    {/if}
</div>

<style>
    .compare-overlay {
        position: fixed;
        inset: 0;
        z-index: var(--z-compare);
        background: var(--bg-primary, #0a0a0a);
        display: flex;
        flex-direction: column;
        -webkit-app-region: no-drag;
    }

    .compare-header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-sm) var(--space-lg);
        padding: var(--space-md) var(--space-lg);
        padding-right: calc(var(--window-controls-reserve) + var(--space-sm));
        background: var(--bg-secondary, #1a1a1a);
        border-bottom: 1px solid var(--border, #333);
        user-select: none;
        -webkit-app-region: drag;
    }

    .compare-header > :global(*),
    :global(:root[data-window-fullscreen]) .compare-header {
        -webkit-app-region: no-drag;
    }

    .compare-header h3 {
        margin: 0;
        font-size: var(--font-lg);
        font-weight: var(--weight-semibold);
        color: var(--text-primary, #fff);
    }

    .compare-modes {
        display: flex;
        gap: var(--space-2xs);
    }

    .header-end {
        display: flex;
        align-items: center;
        gap: var(--space-lg);
        margin-inline-start: auto;
    }

    .compare-count {
        font-size: var(--font-sm);
        color: var(--text-secondary, #888);
        font-variant-numeric: tabular-nums;
    }

    .compare-modes :global(.mode-btn) {
        padding: var(--space-xs) var(--space-md);
        border: 1px solid var(--border, #333);
        border-radius: var(--radius-md);
        background: transparent;
        color: var(--text-secondary, #888);
        font-size: var(--font-sm);
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            border-color var(--duration-base),
            color var(--duration-base);
    }

    .compare-modes :global(.mode-btn:hover) {
        background: var(--bg-tertiary, #252525);
        color: var(--text-primary, #fff);
    }

    .compare-modes :global(.mode-btn.active) {
        background: var(--accent, #3b82f6);
        /* Not `white`: in the dark theme --accent is already white. */
        color: var(--accent-text, #fff);
        border-color: var(--accent, #3b82f6);
    }

    .compare-modes :global(.mode-btn:disabled) {
        opacity: 0.4;
        cursor: not-allowed;
    }

    .opacity-control {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        font-size: var(--font-sm);
        color: var(--text-secondary, #888);
    }

    .opacity-control input[type='range'] {
        width: 80px;
        accent-color: var(--accent, #3b82f6);
    }

    .sync-label {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-sm);
        color: var(--text-secondary, #888);
        cursor: pointer;
    }

    .compare-body {
        flex: 1;
        display: flex;
        overflow: hidden;
    }

    /* A grid rather than a row of flex columns: with two rows each frame needs its own height, or
       the lower row squeezes the upper into a strip. */
    .compare-grid {
        flex: 1;
        display: grid;
        grid-template-columns: repeat(var(--compare-columns), 1fr);
        grid-template-rows: repeat(var(--compare-rows), 1fr);
        gap: 2px;
        background: var(--border, #333);
        overflow: hidden;
    }

    .compare-panel {
        flex: 1;
        position: relative;
        overflow: hidden;
        background: var(--bg-primary, #0a0a0a);
    }

    .compare-panel.picker {
        display: flex;
        flex-direction: column;
        align-items: center;
        padding: var(--space-2xl);
        overflow-y: auto;
    }

    .select-hint {
        color: var(--text-secondary, #888);
        margin-bottom: var(--space-lg);
    }

    .image-list {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
        width: 100%;
        max-width: 400px;
    }

    .image-pick-btn {
        padding: var(--space-sm) var(--space-md);
        border: 1px solid var(--border, #333);
        border-radius: var(--radius-md);
        background: var(--bg-secondary, #1a1a1a);
        color: var(--text-primary, #fff);
        font-size: var(--font-md);
        cursor: pointer;
        text-align: left;
        transition: background var(--duration-base);
    }

    .image-pick-btn:hover {
        background: var(--bg-tertiary, #252525);
    }

    .image-container {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: grab;
        overflow: hidden;
    }

    .image-container:active {
        cursor: grabbing;
    }

    .image-container img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
        transform-origin: center center;
        user-select: none;
    }

    .image-container img.pixelated {
        image-rendering: pixelated;
    }

    .overlay-panel .image-container {
        position: relative;
    }

    .overlay-base,
    .overlay-top {
        position: absolute;
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }

    .overlay-top.difference {
        mix-blend-mode: difference;
    }

    .picker-filter {
        width: 100%;
        max-width: 400px;
        margin-bottom: var(--space-md);
        padding: var(--space-sm) var(--space-md);
        border: 1px solid var(--border, #333);
        border-radius: var(--radius-md);
        background: var(--bg-secondary, #1a1a1a);
        color: var(--text-primary, #fff);
        font-size: var(--font-md);
    }

    .picker-sheet {
        position: absolute;
        top: 64px;
        right: var(--space-lg);
        display: flex;
        flex-direction: column;
        width: 360px;
        max-height: calc(100% - 96px);
        padding: var(--space-md);
        background: var(--bg-secondary, #1a1a1a);
        border: 1px solid var(--border, #333);
        border-radius: var(--radius-lg);
        box-shadow: var(--shadow-md);
        overflow-y: auto;
    }

    .picker-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: var(--space-sm);
        color: var(--text-primary, #fff);
        font-size: var(--font-sm);
    }

    .panel-remove {
        position: absolute;
        top: var(--space-2xs);
        right: var(--space-2xs);
        z-index: 1;
    }

    .panel-label {
        position: absolute;
        bottom: 8px;
        left: 50%;
        transform: translateX(-50%);
        padding: var(--space-2xs) var(--space-md);
        background: var(--on-dark-scrim);
        border-radius: var(--radius-xl);
        font-size: var(--font-xs);
        color: var(--on-dark);
        white-space: nowrap;
        pointer-events: none;
    }
</style>
