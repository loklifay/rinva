<script lang="ts">
    import type { Snippet } from 'svelte';
    import { scale } from 'svelte/transition';
    import { motionDuration } from '#lib/motion.js';

    interface Props {
        open: boolean;
        label: string;
        /** Element whose clicks do not count as outside clicks because it opens the popover. */
        anchor?: HTMLElement;
        align?: 'start' | 'center' | 'end';
        onclose: () => void;
        children: Snippet;
    }

    let { open, label, anchor, align = 'start', onclose, children }: Props = $props();

    let panel: HTMLDivElement | undefined = $state();

    /**
     * `absolute`, since panel `transform` and `backdrop-filter` contain fixed descendants.
     * Clicks in `.context-menu-host` are not outside clicks.
     */
    $effect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node | null;
            if (panel?.contains(target) || anchor?.contains(target)) return;
            if (target instanceof Element && target.closest('.context-menu-host')) return;
            onclose();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            if (event.target instanceof HTMLInputElement && panel?.contains(event.target)) return;
            event.preventDefault();
            event.stopPropagation();
            onclose();
            anchor?.focus();
        };
        window.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('keydown', onKeyDown, true);
        return () => {
            window.removeEventListener('pointerdown', onPointerDown, true);
            window.removeEventListener('keydown', onKeyDown, true);
        };
    });
</script>

{#if open}
    <div
        bind:this={panel}
        class="designer-popover align-{align}"
        role="dialog"
        aria-label={label}
        tabindex="-1"
        transition:scale={{ start: 0.96, duration: motionDuration(120) }}
    >
        {@render children()}
    </div>
{/if}

<style>
    .designer-popover {
        position: absolute;
        top: calc(100% + var(--space-xs));
        z-index: 30;
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        min-width: 200px;
        padding: var(--space-sm) var(--space-md);
        background: var(--designer-popover-bg);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid var(--on-dark-border);
        border-radius: var(--radius-lg);
        box-shadow: var(--shadow-lg), var(--shadow-hairline);
        color: var(--on-dark);
        cursor: default;
    }

    .align-start {
        left: 0;
    }

    .align-center {
        left: 50%;
        transform: translateX(-50%);
    }

    .align-end {
        right: 0;
    }
</style>
