<script lang="ts">
    import { Icon } from '#lib/components/ui/index.js';
    import { onDestroy } from 'svelte';
    import type { ImageEntry } from '#lib/types/index.js';
    import { retainThumbUrl, releaseThumbUrl } from '#lib/services/thumbnail-cache.js';
    import { requestThumbnails } from '#lib/services/thumbnail-loader.js';
    import { modifiers } from '#lib/services/modifier-keys.svelte.js';
    import { t } from '#lib/i18n/index.js';
    import { fileUriOf } from '#lib/paths.js';

    interface Props {
        image: ImageEntry;
        /** Requested preview side; the strip passes it lagging behind the slider. */
        size: number;
        active?: boolean;
        onclick?: () => void;
        ondragstart?: (e: DragEvent, image: ImageEntry) => void;
    }

    let { image, size, active = false, onclick, ondragstart }: Props = $props();

    let isDragging = $state(false);

    function handleDragStart(e: DragEvent) {
        if (!modifiers.alt) {
            e.preventDefault();
            return;
        }

        isDragging = true;
        if (e.dataTransfer) {
            e.dataTransfer.setData('text/plain', image.path);
            e.dataTransfer.setData('text/uri-list', fileUriOf(image.path));
            e.dataTransfer.effectAllowed = 'copyMove';
        }
        ondragstart?.(e, image);
    }

    function handleDragEnd() {
        isDragging = false;
    }

    let thumbnail = $state<string | null>(null);
    let loading = $state(true);
    let error = $state(false);
    /**
     * What the shown thumbnail was made for. The gallery gives a rewritten file a new entry, even
     * when its size and whole-second time are the same.
     */
    let loaded: { image: ImageEntry; size: number } | null = null;
    /** A delivery after unmount would push the URL reference count below zero. */
    let destroyed = false;

    $effect(() => {
        if (loaded?.image !== image || loaded.size !== size) loadThumbnail();
    });

    function setThumb(url: string) {
        if (thumbnail === url) return;
        if (thumbnail) releaseThumbUrl(thumbnail);
        retainThumbUrl(url);
        thumbnail = url;
    }

    function loadThumbnail() {
        const requested = { image, size };
        const outdated = () => destroyed || requested.image !== image || requested.size !== size;

        loading = thumbnail === null;
        error = false;

        requestThumbnails(
            [
                {
                    path: image.path,
                    fileSize: image.size,
                    modified: image.modified,
                    priority: 0
                }
            ],
            size,
            (d) => {
                if (outdated()) return;
                setThumb(d.url);
                loaded = requested;
                loading = false;
                error = false;
            },
            (path, err) => {
                if (outdated()) return;
                if (err) console.error(`Thumbnail load failed for ${path}: ${err}`);
                error = true;
                loading = false;
            },
            'strip'
        );
    }

    onDestroy(() => {
        destroyed = true;
        if (thumbnail) releaseThumbUrl(thumbnail);
        thumbnail = null;
    });
</script>

<button
    class="thumbnail"
    class:active
    class:loading
    class:error
    class:dragging={isDragging}
    onclick={(e) => {
        e.currentTarget.blur();
        onclick?.();
    }}
    ondragstart={handleDragStart}
    ondragend={handleDragEnd}
    draggable="true"
    data-tooltip={image.name}
    aria-label={$t('aria.thumbnail', { values: { name: image.name } })}
    aria-current={active ? 'true' : undefined}
>
    {#if loading}
        <div class="placeholder">
            <div class="spinner"></div>
        </div>
    {:else if error || !thumbnail}
        <div class="placeholder" data-tooltip={$t('thumbnail.loadFailed')}>
            <Icon name="image" size={24} strokeWidth={1.5} />
        </div>
    {:else}
        <img src={thumbnail} alt={image.name} draggable="false" />
    {/if}
</button>

<style>
    .thumbnail {
        flex-shrink: 0;
        width: var(--thumbnail-size, 80px);
        height: var(--thumbnail-size, 80px);
        padding: 0;
        border: 2px solid transparent;
        border-radius: var(--radius-md);
        background: var(--bg-tertiary);
        cursor: pointer;
        overflow: hidden;
        transition:
            border-color var(--duration-base),
            opacity var(--duration-base),
            transform var(--duration-base);
    }

    .thumbnail:hover {
        border-color: var(--text-secondary);
    }

    .thumbnail.active {
        border-color: var(--accent);
    }

    .thumbnail:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
    }

    .thumbnail.dragging {
        opacity: 0.5;
        transform: scale(0.95);
    }

    .thumbnail img {
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .placeholder {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--text-secondary);
    }

    .spinner {
        width: 20px;
        height: 20px;
        border: 2px solid var(--bg-secondary);
        border-top-color: var(--accent);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }
</style>
