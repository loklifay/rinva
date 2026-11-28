<script lang="ts">
    import { onMount } from 'svelte';
    import { isKeyboardFocus } from '#lib/services/focus-source.js';

    let tooltipEl: HTMLDivElement;
    let visible = $state(false);
    let text = $state('');
    let x = $state(0);
    let y = $state(0);
    let placement = $state<'top' | 'bottom'>('top');

    const OFFSET = 8;
    const DELAY = 400;
    const EDGE_MARGIN = 8;

    let showTimeout: ReturnType<typeof setTimeout> | null = null;
    let currentTarget: HTMLElement | null = null;
    /** A keyboard-triggered tooltip survives the first key press. */
    let shownBy: 'pointer' | 'focus' = 'pointer';

    function findTitleElement(node: EventTarget | null): HTMLElement | null {
        let el = node instanceof Element ? node : null;

        while (el && el !== document.documentElement) {
            if (
                el.hasAttribute('title') ||
                el.hasAttribute('data-tooltip') ||
                (el instanceof HTMLElement && el.dataset.rinvaTitle !== undefined)
            ) {
                return el as HTMLElement;
            }
            el = el.parentElement;
        }
        return null;
    }

    /** `title` is removed on hover immediately, or WebView2 draws its native tooltip. */
    function stashTitle(el: HTMLElement) {
        const title = el.getAttribute('title');
        if (title === null) return;
        el.dataset.rinvaTitle = title;
        if (!el.hasAttribute('aria-label')) {
            el.setAttribute('aria-label', title);
        }
        el.removeAttribute('title');
    }

    function position(target: HTMLElement) {
        const rect = target.getBoundingClientRect();
        const tooltipRect = tooltipEl.getBoundingClientRect();
        const vw = window.innerWidth;

        let tx = rect.left + rect.width / 2;
        let ty: number;

        if (rect.top - tooltipRect.height - OFFSET >= EDGE_MARGIN) {
            ty = rect.top - OFFSET;
            placement = 'top';
        } else {
            ty = rect.bottom + OFFSET;
            placement = 'bottom';
        }

        if (tx - tooltipRect.width / 2 < EDGE_MARGIN) {
            tx = EDGE_MARGIN + tooltipRect.width / 2;
        } else if (tx + tooltipRect.width / 2 > vw - EDGE_MARGIN) {
            tx = vw - EDGE_MARGIN - tooltipRect.width / 2;
        }

        x = tx;
        y = ty;
    }

    function show(target: HTMLElement, source: 'pointer' | 'focus' = 'pointer') {
        shownBy = source;
        stashTitle(target);
        const titleText = target.getAttribute('data-tooltip') || target.dataset.rinvaTitle || '';
        if (!titleText.trim()) return;

        currentTarget = target;
        text = titleText;
        visible = true;

        requestAnimationFrame(() => {
            if (tooltipEl && currentTarget) {
                position(currentTarget);
            }
        });
    }

    function hide() {
        if (showTimeout) {
            clearTimeout(showTimeout);
            showTimeout = null;
        }

        visible = false;
        currentTarget = null;
    }

    onMount(() => {
        const onPointerEnter = (e: PointerEvent) => {
            if (e.pointerType === 'touch') return;
            const target = findTitleElement(e.target);
            if (!target) return;

            stashTitle(target);

            if (showTimeout) clearTimeout(showTimeout);

            showTimeout = setTimeout(() => {
                show(target, 'pointer');
            }, DELAY);
        };

        const onPointerLeave = (e: PointerEvent) => {
            if (e.pointerType === 'touch') return;
            const left = e.target instanceof Node ? e.target : null;

            // `title` is removed once shown, so compare by reference, also on leaving an ancestor.
            if (currentTarget) {
                if (left === currentTarget || left?.contains(currentTarget)) {
                    hide();
                }
                return;
            }

            if (findTitleElement(left)) {
                hide();
            }
        };

        /** Keyboard focus shows it without delay; focus after a click never does. */
        const onFocusIn = (e: FocusEvent) => {
            const target = findTitleElement(e.target);
            if (!target || !isKeyboardFocus()) return;
            if (showTimeout) clearTimeout(showTimeout);
            show(target, 'focus');
        };

        /**
         * An element removed together with focus fires focusout mid Svelte update, where state
         * writes are forbidden, so hiding is deferred.
         */
        const onFocusOut = (e: FocusEvent) => {
            if (shownBy !== 'focus' || e.target !== currentTarget) return;
            const left = currentTarget;
            queueMicrotask(() => {
                if (currentTarget === left) hide();
            });
        };

        const onPointerDown = () => hide();
        const onScroll = () => hide();
        const onKeyDown = (e: KeyboardEvent) => {
            if (shownBy === 'focus' && e.key !== 'Escape') return;
            hide();
        };

        /** An element removed by a re-render never fires pointerleave. */
        const onPointerOver = (e: PointerEvent) => {
            if (e.pointerType === 'touch') return;
            if (currentTarget && !currentTarget.contains(e.target as Node)) {
                hide();
            }
        };

        document.addEventListener('focusin', onFocusIn, true);
        document.addEventListener('focusout', onFocusOut, true);
        document.addEventListener('pointerenter', onPointerEnter, true);
        document.addEventListener('pointerleave', onPointerLeave, true);
        document.addEventListener('pointerover', onPointerOver, true);
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('scroll', onScroll, true);
        document.addEventListener('keydown', onKeyDown, true);

        return () => {
            document.removeEventListener('focusin', onFocusIn, true);
            document.removeEventListener('focusout', onFocusOut, true);
            document.removeEventListener('pointerenter', onPointerEnter, true);
            document.removeEventListener('pointerleave', onPointerLeave, true);
            document.removeEventListener('pointerover', onPointerOver, true);
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('scroll', onScroll, true);
            document.removeEventListener('keydown', onKeyDown, true);
            if (showTimeout) clearTimeout(showTimeout);
        };
    });
</script>

<div
    class="global-tooltip"
    class:visible
    class:top={placement === 'top'}
    class:bottom={placement === 'bottom'}
    style="left: {x}px; top: {y}px;"
    bind:this={tooltipEl}
    role="tooltip"
>
    {text}
</div>

<style>
    .global-tooltip {
        position: fixed;
        z-index: var(--z-tooltip);
        max-width: 280px;
        padding: var(--space-xs) var(--space-md);
        border-radius: var(--radius-lg);
        background: var(--on-dark-tooltip);
        color: var(--on-dark-body);
        font-size: var(--font-sm);
        font-weight: var(--weight-medium);
        line-height: 1.4;
        white-space: pre-line;
        pointer-events: none;
        user-select: none;
        opacity: 0;
        transform: translate(-50%, 0) scale(0.96);
        transition:
            opacity var(--duration-base),
            transform var(--duration-base);
        box-shadow: var(--shadow-md);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
    }

    .global-tooltip.top {
        transform: translate(-50%, -100%) scale(0.96);
    }

    .global-tooltip.top.visible {
        transform: translate(-50%, -100%) scale(1);
    }

    .global-tooltip.bottom {
        transform: translate(-50%, 0) scale(0.96);
    }

    .global-tooltip.bottom.visible {
        transform: translate(-50%, 0) scale(1);
    }

    .global-tooltip.visible {
        opacity: 1;
    }
</style>
