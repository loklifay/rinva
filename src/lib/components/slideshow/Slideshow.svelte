<script lang="ts">
    import { CloseIcon, Icon, IconButton } from '#lib/components/ui/index.js';
    import { untrack, onDestroy } from 'svelte';
    import { prefersReducedMotion } from 'svelte/motion';
    import type { ImageEntry } from '#lib/types/index.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { generateThumbnail, setKeepAwake } from '#lib/services/tauri/index.js';
    import { discardThumbUrl } from '#lib/services/thumbnail-cache.js';
    import { t } from '#lib/i18n/index.js';
    import { createAutoHide } from '#lib/autoHideControls.js';
    import { motionDuration } from '#lib/motion.js';
    import { shuffledOrder, stepPosition } from './slideshowOrder';

    const TRANSITION_MS = 400;

    interface Props {
        onExit: () => void;
    }

    let { onExit }: Props = $props();

    /**
     * The listing replaces the entry when the file is rewritten, so comparing entries compares
     * contents. Each slide owns its Blob URL.
     */
    interface Slide {
        entry: ImageEntry;
        data: string;
    }

    let playing = $state(!prefersReducedMotion.current);
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** The slide on screen. It stays until another one has been decoded. */
    let shown = $state.raw<Slide | null>(null);
    /** The slide replacing it, set only during a transition. */
    let incoming = $state.raw<Slide | null>(null);
    let skippedName = $state<string | null>(null);
    let transitionDirection = $state<'next' | 'prev'>('next');
    let progress = $state(0);
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let controlsVisible = $state(true);
    let pageVisible = $state(!document.hidden);
    /** {@link present} is running and picks up any change of the current file by itself. */
    let presenting = false;
    /** Completes the running transition; set only while one is in progress. */
    let finishTransition: (() => void) | null = null;
    /**
     * Random order is kept as paths because the folder list can be re-sorted mid-show.
     */
    let order: string[] = [];
    let orderPosition = 0;
    /** The next slide, decoded ahead so the pause does not include decode time. */
    let prefetched: Slide | null = null;
    let prefetching: { entry: ImageEntry; done: Promise<void> } | null = null;
    /** Stops late promises from writing state and leaking a slide Blob URL after exit. */
    let destroyed = false;

    let interval = $derived(settingsStore.state.slideshow.interval);
    let transition = $derived(settingsStore.state.slideshow.transition);
    let loop = $derived(settingsStore.state.slideshow.loopSlideshow);
    let shuffleOn = $derived(settingsStore.state.slideshow.shuffle);

    let navigable = $derived(galleryStore.navigable);

    function rebuildOrder() {
        order = shuffleOn
            ? shuffledOrder(
                  galleryStore.navigableImages.map((image) => image.path),
                  galleryStore.currentImage?.path ?? null
              )
            : [];
        orderPosition = 0;
    }

    function stepOf(direction: 'next' | 'prev'): 1 | -1 {
        return direction === 'prev' ? -1 : 1;
    }

    /** The warm-up neighbour follows the direction of the last transition. */
    function upcomingEntry(): ImageEntry | null {
        const step = stepOf(transitionDirection);
        if (!shuffleOn) return galleryStore.peek(step, loop);
        const position = stepPosition(orderPosition, step, order.length, loop);
        if (position === null) return null;
        const path = order[position];
        return galleryStore.navigableImages.find((image) => image.path === path) ?? null;
    }

    /** `false` when there is no other slide. In random order, an image deleted mid-show is skipped. */
    function moveBy(step: 1 | -1): boolean {
        const current = galleryStore.currentImage;
        if (!shuffleOn) {
            const next = galleryStore.peek(step, loop);
            if (!next || next === current) return false;
            if (step === 1) galleryStore.next(loop);
            else galleryStore.prev(loop);
            return true;
        }
        let position = orderPosition;
        for (let attempt = 0; attempt < order.length; attempt += 1) {
            const next = stepPosition(position, step, order.length, loop);
            if (next === null) return false;
            position = next;
            if (order[position] === current?.path) continue;
            if (galleryStore.goToPath(order[position])) {
                orderPosition = position;
                return true;
            }
        }
        return false;
    }

    async function decodes(url: string): Promise<boolean> {
        const image = new Image();
        image.src = url;
        try {
            await image.decode();
            return true;
        } catch {
            return false;
        }
    }

    /** `null` when the file cannot be read or its picture does not decode. */
    async function loadSlide(entry: ImageEntry): Promise<Slide | null> {
        const w = Math.max(1, Math.round(window.innerWidth * devicePixelRatio));
        const h = Math.max(1, Math.round(window.innerHeight * devicePixelRatio));
        const data = await generateThumbnail(entry.path, w, h).then(
            (result) => result.data,
            () => ''
        );
        if (!data) return null;
        if (await decodes(data)) return { entry, data };
        discardThumbUrl(data);
        return null;
    }

    function discard(slide: Slide | null) {
        if (slide) discardThumbUrl(slide.data);
    }

    onDestroy(() => {
        destroyed = true;
        finishTransition?.();
        for (const slide of [shown, incoming, prefetched]) discard(slide);
    });

    function prefetchNext() {
        if (destroyed || prefetching) return;
        const entry = upcomingEntry();
        if (!entry || prefetched?.entry === entry) return;
        discard(prefetched);
        prefetched = null;

        const done = loadSlide(entry).then((slide) => {
            prefetching = null;
            // {@link present} waits for the current slide and warms up the next one itself.
            const awaited = entry === galleryStore.currentImage;
            const upcoming = entry === upcomingEntry();
            if (!destroyed && (upcoming || awaited)) {
                prefetched = slide;
            } else {
                discard(slide);
            }
            if (!upcoming && !awaited) prefetchNext();
        });
        prefetching = { entry, done };
    }

    async function readySlide(entry: ImageEntry): Promise<Slide | null> {
        if (prefetching?.entry === entry) await prefetching.done;
        if (prefetched?.entry === entry) {
            const warmed = prefetched;
            prefetched = null;
            // Decoded pixels may have been evicted since the warm-up.
            if (await decodes(warmed.data)) return warmed;
            discard(warmed);
        }
        return loadSlide(entry);
    }

    async function replaceShown(slide: Slide) {
        const replaced = shown;
        if (replaced && transition !== 'none' && replaced.entry.path !== slide.entry.path) {
            incoming = slide;
            await new Promise<void>((resolve) => {
                const timeout = setTimeout(resolve, motionDuration(TRANSITION_MS));
                finishTransition = () => {
                    clearTimeout(timeout);
                    resolve();
                };
            });
            finishTransition = null;
            if (destroyed) return;
        }
        shown = slide;
        incoming = null;
        discard(replaced);
    }

    /**
     * Brings the gallery's current file to the screen, whatever changed it. One slide loads at a
     * time, and a result overtaken by a later change is dropped. The timer starts only after the
     * transition, so a slow file keeps its full display time.
     */
    async function present() {
        if (presenting) return;
        presenting = true;
        let changed = false;
        let skipped = 0;
        while (!destroyed) {
            const entry = galleryStore.currentImage;
            if (!entry || entry === shown?.entry) break;
            changed = true;
            stopTimer();

            const slide = await readySlide(entry);
            if (destroyed || galleryStore.currentImage !== entry) {
                discard(slide);
                continue;
            }
            if (slide) {
                await replaceShown(slide);
                continue;
            }
            if (shown?.entry.path === entry.path) {
                // An unreadable rewrite of the slide on screen leaves the picture.
                shown = { ...shown, entry };
                break;
            }

            skippedName = entry.name;
            skipped += 1;
            showControls(true);
            if (skipped >= navigable.count || !moveBy(stepOf(transitionDirection))) {
                playing = false;
                break;
            }
        }
        presenting = false;
        if (destroyed) return;
        if (changed) scheduleNext();
        prefetchNext();
    }

    function startProgressTimer() {
        stopProgressTimer();
        progress = 0;
        const step = 50;
        progressTimer = setInterval(() => {
            progress += step / interval;
            if (progress >= 1) {
                progress = 1;
            }
        }, step);
    }

    function stopProgressTimer() {
        if (progressTimer) {
            clearInterval(progressTimer);
            progressTimer = null;
        }
    }

    /** False while minimized or after exit: a late decode or transition must not move the gallery. */
    function canAutoAdvance(): boolean {
        return playing && !destroyed && !document.hidden;
    }

    /** {@link present} schedules by itself once its slide is on screen. */
    function scheduleNext() {
        stopTimer();
        if (presenting || !canAutoAdvance()) return;
        startProgressTimer();
        timer = setTimeout(() => {
            timer = null;
            if (canAutoAdvance()) requestStep('next');
        }, interval);
    }

    function stopTimer() {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        stopProgressTimer();
        progress = 0;
    }

    /** The gallery moves at once. A running transition is finished, a load is overtaken. */
    function requestStep(direction: 'next' | 'prev') {
        stopTimer();
        skippedName = null;
        finishTransition?.();
        transitionDirection = direction;
        if (moveBy(stepOf(direction))) void present();
        else playing = false;
    }

    function toggleShuffle() {
        settingsStore.setSlideshowShuffle(!shuffleOn);
        rebuildOrder();
        prefetchNext();
    }

    function togglePlay() {
        finishTransition?.();
        playing = !playing;
        if (playing) {
            scheduleNext();
        } else {
            stopTimer();
        }
    }

    /** Controls stay visible while paused. */
    const autoHide = createAutoHide({
        hideDelayMs: 3000,
        show: () => (controlsVisible = true),
        hide: () => (controlsVisible = false),
        canHide: () => playing
    });

    function showControls(force = false) {
        autoHide.arm(force);
    }

    /** A minimized window does not advance slides; the timer restarts on return. */
    function handleVisibilityChange() {
        pageVisible = !document.hidden;
        if (document.hidden) {
            stopTimer();
        } else if (playing) {
            scheduleNext();
            showControls(true);
        }
    }

    function handleKeyDown(e: KeyboardEvent) {
        switch (e.key) {
            case 'Escape':
                e.preventDefault();
                onExit();
                break;
            case ' ':
                e.preventDefault();
                togglePlay();
                break;
            case 'ArrowRight':
                e.preventDefault();
                requestStep('next');
                break;
            case 'ArrowLeft':
                e.preventDefault();
                requestStep('prev');
                break;
        }
    }

    function handleMouseMove() {
        showControls();
    }

    /** The display stays awake while the show runs and is visible. */
    $effect(() => {
        if (!playing || !pageVisible) return;
        setKeepAwake(true).catch(() => {});
        return () => {
            setKeepAwake(false).catch(() => {});
        };
    });

    $effect(() => {
        untrack(() => {
            rebuildOrder();
            showControls(true);
        });

        return () => {
            stopTimer();
            autoHide.cancel();
        };
    });

    $effect(() => {
        void galleryStore.currentImage;
        void galleryStore.navigableImages;
        untrack(() => void present());
    });
</script>

<svelte:document onvisibilitychange={handleVisibilityChange} />
<svelte:window onkeydown={handleKeyDown} onmousemove={handleMouseMove} />

<div class="slideshow">
    <div class="slideshow-canvas">
        {#if shown}
            <img
                src={shown.data}
                alt=""
                class="slide current"
                class:fade-out={incoming && transition === 'fade'}
                class:slide-out-left={incoming &&
                    transition === 'slide' &&
                    transitionDirection === 'next'}
                class:slide-out-right={incoming &&
                    transition === 'slide' &&
                    transitionDirection === 'prev'}
            />
        {/if}
        {#if incoming}
            <img
                src={incoming.data}
                alt=""
                class="slide incoming"
                class:fade-in={transition === 'fade'}
                class:slide-in-right={transition === 'slide' && transitionDirection === 'next'}
                class:slide-in-left={transition === 'slide' && transitionDirection === 'prev'}
            />
        {/if}
    </div>

    <div class="controls" class:visible={controlsVisible}>
        <div class="progress-bar" aria-hidden="true">
            <div class="progress-fill" style:width="{progress * 100}%"></div>
        </div>

        <div class="controls-row">
            <div class="controls-left">
                <span class="counter">{navigable.position || '–'} / {navigable.count}</span>
                <span class="skipped" role="status">
                    {#if skippedName}
                        {$t('slideshow.skipped', { values: { name: skippedName } })}
                    {/if}
                </span>
            </div>

            <div class="controls-center">
                <IconButton
                    onclick={toggleShuffle}
                    active={shuffleOn}
                    title={$t('slideshow.shuffle')}
                >
                    <Icon name="shuffle" size={18} />
                </IconButton>

                <IconButton onclick={() => requestStep('prev')} title={$t('slideshow.prev')}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                        <path d="M6 6h2v12H6zm3.5 6l8.5 6V6z" />
                    </svg>
                </IconButton>

                <IconButton
                    size="lg"
                    class="play-btn"
                    onclick={togglePlay}
                    title={playing ? $t('slideshow.pause') : $t('slideshow.resume')}
                >
                    {#if playing}
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M6 4h4v16H6zm8 0h4v16h-4z" />
                        </svg>
                    {:else}
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M8 5v14l11-7z" />
                        </svg>
                    {/if}
                </IconButton>

                <IconButton onclick={() => requestStep('next')} title={$t('slideshow.next')}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                        <path d="M16 6h2v12h-2zm-10 0l8.5 6L6 18z" />
                    </svg>
                </IconButton>
            </div>

            <div class="controls-right">
                <IconButton onclick={onExit} title={$t('slideshow.stop')}>
                    <CloseIcon size={18} />
                </IconButton>
            </div>
        </div>
    </div>
</div>

<style>
    /* Literal opaque black in both themes; any other background bleeds into the frame edges. */
    .slideshow {
        position: fixed;
        inset: 0;
        z-index: var(--z-fullscreen-surface);
        background: #000;
        cursor: none;
    }

    .slideshow:hover {
        cursor: default;
    }

    .slideshow-canvas {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .slide {
        position: absolute;
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }

    .slide.current {
        z-index: 1;
    }

    .slide.incoming {
        z-index: 2;
    }

    .fade-out {
        animation: fadeOut 0.4s ease forwards;
    }

    .fade-in {
        animation: fadeIn 0.4s ease forwards;
    }

    .slide-out-left {
        animation: slideOutLeft 0.4s ease forwards;
    }

    .slide-in-right {
        animation: slideInRight 0.4s ease forwards;
    }

    .slide-out-right {
        animation: slideOutRight 0.4s ease forwards;
    }

    .slide-in-left {
        animation: slideInLeft 0.4s ease forwards;
    }

    @keyframes fadeOut {
        to {
            opacity: 0;
        }
    }

    @keyframes fadeIn {
        from {
            opacity: 0;
        }
        to {
            opacity: 1;
        }
    }

    @keyframes slideOutLeft {
        to {
            transform: translateX(-100%);
            opacity: 0;
        }
    }

    @keyframes slideInRight {
        from {
            transform: translateX(100%);
            opacity: 0;
        }
        to {
            transform: translateX(0);
            opacity: 1;
        }
    }

    @keyframes slideOutRight {
        to {
            transform: translateX(100%);
            opacity: 0;
        }
    }

    @keyframes slideInLeft {
        from {
            transform: translateX(-100%);
            opacity: 0;
        }
        to {
            transform: translateX(0);
            opacity: 1;
        }
    }

    .controls {
        /* The panel sits on black in both themes; theme tokens would give a near-black glyph. */
        --icon-btn-fg: var(--on-dark);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg-hover: var(--on-dark-fill-hover);
        --icon-btn-radius: var(--radius-round);

        position: absolute;
        bottom: 0;
        left: 0;
        right: 0;
        z-index: 10;
        opacity: 0;
        transition: opacity var(--duration-slower);
        background: linear-gradient(transparent, var(--on-dark-scrim));
        padding-top: var(--space-2xl);
    }

    .controls.visible {
        opacity: 1;
    }

    .progress-bar {
        height: 3px;
        background: var(--on-dark-track);
        margin: 0 var(--space-lg);
    }

    .progress-fill {
        height: 100%;
        background: var(--on-dark-progress);
        transition: width var(--duration-instant) linear;
    }

    .controls-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: var(--space-md) var(--space-lg);
    }

    .controls-left,
    .controls-right {
        flex: 1;
    }

    .controls-right {
        display: flex;
        justify-content: flex-end;
    }

    .controls-center {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .counter {
        color: var(--on-dark-secondary);
        font-size: var(--font-md);
        font-variant-numeric: tabular-nums;
    }

    .skipped {
        margin-left: var(--space-md);
        color: var(--on-dark-secondary);
        font-size: var(--font-md);
        overflow-wrap: anywhere;
    }

    .controls-center :global(.play-btn) {
        --icon-btn-bg: var(--on-dark-fill-hover);
        --icon-btn-bg-hover: var(--on-dark-fill-active);
    }
</style>
