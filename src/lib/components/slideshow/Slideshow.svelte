<script lang="ts">
    import { CloseIcon, Icon, IconButton } from '#lib/components/ui/index.js';
    import { untrack, onDestroy } from 'svelte';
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

    let playing = $state(true);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let currentPath = $state<string | null>(null);
    let currentData = $state<string | null>(null);
    let nextData = $state<string | null>(null);
    let transitioning = $state(false);
    let transitionDirection = $state<'next' | 'prev'>('next');
    let progress = $state(0);
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let controlsVisible = $state(true);
    let pageVisible = $state(!document.hidden);
    let advancing = false;
    /** A step requested during another step; runs right after it. */
    let pendingStep: 'next' | 'prev' | null = null;
    /** Completes the running transition; set only while one is in progress. */
    let finishTransition: (() => void) | null = null;
    /**
     * Random order is kept as paths because the folder list can be re-sorted mid-show.
     */
    let order: string[] = [];
    let orderPosition = 0;
    /** The next slide, decoded ahead so the pause does not include decode time. */
    let prefetched = $state<{ path: string; data: string } | null>(null);
    let prefetching: string | null = null;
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

    function peekPath(step: 1 | -1): string | null {
        if (!shuffleOn) return galleryStore.peek(step, loop)?.path ?? null;
        const position = stepPosition(orderPosition, step, order.length, loop);
        return position === null ? null : order[position];
    }

    /** In random order, an image deleted mid-show is skipped. */
    function moveBy(step: 1 | -1): boolean {
        if (!shuffleOn) {
            if (!galleryStore.peek(step, loop)) return false;
            if (step === 1) galleryStore.next(loop);
            else galleryStore.prev(loop);
            return true;
        }
        let position = orderPosition;
        for (let attempt = 0; attempt < order.length; attempt += 1) {
            const next = stepPosition(position, step, order.length, loop);
            if (next === null) return false;
            position = next;
            if (galleryStore.goToPath(order[position])) {
                orderPosition = position;
                return true;
            }
        }
        return false;
    }

    /** Keeps the timer and transition from starting while the screen is still empty. */
    async function decodeSlide(url: string | null) {
        if (!url) return;
        const image = new Image();
        image.src = url;
        try {
            await image.decode();
        } catch {}
    }

    async function loadImageData(path: string): Promise<string | null> {
        try {
            const w = Math.max(1, Math.round(window.innerWidth * devicePixelRatio));
            const h = Math.max(1, Math.round(window.innerHeight * devicePixelRatio));
            const result = await generateThumbnail(path, w, h);
            return result.data || null;
        } catch {
            return null;
        }
    }

    let liveUrls = new Set<string>();
    $effect(() => {
        // The effect writes to liveUrls itself, so a SvelteSet would loop.
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const next = new Set<string>();
        if (currentData) next.add(currentData);
        if (nextData) next.add(nextData);
        if (prefetched) next.add(prefetched.data);
        for (const url of liveUrls) {
            if (!next.has(url)) discardThumbUrl(url);
        }
        liveUrls = next;
    });

    onDestroy(() => {
        destroyed = true;
        // A warmed slide is usually in liveUrls already; releasing twice revokes a live URL.
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const owned = new Set(liveUrls);
        if (prefetched) owned.add(prefetched.data);
        for (const url of owned) discardThumbUrl(url);
    });

    /** The warm-up neighbour follows the direction of the last transition. */
    async function prefetchNext() {
        const step: 1 | -1 = transitionDirection === 'prev' ? -1 : 1;
        const upcoming = peekPath(step);
        if (!upcoming) return;
        if (prefetched?.path === upcoming || prefetching === upcoming) return;

        prefetching = upcoming;
        const data = await loadImageData(upcoming);
        prefetching = null;

        if (destroyed || !data || peekPath(step) !== upcoming) {
            discardThumbUrl(data);
            return;
        }
        if (prefetched) discardThumbUrl(prefetched.data);
        prefetched = { path: upcoming, data };
    }

    /**
     * Hands the warmed slide to the caller and removes it from `liveUrls`, so the effect does not
     * revoke a URL about to be displayed.
     */
    function takePrefetched(path: string): string | null {
        if (prefetched?.path !== path) return null;
        const data = prefetched.data;
        liveUrls = new Set([...liveUrls].filter((url) => url !== data));
        prefetched = null;
        return data;
    }

    async function loadCurrent() {
        const img = galleryStore.currentImage;
        if (!img) return;
        if (img.path === currentPath && currentData) return;
        currentPath = img.path;
        const data = takePrefetched(img.path) ?? (await loadImageData(img.path));
        await decodeSlide(data);
        if (destroyed) {
            discardThumbUrl(data);
            return;
        }
        currentData = data;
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

    function scheduleNext() {
        stopTimer();
        if (!canAutoAdvance()) return;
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

    /** During another step the running transition is finished at once and this one runs next. */
    function requestStep(direction: 'next' | 'prev') {
        stopTimer();
        if (advancing) {
            pendingStep = direction;
            finishTransition?.();
            return;
        }
        void advance(direction);
    }

    /** The timer starts after decode and transition so a slow file keeps its full display time. */
    async function advance(direction: 'next' | 'prev') {
        advancing = true;
        try {
            transitionDirection = direction;
            if (!moveBy(direction === 'next' ? 1 : -1)) {
                playing = false;
                stopTimer();
                return;
            }

            const nextImg = galleryStore.currentImage;
            if (!nextImg) return;

            const data = takePrefetched(nextImg.path) ?? (await loadImageData(nextImg.path));
            await decodeSlide(data);
            if (destroyed) {
                discardThumbUrl(data);
                return;
            }

            if (transition !== 'none' && pendingStep === null) {
                nextData = data;
                transitioning = true;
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
            currentData = data;
            currentPath = nextImg.path;
            transitioning = false;
            nextData = null;
        } finally {
            advancing = false;
        }

        if (destroyed) return;
        const queued = pendingStep;
        pendingStep = null;
        if (queued) {
            void advance(queued);
        } else if (playing) {
            scheduleNext();
            void prefetchNext();
        }
    }

    function toggleShuffle() {
        settingsStore.setSlideshowShuffle(!shuffleOn);
        rebuildOrder();
        void prefetchNext();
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
            loadCurrent().then(() => {
                if (playing) scheduleNext();
                void prefetchNext();
            });
            showControls(true);
        });

        return () => {
            stopTimer();
            autoHide.cancel();
        };
    });
</script>

<svelte:document onvisibilitychange={handleVisibilityChange} />
<svelte:window onkeydown={handleKeyDown} onmousemove={handleMouseMove} />

<div class="slideshow">
    <div class="slideshow-canvas">
        {#if currentData}
            <img
                src={currentData}
                alt=""
                class="slide current"
                class:fade-out={transitioning && transition === 'fade'}
                class:slide-out-left={transitioning &&
                    transition === 'slide' &&
                    transitionDirection === 'next'}
                class:slide-out-right={transitioning &&
                    transition === 'slide' &&
                    transitionDirection === 'prev'}
            />
        {/if}
        {#if nextData && transitioning}
            <img
                src={nextData}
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

    .controls-center :global(.play-btn) {
        --icon-btn-bg: var(--on-dark-fill-hover);
        --icon-btn-bg-hover: var(--on-dark-fill-active);
    }
</style>
