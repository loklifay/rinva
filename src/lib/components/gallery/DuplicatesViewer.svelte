<script lang="ts">
    import { onMount, untrack } from 'svelte';
    import { Button, Icon, IconButton } from '#lib/components/ui/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { loadImage } from '#lib/services/tauri/index.js';
    import { observeSize } from '#lib/services/observe-size.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import {
        duplicatesStore,
        isGroupWiped,
        type DuplicateGroup,
        type DuplicateImage
    } from '#lib/stores/duplicates.svelte.js';
    import { decimalPointFormat, formatFileSize } from '#lib/utils.js';
    import { folderOf } from '#lib/paths.js';
    import type { Size } from '../viewer/fit';
    import { matchBadge } from './duplicateMatch';
    import { actualPercent } from '#lib/stores/uiScale.svelte.js';
    import {
        FIT_VIEW,
        actualZoom,
        clampView,
        compareWithBest,
        cycleIndex,
        panBy,
        stageFit,
        stepIndex,
        zoomAt,
        type ViewState
    } from './duplicatesViewer';

    interface Props {
        groupId: number;
        imagePath: string;
        onClose: () => void;
        /** Strip previews are requested and owned by the duplicates window. */
        onStripShown: (paths: string[]) => void;
    }

    let { groupId, imagePath, onClose, onStripShown }: Props = $props();

    interface Frame {
        src: string;
        width: number;
        height: number;
    }

    const KEYBOARD_ZOOM_STEP = 1.25;

    let currentGroupId = $state(untrack(() => groupId));
    let currentPath = $state(untrack(() => imagePath));
    let view = $state<ViewState>(FIT_VIEW);
    let differenceMode = $state(false);
    let stageSize = $state<Size>({ width: 0, height: 0 });

    let rootRef: HTMLDivElement | undefined = $state();
    let stageRef: HTMLDivElement | undefined = $state();
    let stripRef: HTMLDivElement | undefined = $state();

    let groups = $derived(duplicatesStore.groups);
    let groupIndex = $derived(groups.findIndex((g) => g.id === currentGroupId));
    let group = $derived<DuplicateGroup | undefined>(groups[groupIndex]);
    let imageIndex = $derived(group ? group.images.findIndex((i) => i.path === currentPath) : -1);
    let image = $derived<DuplicateImage | undefined>(group?.images[imageIndex]);
    let best = $derived(group?.images.find((i) => i.isBest) ?? group?.images[0]);
    let badge = $derived(group ? matchBadge(group.matchType, group.similarity, $t) : null);
    let marked = $derived(image ? duplicatesStore.isSelected(image.path) : false);
    let wiped = $derived(group ? isGroupWiped(group, duplicatesStore.selectedForDeletion) : false);

    $effect(() => {
        if (!group || !image) onClose();
    });

    /**
     * Decoded frames by path. A frame is swapped only once ready: an empty flash between copies
     * breaks flicker comparison.
     */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- markup does not read the cache
    const frames = new Map<string, Promise<Frame | null>>();

    async function decodedSize(src: string): Promise<Size> {
        const probe = new Image();
        probe.src = src;
        try {
            await probe.decode();
        } catch {
            return { width: 0, height: 0 };
        }
        return { width: probe.naturalWidth, height: probe.naturalHeight };
    }

    /**
     * Dimensions come from the decoded frame: for an EXIF-rotated image the backend reports them
     * before rotation.
     */
    function requestFrame(img: DuplicateImage): Promise<Frame | null> {
        let frame = frames.get(img.path);
        if (!frame) {
            frame = (async () => {
                try {
                    const data = await loadImage(img.path);
                    const decoded = await decodedSize(data.data);
                    return {
                        src: data.data,
                        width: decoded.width || data.width || img.width,
                        height: decoded.height || data.height || img.height
                    };
                } catch (e) {
                    console.error(`Duplicate preview failed for ${img.path}:`, e);
                    return null;
                }
            })();
            frames.set(img.path, frame);
        }
        return frame;
    }

    let shown = $state<{ path: string; frame: Frame } | null>(null);
    let shownBest = $state<{ path: string; frame: Frame } | null>(null);
    let failedPath = $state<string | null>(null);

    $effect(() => {
        const target = image;
        if (!target) return;
        let stale = false;
        void requestFrame(target).then((frame) => {
            if (stale) return;
            if (frame) {
                shown = { path: target.path, frame };
                failedPath = null;
            } else {
                failedPath = target.path;
            }
        });
        return () => {
            stale = true;
        };
    });

    $effect(() => {
        const base = best;
        if (!differenceMode || !base) return;
        let stale = false;
        void requestFrame(base).then((frame) => {
            if (!stale) shownBest = frame ? { path: base.path, frame } : null;
        });
        return () => {
            stale = true;
        };
    });

    /**
     * Warms the current group and the start of its neighbours, and releases the rest so browsing
     * hundreds of groups does not hold hundreds of frames.
     */
    $effect(() => {
        const index = groupIndex;
        const list = groups;
        untrack(() => {
            // eslint-disable-next-line svelte/prefer-svelte-reactivity -- set lives for one pass
            const keep = new Set<string>();
            const strips: string[] = [];
            for (const offset of [0, 1, -1]) {
                const neighbour = list[index + offset];
                if (!neighbour) continue;
                strips.push(...neighbour.images.map((img) => img.path));
                const warm = offset === 0 ? neighbour.images : neighbour.images.slice(0, 2);
                for (const img of warm) {
                    keep.add(img.path);
                    void requestFrame(img);
                }
            }
            for (const path of frames.keys()) {
                if (!keep.has(path)) frames.delete(path);
            }
            onStripShown(strips);
        });
    });

    $effect(() => {
        void currentGroupId;
        view = FIT_VIEW;
    });

    let fitted = $derived<Size | null>(
        shown && stageSize.width > 0 && stageSize.height > 0
            ? stageFit(shown.frame, stageSize)
            : null
    );
    let bestFitted = $derived<Size | null>(
        shownBest && stageSize.width > 0 ? stageFit(shownBest.frame, stageSize) : null
    );

    $effect(() => {
        if (!fitted) return;
        const current = untrack(() => view);
        view = clampView(current, fitted, stageSize);
    });

    let loading = $derived(!!image && shown?.path !== image.path && failedPath !== image.path);
    let failed = $derived(!!image && failedPath === image.path);
    let comparingWithItself = $derived(differenceMode && image?.path === best?.path);
    let showDifference = $derived(
        differenceMode && !comparingWithItself && shownBest?.path === best?.path && !!bestFitted
    );

    let zoomPercent = $derived(
        shown && fitted ? actualPercent((view.zoom * fitted.width) / shown.frame.width) : 100
    );

    /** Smoothing at high zoom hides pixel edges, which are what is being compared. */
    let pixelated = $derived(
        shown && fitted
            ? (view.zoom * fitted.width * devicePixelRatio) / shown.frame.width >= 2
            : false
    );

    function frameTransform(size: Size): string {
        return `translate(-50%, -50%) translate(${view.panX * size.width}px, ${view.panY * size.height}px) scale(${view.zoom})`;
    }

    function factsOf(img: DuplicateImage) {
        if (shown?.path === img.path) {
            return { width: shown.frame.width, height: shown.frame.height, size: img.size };
        }
        if (shownBest?.path === img.path) {
            return { width: shownBest.frame.width, height: shownBest.frame.height, size: img.size };
        }
        return { width: img.width, height: img.height, size: img.size };
    }

    let facts = $derived(image ? factsOf(image) : null);
    let comparison = $derived(
        image && best && image.path !== best.path
            ? compareWithBest(factsOf(image), factsOf(best))
            : null
    );

    let formatMegapixels = $derived(
        decimalPointFormat($locale ?? undefined, { maximumFractionDigits: 1 })
    );
    let formatPercent = $derived(
        decimalPointFormat($locale ?? undefined, {
            style: 'percent',
            maximumFractionDigits: 0,
            signDisplay: 'exceptZero'
        })
    );

    function signedSize(bytes: number): string {
        const text = formatFileSize(Math.abs(bytes), $locale ?? undefined);
        if (bytes > 0) return `+${text}`;
        if (bytes < 0) return `−${text}`;
        return text;
    }

    function selectImage(index: number) {
        const next = group?.images[index];
        if (next) currentPath = next.path;
    }

    function selectGroup(index: number) {
        const next = groups[index];
        if (!next || next.id === currentGroupId) return;
        currentGroupId = next.id;
        currentPath = next.images[0].path;
    }

    function toggleMark() {
        if (image) duplicatesStore.toggleSelection(image.path);
    }

    function zoomBy(factor: number) {
        if (!fitted) return;
        view = zoomAt(view, view.zoom * factor, { x: 0, y: 0 }, fitted, stageSize);
    }

    function stagePoint(e: MouseEvent) {
        const rect = stageRef?.getBoundingClientRect();
        if (!rect) return { x: 0, y: 0 };
        return {
            x: e.clientX - rect.left - rect.width / 2,
            y: e.clientY - rect.top - rect.height / 2
        };
    }

    function handleWheel(e: WheelEvent) {
        e.preventDefault();
        if (!fitted) return;
        const factor = Math.exp(-e.deltaY * 0.0015);
        view = zoomAt(view, view.zoom * factor, stagePoint(e), fitted, stageSize);
    }

    let drag: { pointerId: number; x: number; y: number } | null = null;
    let dragging = $state(false);

    function handlePointerDown(e: PointerEvent) {
        if (e.button !== 0 || view.zoom <= 1) return;
        stageRef?.setPointerCapture(e.pointerId);
        drag = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
        dragging = true;
    }

    function handlePointerMove(e: PointerEvent) {
        if (!drag || e.pointerId !== drag.pointerId || !fitted) return;
        view = panBy(view, e.clientX - drag.x, e.clientY - drag.y, fitted, stageSize);
        drag = { ...drag, x: e.clientX, y: e.clientY };
    }

    function handlePointerUp(e: PointerEvent) {
        if (!drag || e.pointerId !== drag.pointerId) return;
        drag = null;
        dragging = false;
    }

    /** Double click toggles fit and 1:1 around the clicked point. */
    function handleDoubleClick(e: MouseEvent) {
        if (!fitted || !shown) return;
        if (view.zoom > 1) {
            view = FIT_VIEW;
            return;
        }
        const target = Math.max(2, actualZoom(shown.frame, fitted));
        view = zoomAt(view, target, stagePoint(e), fitted, stageSize);
    }

    const FOCUSABLE =
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

    function trapFocus(e: KeyboardEvent) {
        if (!rootRef) return;
        const focusable = Array.from(rootRef.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const inside = rootRef.contains(document.activeElement);
        if (e.shiftKey && (!inside || document.activeElement === first)) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
            e.preventDefault();
            first.focus();
        }
    }

    function digitOf(code: string): number | null {
        const match = /^(?:Digit|Numpad)(\d)$/.exec(code);
        return match ? Number(match[1]) : null;
    }

    function handleKeydown(e: KeyboardEvent) {
        if (e.key === 'Tab') {
            trapFocus(e);
            return;
        }
        if (e.ctrlKey || e.altKey || e.metaKey || !group) return;

        const digit = digitOf(e.code);
        if (digit !== null) {
            e.preventDefault();
            if (digit === 0) view = FIT_VIEW;
            else selectImage(digit - 1);
            return;
        }

        const count = group.images.length;
        let handled = true;
        switch (e.key) {
            case 'Escape':
                onClose();
                break;
            case 'ArrowRight':
                selectImage(cycleIndex(imageIndex, 1, count));
                break;
            case 'ArrowLeft':
                selectImage(cycleIndex(imageIndex, -1, count));
                break;
            case 'ArrowDown':
            case 'PageDown':
                selectGroup(stepIndex(groupIndex, 1, groups.length));
                break;
            case 'ArrowUp':
            case 'PageUp':
                selectGroup(stepIndex(groupIndex, -1, groups.length));
                break;
            case 'Home':
                selectImage(0);
                break;
            case 'End':
                selectImage(count - 1);
                break;
            case ' ':
                if (!e.repeat) toggleMark();
                break;
            case 'Delete':
                if (!e.repeat && !marked) toggleMark();
                break;
            case '+':
            case '=':
                zoomBy(KEYBOARD_ZOOM_STEP);
                break;
            case '-':
                zoomBy(1 / KEYBOARD_ZOOM_STEP);
                break;
            default:
                if (e.code === 'KeyD' && !e.repeat) differenceMode = !differenceMode;
                else handled = false;
        }
        if (handled) e.preventDefault();
    }

    $effect(() => {
        void currentPath;
        stripRef
            ?.querySelector<HTMLElement>('[aria-current="true"]')
            ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });

    $effect(() => {
        if (!stageRef) return;
        return observeSize(stageRef, (size) => (stageSize = size), 50);
    });

    onMount(() => {
        const previouslyFocused = document.activeElement as HTMLElement | null;
        overlayStore.set('duplicatesViewer', true);
        document.documentElement.dataset.chromeSurface = 'dark';
        rootRef?.focus();
        return () => {
            overlayStore.set('duplicatesViewer', false);
            delete document.documentElement.dataset.chromeSurface;
            previouslyFocused?.focus();
        };
    });
</script>

<svelte:window onkeydown={handleKeydown} />

{#if group && image}
    <div
        bind:this={rootRef}
        class="viewer"
        role="dialog"
        aria-modal="true"
        aria-label={$t('duplicates.viewer.title')}
        tabindex="-1"
    >
        <div
            bind:this={stageRef}
            class="stage"
            class:zoomed={view.zoom > 1}
            class:dragging
            role="img"
            aria-label={image.name}
            onwheel={handleWheel}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
            ondblclick={handleDoubleClick}
        >
            {#if failed}
                <div class="stage-message">
                    <Icon name="image" size={48} strokeWidth={1.5} />
                    <span>{$t('duplicates.viewer.loadFailed')}</span>
                </div>
            {:else if shown && fitted}
                <div class="frames" class:loading>
                    {#if showDifference && shownBest && bestFitted}
                        <img
                            class="frame"
                            class:pixelated
                            src={shownBest.frame.src}
                            alt=""
                            draggable="false"
                            style:width="{bestFitted.width}px"
                            style:height="{bestFitted.height}px"
                            style:transform={frameTransform(bestFitted)}
                        />
                    {/if}
                    <img
                        class="frame"
                        class:pixelated
                        class:difference={showDifference}
                        src={shown.frame.src}
                        alt={image.name}
                        draggable="false"
                        style:width="{fitted.width}px"
                        style:height="{fitted.height}px"
                        style:transform={frameTransform(fitted)}
                    />
                </div>
            {/if}
        </div>

        <div class="drag-strip"></div>

        {#if loading}
            <div class="stage-spinner" role="status" aria-label={$t('app.loading')}></div>
        {/if}
        {#if comparingWithItself}
            <p class="stage-note">{$t('duplicates.viewer.differenceOnBest')}</p>
        {/if}

        <div class="float-row float-row-left">
            <IconButton size="sm" title={$t('duplicates.viewer.back')} onclick={onClose}>
                <Icon name="prev" size={18} strokeWidth={2.5} />
            </IconButton>
            <div class="float">
                <IconButton
                    size="sm"
                    title={$t('duplicates.viewer.prevGroup')}
                    disabled={groupIndex <= 0}
                    onclick={() => selectGroup(groupIndex - 1)}
                >
                    <Icon name="arrowUp" size={16} />
                </IconButton>
                <span class="group-counter">
                    {$t('duplicates.viewer.group', {
                        values: { current: groupIndex + 1, total: groups.length }
                    })}
                </span>
                <IconButton
                    size="sm"
                    title={$t('duplicates.viewer.nextGroup')}
                    disabled={groupIndex >= groups.length - 1}
                    onclick={() => selectGroup(groupIndex + 1)}
                >
                    <Icon name="arrowUp" size={16} class="flip" />
                </IconButton>
            </div>
            {#if badge}
                <span class="float group-badge group-badge-{group.matchType}">
                    <Icon name={badge.icon} size={13} strokeWidth={2.5} />
                    <span>{badge.label}</span>
                </span>
            {/if}
        </div>

        <div class="float-view">
            <span class="zoom-value" aria-live="polite">{zoomPercent}%</span>
            <IconButton
                size="sm"
                class="chrome-btn"
                title={$t('duplicates.viewer.fit')}
                disabled={view.zoom <= 1}
                onclick={() => (view = FIT_VIEW)}
            >
                <Icon name="fitMode" size={16} />
            </IconButton>
            <IconButton
                size="sm"
                class="chrome-btn"
                active={differenceMode}
                title={$t('duplicates.viewer.difference')}
                onclick={() => (differenceMode = !differenceMode)}
            >
                <Icon name="compare" size={16} />
            </IconButton>
        </div>

        <div class="float float-info">
            <div class="info-title">
                <span class="info-name" title={image.path}>{image.name}</span>
                {#if image.isBest}
                    <span class="tag tag-best">
                        <Icon name="check" size={11} strokeWidth={3} />
                        {$t('duplicates.viewer.best')}
                    </span>
                {/if}
                {#if marked}
                    <span class="tag tag-delete">
                        <Icon name="delete" size={11} strokeWidth={2.5} />
                        {$t('duplicates.viewer.marked')}
                    </span>
                {/if}
            </div>
            <span class="info-folder" title={folderOf(image.path)}>{folderOf(image.path)}</span>
            {#if facts}
                <span class="info-facts">
                    {#if facts.width > 0 && facts.height > 0}
                        {facts.width} × {facts.height} ·
                        {$t('duplicates.viewer.megapixels', {
                            values: {
                                value: formatMegapixels((facts.width * facts.height) / 1e6)
                            }
                        })} ·
                    {/if}
                    {formatFileSize(facts.size, $locale ?? undefined)}
                </span>
            {/if}
            {#if comparison}
                <span class="info-compare">
                    {#if comparison.pixelRatio === 1 && comparison.sizeDelta === 0}
                        {$t('duplicates.viewer.sameAsBest')}
                    {:else}
                        {$t('duplicates.viewer.versusBest')}
                        {#if comparison.pixelRatio !== null}
                            <span
                                class="delta"
                                class:worse={comparison.pixelRatio < 1}
                                class:better={comparison.pixelRatio > 1}
                            >
                                {$t('duplicates.viewer.pixelsDelta', {
                                    values: {
                                        value: formatPercent(comparison.pixelRatio - 1)
                                    }
                                })}
                            </span>
                        {/if}
                        <span class="delta">
                            {$t('duplicates.viewer.sizeDelta', {
                                values: { value: signedSize(comparison.sizeDelta) }
                            })}
                        </span>
                    {/if}
                </span>
            {/if}
        </div>

        <div class="float float-strip">
            <div
                bind:this={stripRef}
                class="strip"
                role="group"
                aria-label={$t('duplicates.viewer.copies')}
            >
                {#each group.images as img, index (img.path)}
                    {@const preview = duplicatesStore.previewOf(img.path)}
                    <button
                        class="strip-item"
                        class:current={img.path === image.path}
                        class:marked={duplicatesStore.isSelected(img.path)}
                        aria-current={img.path === image.path}
                        aria-label={img.name}
                        title={img.name}
                        onclick={() => selectImage(index)}
                    >
                        {#if preview}
                            <img src={preview} alt="" draggable="false" />
                        {:else}
                            <Icon name="image" size={20} strokeWidth={1.5} />
                        {/if}
                        <span class="strip-number">{index + 1}</span>
                        {#if img.isBest}
                            <span class="strip-tag strip-tag-best">
                                <Icon name="check" size={10} strokeWidth={3} />
                            </span>
                        {/if}
                        {#if duplicatesStore.isSelected(img.path)}
                            <span class="strip-tag strip-tag-delete">
                                <Icon name="delete" size={10} strokeWidth={2.5} />
                            </span>
                        {/if}
                    </button>
                {/each}
            </div>
            <span class="copy-counter">
                {$t('duplicates.viewer.copy', {
                    values: { current: imageIndex + 1, total: group.images.length }
                })}
            </span>
        </div>

        <div class="float-mark">
            {#if wiped}
                <span class="float wiped" role="alert">
                    <Icon name="alert" size={14} />
                    {$t('duplicates.viewer.allMarked')}
                </span>
            {/if}
            <Button
                variant={marked ? 'secondary' : 'danger'}
                class="mark-button"
                onclick={toggleMark}
            >
                <Icon name={marked ? 'undo' : 'delete'} size={16} />
                <span>
                    {marked ? $t('duplicates.viewer.unmark') : $t('duplicates.viewer.mark')}
                </span>
                <kbd>{$t('duplicates.viewer.spaceKey')}</kbd>
            </Button>
        </div>
    </div>
{/if}

<style>
    /*
     * Dark in both themes. A modal layer rather than fullscreen, so window buttons and toasts stay
     * above it. It stacks over the duplicates window by markup order.
     */
    .viewer {
        --icon-btn-fg: var(--on-dark);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg-hover: var(--on-dark-fill-hover);
        --icon-btn-bg-active: var(--on-dark-fill-active);
        --icon-btn-fg-active: var(--on-dark-strong);
        --btn-secondary-bg: var(--on-dark-fill);
        --btn-secondary-fg: var(--on-dark);
        --btn-secondary-bg-hover: var(--on-dark-fill-hover);
        --btn-danger-bg: var(--on-dark-danger-fill);
        --btn-danger-bg-hover: var(--on-dark-danger-fill-hover);
        --btn-danger-fg: var(--on-dark-danger);
        --float-gap: var(--space-md);

        position: fixed;
        inset: 0;
        z-index: var(--z-modal);
        background: var(--on-dark-scrim-strong);
        backdrop-filter: blur(12px);
        color: var(--on-dark-body);
        outline: none;
        animation: viewerFadeIn var(--duration-slow) ease;
        -webkit-app-region: no-drag;
    }

    @keyframes viewerFadeIn {
        from {
            opacity: 0;
        }
        to {
            opacity: 1;
        }
    }

    .stage {
        position: absolute;
        inset: 0;
        overflow: hidden;
        isolation: isolate;
        touch-action: none;
    }

    .stage.zoomed {
        cursor: grab;
    }

    .stage.dragging {
        cursor: grabbing;
    }

    /* The viewer covers the app title bar, so a drag strip of the same height moves the window. */
    .drag-strip {
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        height: 40px;
        -webkit-app-region: drag;
    }

    .frames {
        position: absolute;
        inset: 0;
        transition: opacity var(--duration-base);
    }

    /* The old frame is dimmed while the next loads, so it is not mistaken for the open copy. */
    .frames.loading {
        opacity: 0.45;
    }

    .frame {
        position: absolute;
        left: 50%;
        top: 50%;
        max-width: none;
        user-select: none;
        pointer-events: none;
    }

    .frame.pixelated {
        image-rendering: pixelated;
    }

    .frame.difference {
        mix-blend-mode: difference;
    }

    .stage-message {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-md);
        color: var(--on-dark-muted);
        font-size: var(--font-lg);
    }

    .float {
        position: absolute;
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        margin: 0;
        padding: var(--space-xs);
        border: 1px solid var(--on-dark-border-soft);
        border-radius: var(--radius-xl);
        background: var(--on-dark-panel);
        backdrop-filter: blur(16px);
        box-shadow: var(--shadow-lg);
        -webkit-app-region: no-drag;
    }

    .float-row {
        position: absolute;
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        -webkit-app-region: no-drag;
    }

    .float-row > .float {
        position: static;
    }

    .float-row-left {
        top: var(--space-sm);
        left: var(--space-sm);
    }

    /* Extends the window buttons to their left with the same size, pitch and inset. */
    .float-view {
        position: absolute;
        top: var(--space-sm);
        right: var(--window-controls-reserve);
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        transition: right var(--duration-slower);
        -webkit-app-region: no-drag;
    }

    :global(:root[data-window-controls='large']) .float-view {
        top: var(--space-md);
        gap: var(--space-xs);
    }

    :global(:root[data-window-controls='large']) .float-view :global(.chrome-btn) {
        width: 36px;
        height: 36px;
    }

    .float-view :global(.chrome-btn) {
        --icon-btn-radius: 0;
        --icon-btn-fg: var(--fullscreen-text-muted);
        --icon-btn-fg-hover: var(--fullscreen-text);
        --icon-btn-fg-active: var(--fullscreen-text);
        --icon-btn-bg-hover: transparent;
        --icon-btn-bg-active: transparent;

        transition:
            color var(--duration-base),
            filter var(--duration-base);
    }

    .float-view :global(.chrome-btn:hover:not(:disabled)),
    .float-view :global(.chrome-btn[aria-pressed='true']) {
        filter: drop-shadow(0 0 4px var(--glow)) drop-shadow(0 0 9px var(--glow));
    }

    .float-info {
        left: var(--float-gap);
        bottom: var(--float-gap);
        flex-direction: column;
        align-items: stretch;
        gap: var(--space-3xs);
        width: min(380px, calc(50vw - 260px));
        min-width: 220px;
        padding: var(--space-sm) var(--space-md);
    }

    .float-strip {
        left: 50%;
        bottom: var(--float-gap);
        transform: translateX(-50%);
        flex-direction: column;
        gap: var(--space-2xs);
        max-width: min(46vw, 720px);
        padding: var(--space-xs) var(--space-sm);
    }

    .float-mark {
        position: absolute;
        right: var(--float-gap);
        bottom: var(--float-gap);
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: var(--space-sm);
        -webkit-app-region: no-drag;
    }

    .float-mark > .float {
        position: static;
    }

    /* The button sits on the frame; a translucent red fill is unreadable on a white image. */
    .float-mark :global(.mark-button) {
        --btn-danger-bg: var(--on-dark-panel);
        --btn-danger-bg-hover: var(--on-dark-danger-fill);
        --btn-secondary-bg: var(--on-dark-panel);
        --btn-secondary-bg-hover: var(--on-dark-fill-hover);
        --btn-border: 1px solid var(--on-dark-border-soft);

        border-radius: var(--radius-xl);
        backdrop-filter: blur(16px);
        box-shadow: var(--shadow-lg);
    }

    .group-counter {
        font-size: var(--font-md);
        font-variant-numeric: tabular-nums;
        color: var(--on-dark-body);
        padding: 0 var(--space-xs);
    }

    .float-row-left :global(.flip) {
        transform: rotate(180deg);
    }

    .group-badge {
        gap: var(--space-2xs);
        padding: var(--space-3xs) var(--space-sm);
        border-color: currentColor;
        border-radius: var(--radius-pill);
        font-size: var(--font-sm);
        font-weight: var(--weight-medium);
    }

    .group-badge-exact {
        color: var(--on-dark-danger);
    }

    .group-badge-pixels {
        color: var(--on-dark-accent);
    }

    .group-badge-similar {
        color: var(--on-dark-secondary);
    }

    .zoom-value {
        min-width: 4ch;
        padding: 0 var(--space-xs);
        text-align: right;
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        color: var(--fullscreen-text-muted);
    }

    .stage-spinner {
        position: absolute;
        top: calc(40px + var(--space-lg));
        right: var(--window-controls-reserve);
        width: 24px;
        height: 24px;
        border: 2px solid var(--on-dark-dim);
        border-top-color: var(--on-dark);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .stage-note {
        position: absolute;
        left: 50%;
        bottom: 128px;
        transform: translateX(-50%);
        margin: 0;
        padding: var(--space-xs) var(--space-md);
        border-radius: var(--radius-pill);
        background: var(--on-dark-surface);
        color: var(--on-dark-secondary);
        font-size: var(--font-sm);
        pointer-events: none;
    }

    .info-title {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        min-width: 0;
    }

    .info-name {
        font-size: var(--font-lg);
        font-weight: var(--weight-medium);
        color: var(--on-dark-strong);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .info-folder,
    .info-facts,
    .info-compare {
        font-size: var(--font-sm);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .info-folder {
        color: var(--on-dark-muted);
    }

    .info-facts {
        color: var(--on-dark-secondary);
        font-variant-numeric: tabular-nums;
    }

    .info-compare {
        color: var(--on-dark-muted);
    }

    .delta {
        color: var(--on-dark-body);
        font-variant-numeric: tabular-nums;
        margin-left: var(--space-xs);
    }

    .delta.worse {
        color: var(--on-dark-danger);
    }

    .delta.better {
        color: var(--on-dark-success);
    }

    .tag {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
        padding: var(--space-3xs) var(--space-xs);
        border-radius: var(--radius-pill);
        font-size: var(--font-2xs);
        font-weight: var(--weight-semibold);
    }

    .tag-best {
        background: var(--on-dark-success-fill);
        color: var(--on-dark-success);
    }

    .tag-delete {
        background: var(--on-dark-danger-fill);
        color: var(--on-dark-danger);
    }

    .strip {
        display: flex;
        gap: var(--space-xs);
        max-width: 100%;
        overflow-x: auto;
        padding: var(--space-3xs);
    }

    .strip-item {
        position: relative;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 64px;
        height: 64px;
        padding: 0;
        border: 2px solid transparent;
        border-radius: var(--radius-md);
        background: var(--on-dark-fill);
        color: var(--on-dark-idle);
        cursor: pointer;
        overflow: hidden;
        transition: border-color var(--duration-base);
    }

    .strip-item:hover {
        border-color: var(--on-dark-border-strong);
    }

    .strip-item.current {
        border-color: var(--on-dark-strong);
    }

    .strip-item.marked img {
        opacity: 0.5;
    }

    .strip-item img {
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .strip-number {
        position: absolute;
        left: 2px;
        bottom: 2px;
        min-width: 16px;
        padding: 0 3px;
        border-radius: var(--radius-sm);
        background: var(--on-dark-scrim);
        color: var(--on-dark-strong);
        font-size: var(--font-2xs);
        font-variant-numeric: tabular-nums;
        line-height: 16px;
    }

    .strip-tag {
        position: absolute;
        top: 2px;
        display: inline-flex;
        padding: 2px;
        border-radius: var(--radius-round);
        color: var(--on-dark-strong);
    }

    .strip-tag-best {
        left: 2px;
        background: var(--success);
    }

    .strip-tag-delete {
        right: 2px;
        background: var(--danger-surface);
    }

    .copy-counter {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
        font-variant-numeric: tabular-nums;
    }

    .wiped {
        padding: var(--space-xs) var(--space-md);
        border-color: currentColor;
        border-radius: var(--radius-pill);
        font-size: var(--font-sm);
        color: var(--on-dark-danger);
    }

    kbd {
        padding: 0 var(--space-xs);
        border: 1px solid currentColor;
        border-radius: var(--radius-sm);
        font-family: inherit;
        font-size: var(--font-2xs);
        opacity: 0.7;
    }

    @media (max-width: 960px) {
        .float-strip {
            bottom: calc(var(--float-gap) + 112px);
            max-width: calc(100% - 2 * var(--float-gap));
        }

        .float-info {
            width: calc(100% - 2 * var(--float-gap) - 240px);
        }
    }
</style>
