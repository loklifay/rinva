<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { Icon, IconButton } from '#lib/components/ui/index.js';

    let frameCount = $derived(imageStore.state.frameCount);
    /** Buttons follow the requested frame, so a step can be taken back before its reply. */
    let frameIndex = $derived(imageStore.requestedFrame.frameIndex);
    let animated = $derived(imageStore.state.frameKind === 'animation');
    let playing = $derived(animated && !imageStore.requestedFrame.still);

    let label = $derived(
        imageStore.state.frameKind === 'pages' ? $t('frames.pages') : $t('frames.frames')
    );
</script>

{#if frameCount > 1}
    <div class="frame-bar" role="group" aria-label={label}>
        <!-- While the animation plays, "first" stops it on frame zero. -->
        <IconButton
            size="sm"
            disabled={frameIndex === 0 && !playing}
            title={$t('frames.first')}
            onclick={() => imageStore.setFrame(0)}
        >
            <Icon name="first" size={16} />
        </IconButton>
        <IconButton
            size="sm"
            disabled={frameIndex === 0}
            title={$t('frames.previous')}
            onclick={() => imageStore.prevFrame()}
        >
            <Icon name="prev" size={16} />
        </IconButton>

        <span class="frame-counter" aria-live="polite">
            {label}: {imageStore.state.frameIndex + 1} / {frameCount}
        </span>

        <IconButton
            size="sm"
            disabled={frameIndex >= frameCount - 1}
            title={$t('frames.next')}
            onclick={() => imageStore.nextFrame()}
        >
            <Icon name="next" size={16} />
        </IconButton>
        <IconButton
            size="sm"
            disabled={frameIndex >= frameCount - 1}
            title={$t('frames.last')}
            onclick={() => imageStore.setFrame(frameCount - 1)}
        >
            <Icon name="last" size={16} />
        </IconButton>

        {#if animated}
            <!-- The WebView plays the animation from the file, so "play" starts from frame zero. -->
            <IconButton
                size="sm"
                disabled={playing || imageStore.transformed}
                title={$t('frames.play')}
                onclick={() => imageStore.play()}
            >
                <Icon name="play" size={16} />
            </IconButton>
        {/if}
    </div>
{/if}

<style>
    /* Top center is the only frame area not used by other panels. Window drag regions ignore
       z-index, so without `no-drag` clicks would drag the window. */
    .frame-bar {
        position: absolute;
        left: 50%;
        top: var(--space-sm);
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: var(--space-3xs);
        padding: var(--space-3xs) var(--space-xs);
        border: 1px solid var(--fullscreen-panel-border);
        border-radius: var(--radius-lg);
        background: var(--fullscreen-panel-bg);
        backdrop-filter: blur(10px);
        color: var(--fullscreen-text);
        z-index: var(--z-controls);
        -webkit-app-region: no-drag;
        transition: opacity var(--duration-base);
    }

    @media (prefers-reduced-motion: reduce) {
        .frame-bar {
            transition: none;
        }
    }

    .frame-counter {
        padding: 0 var(--space-2xs);
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
    }
</style>
