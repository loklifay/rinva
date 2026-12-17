<script lang="ts">
    import { Icon } from '#lib/components/ui/index.js';
    import { onDestroy, untrack } from 'svelte';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { openImage } from '#lib/services/open-image.js';
    import { t } from '#lib/i18n/index.js';
    import { observeSize } from '#lib/services/observe-size.js';
    import { trailingThumbnailSize } from './trailingThumbnailSize.svelte';
    import ThumbnailItem from './ThumbnailItem.svelte';
    import type { ImageEntry } from '#lib/types/index.js';

    interface Props {
        onExpandToGallery?: () => void;
        images?: ImageEntry[];
    }

    let { onExpandToGallery, images }: Props = $props();

    let displayImages = $derived(images ?? galleryStore.state.images);

    /** `currentIndex` counts the whole folder but the strip is filtered; `-1` if filtered out. */
    let activeIndex = $derived(
        displayImages.findIndex((image) => image.path === galleryStore.currentImage?.path)
    );

    let containerRef: HTMLDivElement;
    let scrollLeft = $state(0);
    let containerWidth = $state(0);

    let isMouseDown = $state(false);
    let hasDragged = $state(false);
    let dragStartX = $state(0);
    let dragScrollLeft = $state(0);

    let isDraggingToExpand = $state(false);
    let dragStartY = $state(0);
    let expandThreshold = 80;

    const BUFFER_ITEMS = 5;
    const GAP = 8;

    let thumbnailSize = $derived(settingsStore.state.appearance.thumbnailSize);

    const effectiveSize = trailingThumbnailSize(() => thumbnailSize);
    let effectiveThumbnailSize = $derived(effectiveSize.value);
    let itemWidth = $derived(thumbnailSize + GAP);
    let totalCount = $derived(displayImages.length);
    let totalWidth = $derived(totalCount * itemWidth - GAP + 24);

    let visibleRange = $derived.by(() => {
        if (totalCount === 0 || containerWidth === 0) {
            return { start: 0, end: 0 };
        }

        const startIndex = Math.max(0, Math.floor((scrollLeft - 12) / itemWidth) - BUFFER_ITEMS);
        const visibleCount = Math.ceil(containerWidth / itemWidth) + BUFFER_ITEMS * 2;
        const endIndex = Math.min(totalCount, startIndex + visibleCount);

        return { start: startIndex, end: endIndex };
    });

    let visibleItems = $derived.by(() => {
        const { start, end } = visibleRange;
        return displayImages.slice(start, end).map((image, i) => ({
            image,
            index: start + i,
            offset: 12 + (start + i) * itemWidth
        }));
    });

    let scrollRafId: number | null = null;
    let pendingScrollLeft = 0;

    function handleScroll(e: Event) {
        pendingScrollLeft = (e.target as HTMLDivElement).scrollLeft;
        if (scrollRafId === null) {
            scrollRafId = requestAnimationFrame(() => {
                scrollRafId = null;
                scrollLeft = pendingScrollLeft;
            });
        }
    }

    function updateContainerWidth() {
        if (containerRef) {
            containerWidth = containerRef.clientWidth;
        }
    }

    $effect(() => {
        if (!containerRef) return;
        return observeSize(containerRef, updateContainerWidth);
    });

    let lastAutoScrollTime = 0;
    let shownPath: string | null = null;
    let shownIndex = -1;
    /** Off once the strip is scrolled by hand, until another file is opened. */
    let followsActive = true;

    /** `scrollLeft` is updated without waiting for the event, so the old range is never painted. */
    function jumpTo(left: number) {
        containerRef.scrollTo({ left, behavior: 'auto' });
        scrollLeft = containerRef.scrollLeft;
    }

    function isInView(index: number): boolean {
        const left = 12 + index * itemWidth - containerRef.scrollLeft;
        return left >= 0 && left + thumbnailSize <= containerWidth;
    }

    /** Runs on every layout change too: the listing streams in, then gets its final order. */
    function followActive(path: string | null, index: number, count: number, left: number) {
        const previousPath = shownPath;
        const diff = Math.abs(index - shownIndex);
        shownPath = path;
        shownIndex = index;
        if (path === null) return;

        if (path === previousPath) {
            if (followsActive) jumpTo(left);
            return;
        }

        followsActive = true;
        if (previousPath !== null && (diff <= 1 || diff === count - 1)) {
            // With a held arrow key, smooth scrolling cannot keep up with frame changes.
            const now = performance.now();
            const fast = now - lastAutoScrollTime < 200;
            lastAutoScrollTime = now;
            containerRef.scrollTo({ left, behavior: fast ? 'auto' : 'smooth' });
        } else if (previousPath === null || !isInView(index)) {
            jumpTo(left);
        } else {
            followsActive = false;
        }
    }

    $effect(() => {
        const index = activeIndex;
        const count = totalCount;
        const path = displayImages[index]?.path ?? null;
        const left = Math.max(0, index * itemWidth - containerWidth / 2 + itemWidth / 2);
        if (containerWidth === 0) return;
        untrack(() => followActive(path, index, count, left));
    });

    function handleImageClick(path: string) {
        if (!hasDragged) openImage(path);
    }

    let sizeRafId: number | null = null;
    let pendingSize = 0;

    function handleWheel(e: WheelEvent) {
        e.preventDefault();
        const mode = settingsStore.state.behavior.thumbnailInteraction;

        if (mode === 'resize') {
            const base = sizeRafId === null ? thumbnailSize : pendingSize;
            pendingSize = Math.max(30, Math.min(200, base + (e.deltaY > 0 ? -10 : 10)));
            if (sizeRafId === null) {
                sizeRafId = requestAnimationFrame(() => {
                    sizeRafId = null;
                    settingsStore.setThumbnailSize(pendingSize);
                });
            }
        } else if (mode === 'scroll') {
            if (containerRef) {
                followsActive = false;
                containerRef.scrollLeft += e.deltaY;
            }
        } else if (mode === 'navigate') {
            if (e.deltaY > 0) {
                galleryStore.next(settingsStore.state.behavior.loopGallery);
            } else {
                galleryStore.prev(settingsStore.state.behavior.loopGallery);
            }
            const currentImage = galleryStore.currentImage;
            if (currentImage) {
                imageStore.load(currentImage.path);
            }
        }
    }

    /** Measured once per drag: reading `offsetLeft` after writing `scrollLeft` forces a reflow. */
    let dragOffsetLeft = 0;
    let dragCursor = 'grab';

    function setCursor(cursor: string) {
        if (dragCursor === cursor) return;
        dragCursor = cursor;
        containerRef.style.cursor = cursor;
    }

    function handleMouseDown(e: MouseEvent) {
        if (e.button !== 0) return;

        isMouseDown = true;
        hasDragged = false;
        isDraggingToExpand = false;
        dragOffsetLeft = containerRef.offsetLeft;
        dragStartX = e.pageX - dragOffsetLeft;
        dragStartY = e.clientY;
        dragScrollLeft = containerRef.scrollLeft;
    }

    function handleMouseMove(e: MouseEvent) {
        if (!isMouseDown) return;

        const x = e.pageX - dragOffsetLeft;
        const y = e.clientY;
        const distanceX = Math.abs(x - dragStartX);
        const distanceY = dragStartY - y;

        if (distanceY > 20 && distanceY > distanceX) {
            isDraggingToExpand = true;
            setCursor('n-resize');

            if (distanceY >= expandThreshold) {
                onExpandToGallery?.();
                isMouseDown = false;
                isDraggingToExpand = false;
                setCursor('grab');
                return;
            }
        } else if (!isDraggingToExpand) {
            if (distanceX > 5) {
                hasDragged = true;
                setCursor('grabbing');
            }

            if (hasDragged) {
                e.preventDefault();
                followsActive = false;
                const walk = (x - dragStartX) * 1.5;
                containerRef.scrollLeft = dragScrollLeft - walk;
            }
        }
    }

    function handleMouseUp() {
        isMouseDown = false;
        isDraggingToExpand = false;
        setCursor('grab');
        setTimeout(() => {
            hasDragged = false;
        }, 0);
    }

    function handleMouseLeave() {
        if (isMouseDown) {
            isMouseDown = false;
            hasDragged = false;
            isDraggingToExpand = false;
            setCursor('grab');
        }
    }

    onDestroy(() => {
        effectiveSize.cancel();
        if (sizeRafId !== null) cancelAnimationFrame(sizeRafId);
        if (scrollRafId !== null) cancelAnimationFrame(scrollRafId);
    });
</script>

<!-- Mouse handlers only scroll and expand the gallery; the inner buttons select frames. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
    class="thumbnail-strip"
    class:dragging-to-expand={isDraggingToExpand}
    bind:this={containerRef}
    style:--thumbnail-size="{thumbnailSize}px"
    role="group"
    aria-label={$t('aria.thumbnailStrip')}
    tabindex="-1"
    onwheel={handleWheel}
    onscroll={handleScroll}
    ontouchmove={() => (followsActive = false)}
    onmousedown={handleMouseDown}
    onmousemove={handleMouseMove}
    onmouseup={handleMouseUp}
    onmouseleave={handleMouseLeave}
>
    {#if isDraggingToExpand}
        <div class="expand-indicator">
            <Icon name="arrowUp" size={16} />
            <span>{$t('gallery.dragToExpand')}</span>
        </div>
    {/if}
    {#if totalCount > 0 && galleryStore.state.pendingPath === null}
        <div class="thumbnail-container" style:width="{totalWidth}px">
            {#each visibleItems as { image, index, offset } (image.path)}
                <div class="thumbnail-wrapper" style:left="{offset}px">
                    <ThumbnailItem
                        {image}
                        size={effectiveThumbnailSize}
                        active={index === activeIndex}
                        onclick={() => handleImageClick(image.path)}
                    />
                </div>
            {/each}
        </div>
    {:else if galleryStore.state.loading || galleryStore.state.pendingPath !== null}
        <div class="loading-message">{$t('app.loading')}</div>
    {:else}
        <div class="empty-message">{$t('app.noImagesInFolder')}</div>
    {/if}
</div>

<style>
    .thumbnail-strip {
        flex-shrink: 0;
        height: calc(var(--thumbnail-size, 80px) + 24px);
        background: var(--bg-secondary);
        border-top: 1px solid var(--border);
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
        -ms-overflow-style: none;
        user-select: none;
        -webkit-user-select: none;
        cursor: grab;
    }

    .thumbnail-strip::-webkit-scrollbar {
        display: none;
    }

    .thumbnail-container {
        position: relative;
        height: 100%;
        min-width: min-content;
    }

    .thumbnail-wrapper {
        position: absolute;
        top: 12px;
    }

    .loading-message,
    .empty-message {
        display: flex;
        align-items: center;
        justify-content: center;
        height: 100%;
        color: var(--text-secondary);
        font-size: var(--font-lg);
        padding-right: var(--space-xl);
        padding-bottom: var(--space-sm);
    }

    .thumbnail-strip.dragging-to-expand {
        border-top: 2px solid var(--accent);
    }

    .expand-indicator {
        position: absolute;
        top: -32px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        padding: var(--space-2xs) var(--space-md);
        background: var(--accent);
        color: var(--bg-primary);
        border-radius: var(--radius-pill);
        font-size: var(--font-sm);
        white-space: nowrap;
        z-index: 10;
        animation: pulse 0.5s ease-in-out infinite alternate;
    }

    @keyframes pulse {
        from {
            opacity: 0.8;
        }
        to {
            opacity: 1;
        }
    }
</style>
