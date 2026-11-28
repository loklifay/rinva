<script lang="ts">
    import { onDestroy } from 'svelte';
    import { IconButton } from '#lib/components/ui/index.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import { createAutoHide } from '#lib/autoHideControls.js';

    let showControls = $state(true);

    const autoHide = createAutoHide({
        hideDelayMs: 2000,
        show: () => (showControls = true),
        hide: () => (showControls = false)
    });

    function handleMouseMove() {
        autoHide.arm();
    }

    onDestroy(() => {
        autoHide.cancel();
    });

    // Not over the whole list: a type filter may leave only one navigable frame.
    let canLoop = $derived(galleryStore.navigable.count > 1);

    let canGoPrev = $derived(
        settingsStore.state.behavior.loopGallery ? canLoop : galleryStore.hasPrev
    );

    let canGoNext = $derived(
        settingsStore.state.behavior.loopGallery ? canLoop : galleryStore.hasNext
    );
</script>

<svelte:window onmousemove={handleMouseMove} />

<div class="navigation-overlay" class:visible={showControls}>
    {#if canGoPrev}
        <IconButton
            size={48}
            class="nav-button prev"
            onclick={() => galleryStore.prev(settingsStore.state.behavior.loopGallery)}
            title={$t('aria.prevImage')}
        >
            <svg
                width="32"
                height="32"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <polyline points="15,18 9,12 15,6" />
            </svg>
        </IconButton>
    {/if}

    {#if canGoNext}
        <IconButton
            size={48}
            class="nav-button next"
            onclick={() => galleryStore.next(settingsStore.state.behavior.loopGallery)}
            title={$t('aria.nextImage')}
        >
            <svg
                width="32"
                height="32"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
            >
                <polyline points="9,18 15,12 9,6" />
            </svg>
        </IconButton>
    {/if}
</div>

<style>
    .navigation-overlay {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        pointer-events: none;
        opacity: 0;
        transition: opacity var(--duration-slow);
        z-index: 100;
    }

    :global(.rinva-mode) .navigation-overlay {
        bottom: var(--panel-bottom, 52px);
    }

    .navigation-overlay.visible {
        opacity: 1;
    }

    /* The frame under the button is dark in both themes. */
    .navigation-overlay :global(.nav-button) {
        --icon-btn-height: 80px;
        --icon-btn-fg: var(--on-dark-secondary);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg-hover: transparent;

        position: fixed;
        top: 50%;
        transform: translateY(-50%);
        pointer-events: auto;
        z-index: 101;
    }

    .navigation-overlay :global(.nav-button.prev) {
        left: 8px;
    }

    .navigation-overlay :global(.nav-button.next) {
        right: 8px;
    }
</style>
