<script lang="ts">
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { t } from '#lib/i18n/index.js';

    interface Props {
        showBackButton?: boolean;
    }

    let { showBackButton = false }: Props = $props();

    const visibilityMode = $derived(settingsStore.state.appearance.breadcrumbsVisibility);

    const directory = $derived(galleryStore.state.directory);

    const pathSegments = $derived.by(() => {
        if (!directory) return [];

        const parts = directory.split('\\').filter(Boolean);

        const segments: Array<{ name: string; path: string }> = [];
        let currentPath = '';

        for (const part of parts) {
            if (part.includes(':')) {
                currentPath = part;
                segments.push({ name: part, path: part + '\\' });
            } else {
                currentPath = currentPath + '\\' + part;
                segments.push({ name: part, path: currentPath });
            }
        }

        return segments;
    });

    async function navigateTo(path: string) {
        await galleryStore.openDirectory(path);
        const currentImage = galleryStore.currentImage;
        if (currentImage) {
            await imageStore.load(currentImage.path);
        }
    }
</script>

<!-- Hover reveal is CSS; the same rule applies on :focus-within. -->
<div
    class="breadcrumbs-container"
    class:has-back-button={showBackButton}
    class:visible={visibilityMode === 'always'}
    class:hover-mode={visibilityMode === 'hover'}
>
    {#if galleryStore.state.source === 'clipboard'}
        <nav class="breadcrumbs" aria-label={$t('aria.folderNavigation')}>
            <span class="breadcrumb-item current" aria-current="page">{$t('clipboard.title')}</span>
        </nav>
    {:else if directory && pathSegments.length > 0}
        <nav class="breadcrumbs" aria-label={$t('aria.folderNavigation')}>
            {#each pathSegments as segment, index (segment.path)}
                {#if index > 0}
                    <span class="separator">&gt;</span>
                {/if}
                <button
                    class="breadcrumb-item"
                    class:current={index === pathSegments.length - 1}
                    onclick={() => navigateTo(segment.path)}
                    title={segment.path}
                    aria-current={index === pathSegments.length - 1 ? 'page' : undefined}
                >
                    {segment.name}
                </button>
            {/each}
        </nav>
    {/if}
</div>

<style>
    .breadcrumbs-container {
        display: flex;
        align-items: center;
        height: 100%;
        padding-left: var(--space-sm);
        margin-left: var(--space-2xs);
        opacity: 0;
        transition: opacity var(--duration-slow);
        -webkit-app-region: no-drag;
        max-width: calc(100% - 160px);
        overflow: hidden;
    }

    .breadcrumbs-container.has-back-button {
        margin-left: var(--space-sm);
    }

    .breadcrumbs-container.visible {
        opacity: 1;
    }

    .breadcrumbs-container.hover-mode {
        opacity: 0;
    }

    .breadcrumbs-container.hover-mode:hover,
    .breadcrumbs-container.hover-mode:focus-within {
        opacity: 1;
    }

    .breadcrumbs {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        font-size: var(--font-sm);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .separator {
        color: var(--text-muted);
        font-size: var(--font-2xs);
        opacity: 0.6;
        flex-shrink: 0;
    }

    .breadcrumb-item {
        background: transparent;
        border: none;
        color: var(--text-secondary);
        padding: var(--space-2xs) var(--space-xs);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base);
        font-size: var(--font-sm);
        font-family: inherit;
        max-width: 150px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        flex-shrink: 0;
    }

    .breadcrumb-item:hover {
        background: var(--overlay-hover);
        color: var(--text-primary);
    }

    .breadcrumb-item:focus-visible {
        outline: 2px solid var(--accent, #3b82f6);
        outline-offset: 2px;
    }

    .breadcrumb-item.current {
        color: var(--text-primary);
        font-weight: var(--weight-medium);
    }

    /* A label without navigation: a clipboard image has no folder. */
    span.breadcrumb-item {
        cursor: default;
        background: transparent;
    }

    .breadcrumb-item:not(:nth-last-child(-n + 3)) {
        flex-shrink: 1;
        min-width: 20px;
    }
</style>
