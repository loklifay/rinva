<script lang="ts">
    import ContextMenuList from './ContextMenuList.svelte';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { t } from '#lib/i18n/index.js';

    let hostRef: HTMLDivElement | undefined = $state();
    let previouslyFocused: HTMLElement | null = null;

    /** Restores focus on close; otherwise it falls to `<body>` and Tab restarts from the top. */
    $effect(() => {
        if (contextMenuStore.state.visible) {
            previouslyFocused = document.activeElement as HTMLElement | null;
            return;
        }
        const restore = previouslyFocused;
        previouslyFocused = null;
        if (restore?.isConnected && document.activeElement === document.body) {
            restore.focus();
        }
    });

    /**
     * A left press outside the menu is swallowed so it does not start a brush stroke or clear the
     * selection; a right press passes so the menu reopens elsewhere. The opener button
     * (`data-menu-toggle`) closes the menu itself, or it would close and instantly reopen. Uses
     * `pointerdown` because the designer canvas starts strokes on it, before `mousedown`.
     */
    function handleOutsidePointerDown(e: PointerEvent) {
        const target = e.target as Element | null;
        if (hostRef?.contains(target)) return;
        if (target?.closest?.('[data-menu-toggle]')) return;
        contextMenuStore.close();
        if (e.button === 0) {
            e.preventDefault();
            e.stopPropagation();
        }
    }

    /** A long list scrolls by itself; scrolling it must not close the menu. */
    function handleScroll(e: Event) {
        if (hostRef?.contains(e.target as Node)) return;
        contextMenuStore.close();
    }

    $effect(() => {
        if (!contextMenuStore.state.visible) return;
        let cancelled = false;

        // Next tick, or the click that opened the menu would close it.
        const timerId = setTimeout(() => {
            if (cancelled) return;
            window.addEventListener('pointerdown', handleOutsidePointerDown, true);
            window.addEventListener('scroll', handleScroll, true);
        }, 0);

        return () => {
            cancelled = true;
            clearTimeout(timerId);
            window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
            window.removeEventListener('scroll', handleScroll, true);
        };
    });
</script>

{#if contextMenuStore.state.visible}
    <div bind:this={hostRef} class="context-menu-host">
        <ContextMenuList
            label={contextMenuStore.state.label ?? $t('contextMenu.label')}
            entries={contextMenuStore.state.items}
            x={contextMenuStore.state.x}
            y={contextMenuStore.state.y}
            opener={contextMenuStore.state.opener}
            onclose={() => contextMenuStore.close()}
        />
    </div>
{/if}

<style>
    /* The wrapper exists only for the outside-click check. */
    .context-menu-host {
        display: contents;
    }
</style>
