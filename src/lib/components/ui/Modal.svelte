<script lang="ts">
    import { onDestroy, tick, untrack } from 'svelte';
    import type { Snippet } from 'svelte';
    import CloseButton from './CloseButton.svelte';
    import Icon from './Icon.svelte';
    import ProgressBar from './ProgressBar.svelte';
    import { FOCUSABLE, initialFocus, trapTab } from './focusTrap';
    import type { ModalTone } from './modalTone';
    import { createDelayedReveal } from '#lib/stores/delayedReveal.svelte.js';
    import type { IconName } from '#lib/icons.js';

    interface Props {
        open?: boolean;
        title?: string;
        icon?: IconName;
        /**
         * Icon color: `warning` for recoverable loss, `danger` for irreversible; buttons are not
         * tinted. `contrast` uses the title color, for frequent prompts.
         */
        tone?: ModalTone;
        /** Prompt dialog: the title is the same size as the button text. */
        compact?: boolean;
        /** Accessible name for a window without the standard header; ignored if `title` is set. */
        label?: string;
        /** Long operation: Escape and outside clicks do not close the window. */
        busy?: boolean;
        /** Without a label `Modal` draws no overlay; the window shows progress itself. */
        busyLabel?: string;
        /** Completed fraction from 0 to 1; without it the overlay shows a spinner. */
        busyProgress?: number;
        busyAction?: Snippet;
        /**
         * Zoom of the whole window. Screen-relative lengths (`vw`, `vh`) inside it are multiplied
         * by `--modal-unzoom`, or "90vw" would become 135% at 150% zoom.
         */
        zoom?: number;
        /** The area between header and footer does not scroll; its height goes to the child. */
        fill?: boolean;
        /**
         * The window does not dim what is below, and outside clicks are routed here, which lets it
         * sample colors from the document. Keyboard and focus stay trapped inside.
         */
        pickThrough?: (event: MouseEvent) => void;
        onclose?: () => void;
        children: Snippet;
        footer?: Snippet;
        /** Floating panel beside the window: right on a wide screen, below on a narrow one. */
        aside?: Snippet;
        /** Escape collapses the panel first and closes the window only afterwards. */
        asideOpen?: boolean;
        asideLabel?: string;
    }

    let {
        open = $bindable(false),
        title,
        icon,
        tone = 'neutral',
        compact = false,
        label,
        busy = false,
        busyLabel,
        busyProgress,
        busyAction,
        zoom = 1,
        fill = false,
        pickThrough,
        onclose,
        children,
        footer,
        aside,
        asideOpen = $bindable(false),
        asideLabel
    }: Props = $props();

    const uid = $props.id();

    /** The overlay captures mouse and Tab immediately but becomes visible later. */
    const busyReveal = createDelayedReveal();
    $effect(() => {
        busyReveal.set(busy && Boolean(busyLabel));
    });
    onDestroy(() => busyReveal.dispose());

    let backdropRef: HTMLDivElement | undefined = $state();
    let previouslyFocused: HTMLElement | null = null;

    /** While busy, Tab cycles over the overlay so Enter in the form below cannot restart it. */
    function focusScope(): HTMLElement | undefined {
        if (!backdropRef) return undefined;
        return backdropRef.querySelector<HTMLElement>('.modal-busy') ?? backdropRef;
    }

    /**
     * Focus moves only on open and close: `open` bound to `overlayLayer` reads the whole layer
     * stack and would re-run the effect at other times.
     */
    let wasOpen = false;

    $effect(() => {
        const isOpen = open;
        if (isOpen === wasOpen) return;
        wasOpen = isOpen;
        if (isOpen) {
            previouslyFocused = document.activeElement as HTMLElement | null;
            tick().then(() => {
                if (!backdropRef) return;
                const scope = focusScope();
                ((scope && initialFocus(scope)) ?? backdropRef).focus();
            });
        } else if (previouslyFocused) {
            previouslyFocused.focus();
            previouslyFocused = null;
        }
    });

    /** The overlay appears while focus is already in the form below, so focus must move to it. */
    $effect(() => {
        if (!busy || !backdropRef) return;
        const scope = focusScope();
        if (!scope || scope === backdropRef) return;
        if (scope.contains(document.activeElement)) return;
        (scope.querySelector<HTMLElement>(FOCUSABLE) ?? backdropRef).focus();
    });

    /**
     * Closes only on a click both pressed and released on the backdrop, so a press outside a menu
     * does not close the window along with it.
     */
    let pressedOnBackdrop = false;

    let stageRef: HTMLDivElement | undefined = $state();
    let asideRef: HTMLElement | undefined = $state();
    let asideOpener: HTMLElement | null = null;

    /** The stage is the empty area between window and panel; for the mouse it is backdrop too. */
    function isBackdrop(target: EventTarget | null, backdrop: EventTarget | null): boolean {
        return target === backdrop || (target !== null && target === stageRef);
    }

    /**
     * Focus leaves the panel before it becomes `inert`, or the browser resets it to `body`,
     * outside the window's Tab trap.
     */
    $effect.pre(() => {
        const isOpen = asideOpen;
        untrack(() => {
            const active = document.activeElement as HTMLElement | null;
            if (isOpen) {
                asideOpener = active;
                return;
            }
            if (!asideRef?.contains(active)) return;
            const opener = asideOpener;
            asideOpener = null;
            (opener && backdropRef?.contains(opener) ? opener : backdropRef)?.focus();
        });
    });

    function handleBackdropClick(e: MouseEvent) {
        const pressed = pressedOnBackdrop;
        pressedOnBackdrop = false;
        if (busy || !pressed) return;
        if (!isBackdrop(e.target, e.currentTarget)) return;
        if (pickThrough) {
            pickThrough(e);
            return;
        }
        open = false;
        onclose?.();
    }

    function handleKeydown(e: KeyboardEvent) {
        if (e.key === 'Escape' && !busy) {
            e.preventDefault();
            e.stopPropagation();
            if (aside && asideOpen) {
                asideOpen = false;
                return;
            }
            open = false;
            onclose?.();
        }
        const scope = focusScope();
        if (scope && backdropRef) trapTab(e, scope, backdropRef);
    }
</script>

{#if open}
    <div
        bind:this={backdropRef}
        class="modal-backdrop"
        class:see-through={pickThrough !== undefined}
        onpointerdown={(e) => (pressedOnBackdrop = isBackdrop(e.target, e.currentTarget))}
        onclick={handleBackdropClick}
        onkeydown={handleKeydown}
        oncontextmenu={(e) => e.preventDefault()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? `${uid}-title` : undefined}
        aria-label={title ? undefined : label}
        tabindex="-1"
    >
        <div class="modal-drag-strip" aria-hidden="true"></div>
        <div class="modal-stage" bind:this={stageRef}>
            <div
                class="modal"
                class:compact
                style:zoom={zoom === 1 ? null : zoom}
                style:--modal-unzoom={1 / zoom}
            >
                {#if title}
                    <div class="modal-header">
                        {#if icon}
                            <span class="modal-icon tone-{tone}">
                                <Icon name={icon} size={compact ? 18 : 20} />
                            </span>
                        {/if}
                        <h2 class="modal-title" id="{uid}-title">{title}</h2>
                        <CloseButton
                            size={compact ? 28 : 32}
                            disabled={busy}
                            onclick={() => {
                                open = false;
                                onclose?.();
                            }}
                        />
                    </div>
                {/if}
                <div class="modal-content" class:fill>
                    {@render children()}
                </div>
                {#if footer}
                    <div class="modal-footer">
                        {@render footer()}
                    </div>
                {/if}
                {#if busy && busyLabel}
                    <div
                        class="modal-busy"
                        class:revealed={busyReveal.visible}
                        role="status"
                        aria-live="polite"
                    >
                        <div class="modal-busy-spinner"></div>
                        <span class="modal-busy-label">{busyLabel}</span>
                        {#if busyProgress !== undefined}
                            <div class="modal-busy-track">
                                <ProgressBar value={busyProgress * 100} max={100} onDark />
                            </div>
                        {/if}
                        {#if busyAction}
                            {@render busyAction()}
                        {/if}
                    </div>
                {/if}
            </div>
            {#if aside}
                <div class="modal-aside" class:open={asideOpen} inert={!asideOpen || busy}>
                    <div class="modal-aside-clip">
                        <aside
                            class="modal-aside-panel"
                            aria-label={asideLabel}
                            bind:this={asideRef}
                        >
                            {@render aside()}
                        </aside>
                    </div>
                </div>
            {/if}
        </div>
    </div>
{/if}

<style>
    .modal-backdrop {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--on-dark-scrim-soft);
        backdrop-filter: blur(4px);
        z-index: var(--z-modal);
        /* Matches the 90% window limit, so an open panel shrinks the window, not itself. */
        padding: 5vh 5vw;
        animation: fadeIn 0.2s cubic-bezier(0.16, 1, 0.3, 1);

        /* The system collects `drag` regions from markup, not paint order, so a window overlapping
           one without `no-drag` would receive no clicks. */
        -webkit-app-region: no-drag;
    }

    /* Without this strip the app window cannot be moved while a dialog is open. On the right it
       stops before the window buttons, or the system would turn their clicks into drags. */
    .modal-drag-strip {
        position: absolute;
        top: 0;
        left: 0;
        right: var(--window-controls-reserve);
        height: 40px;
        -webkit-app-region: drag;
    }

    :global(:root[data-window-fullscreen]) .modal-drag-strip {
        display: none;
    }

    .modal,
    .modal-aside {
        -webkit-app-region: no-drag;
    }

    .modal-backdrop.see-through {
        background: transparent;
        backdrop-filter: none;
        animation: none;
        cursor: crosshair;
    }

    .see-through .modal {
        cursor: auto;
    }

    /* In the dark theme the shared --bg-* steps are lighter than the near-black window. Set on the
       stage, not the window, since the panel beside it is the same surface. */
    .modal-stage {
        --select-border: transparent;
        --select-border-hover: transparent;
        --select-bg: transparent;
        --select-bg-hover: var(--modal-well);
        --toggle-group-bg: var(--modal-well);
        --toggle-bg-active: var(--modal-raised);
        --btn-secondary-bg: var(--modal-well);
        --btn-secondary-bg-hover: var(--modal-well-hover);
        --btn-ghost-bg-hover: var(--modal-well);
        --icon-btn-bg-hover: var(--modal-well);

        display: flex;
        align-items: center;
        min-width: 0;
        min-height: 0;
        max-width: 100%;
        max-height: 100%;
    }

    .modal {
        position: relative;
        flex: 0 1 auto;
        min-width: 0;
        min-height: 0;
        background: var(--modal-bg);
        border-radius: var(--radius-xl);
        box-shadow:
            0 0 0 1px var(--modal-edge),
            var(--shadow-xl);
        max-width: calc(90vw * var(--modal-unzoom, 1));
        max-height: calc(90vh * var(--modal-unzoom, 1));
        display: flex;
        flex-direction: column;
        animation: modalOpen 0.25s cubic-bezier(0.16, 1, 0.3, 1);
        transform-origin: center center;
    }

    /* `modal-underline` goes on the field itself and on a field-with-unit wrapper. */
    .modal-stage :global(.modal-caption) {
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--text-muted);
    }

    .modal-stage :global(.modal-underline) {
        border: none;
        border-radius: 0;
        background: transparent;
        box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--text-primary) 16%, transparent);
        transition: box-shadow var(--duration-base);
    }

    .modal-stage :global(.modal-underline:hover) {
        box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--text-primary) 36%, transparent);
    }

    .modal-stage :global(.modal-underline:focus-within) {
        outline: none;
        box-shadow: inset 0 -2px 0 var(--accent);
    }

    /* An empty first column balances the third to keep the number centered. Markup:
       `.modal-number` containing `input` and `.modal-number-suffix`. */
    .modal-stage :global(.modal-number) {
        display: grid;
        grid-template-columns: 1fr auto 1fr;
        align-items: baseline;
    }

    .modal-stage :global(.modal-number)::before {
        content: '';
    }

    .modal-stage :global(.modal-number input) {
        field-sizing: content;
        min-width: 2ch;
        padding: 0;
        border: none;
        background: transparent;
        color: var(--text-primary);
        font-family: inherit;
        font-weight: var(--weight-semibold);
        font-variant-numeric: tabular-nums;
        text-align: center;
    }

    .modal-stage :global(.modal-number input:focus) {
        outline: none;
    }

    .modal-stage :global(.modal-number input::-webkit-inner-spin-button) {
        display: none;
    }

    .modal-stage :global(.modal-number-suffix) {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
        padding-left: var(--space-2xs);
        font-size: var(--font-sm);
        font-weight: normal;
        color: var(--text-muted);
    }

    .modal-stage :global(.modal-number .stepper) {
        opacity: 0;
        pointer-events: none;
    }

    .modal-stage :global(.modal-number:focus-within .stepper) {
        opacity: 1;
        pointer-events: auto;
    }

    .modal-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
        padding: var(--space-lg) var(--space-lg);
        border-bottom: 1px solid var(--modal-divider);
    }

    .modal-title {
        flex: 1;
        min-width: 0;
        margin: 0;
        font-size: var(--font-xl);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }

    .modal-icon {
        display: flex;
        flex-shrink: 0;
    }

    .modal-icon.tone-neutral {
        color: var(--text-secondary);
    }

    .modal-icon.tone-contrast {
        color: var(--text-primary);
    }

    .modal-icon.tone-warning {
        color: var(--warning);
    }

    .modal-icon.tone-danger {
        color: var(--danger);
    }

    .modal.compact .modal-header {
        gap: var(--space-sm);
        padding: var(--space-sm) var(--space-sm) var(--space-sm) var(--space-lg);
        border-bottom: none;
    }

    .modal.compact .modal-title {
        font-size: var(--font-lg);
    }

    .modal.compact .modal-header + .modal-content {
        padding-top: var(--space-2xs);
    }

    .modal.compact .modal-footer {
        padding-top: var(--space-md);
        border-top: none;
    }

    /* A button that discards work goes left, farthest from the focused Enter button. */
    .modal-footer :global(.footer-start) {
        margin-inline-end: auto;
    }

    .modal-content {
        padding: var(--space-lg);
        overflow-y: auto;
    }

    /* The scrollbar takes width from the content; unless it may shrink it overflows sideways and
       the clip cuts the end of a line. */
    .modal-content > :global(*) {
        max-width: 100%;
    }

    .modal-content.fill {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        overflow: hidden;
    }

    .modal-footer {
        display: flex;
        justify-content: flex-end;
        gap: var(--space-md);
        padding: var(--space-lg) var(--space-lg);
        border-top: 1px solid var(--modal-divider);
    }

    .modal-busy {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-md);
        border-radius: var(--radius-xl);
        /* Not the soft step: on a light modal the label would reach 4.20:1, below AA. */
        background: var(--on-dark-scrim);
        backdrop-filter: blur(2px);
        opacity: 0;
        transition: opacity var(--duration-base);
    }

    .modal-busy.revealed {
        opacity: 1;
    }

    /* The overlay is always dark; the light-theme var(--accent) is nearly invisible on it. */
    .modal-busy-spinner {
        width: 32px;
        height: 32px;
        border: 3px solid var(--on-dark-dim);
        border-top-color: var(--on-dark);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .modal-busy-label {
        color: var(--on-dark);
        font-size: var(--font-md);
    }

    .modal-busy-track {
        width: 60%;
        max-width: 320px;
    }

    /* Animating the grid track 0fr to 1fr reserves space for the panel and shrinks the window
       smoothly. The fixed-width panel is only clipped, so its text does not rewrap each frame.
       `flex-shrink: 0` keeps flex from trimming the panel instead of the window. */
    .modal-aside {
        display: grid;
        flex-shrink: 0;
        align-self: stretch;
        grid-template-columns: 0fr;
        opacity: 0;
        visibility: hidden;
        transition:
            grid-template-columns var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
            margin var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
            opacity var(--duration-slow),
            visibility 0s linear var(--duration-slower);
    }

    .modal-aside.open {
        grid-template-columns: 1fr;
        margin-inline-start: var(--space-lg);
        opacity: 1;
        visibility: visible;
        transition-delay: 0s;
    }

    /* Clip allowance for the panel edge and shadow. */
    .modal-aside-clip {
        min-width: 0;
        min-height: 0;
        overflow: clip;
        overflow-clip-margin: var(--space-xl);
    }

    /* Zero height with a 100% minimum: window height, without stretching the stage. */
    .modal-aside-panel {
        display: flex;
        flex-direction: column;
        width: var(--modal-aside-width, clamp(280px, 24vw, 360px));
        height: 0;
        min-height: 100%;
        overflow-y: auto;
        background: var(--modal-bg);
        border-radius: var(--radius-xl);
        box-shadow:
            0 0 0 1px var(--modal-edge),
            var(--shadow-lg);
        translate: var(--space-xl) 0;
        transition: translate var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1);
    }

    .modal-aside.open .modal-aside-panel {
        translate: 0 0;
    }

    /* Below 1100 px a window beside the panel would shrink to a sliver, so the panel goes under
       it. `contain: inline-size` stops its labels from widening the stage past the window. */
    @media (max-width: 1100px) {
        .modal-stage {
            flex-direction: column;
            align-items: stretch;
        }

        .modal-aside {
            contain: inline-size;
            grid-template-columns: none;
            grid-template-rows: 0fr;
            transition:
                grid-template-rows var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
                margin var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
                opacity var(--duration-slow),
                visibility 0s linear var(--duration-slower);
        }

        .modal-aside.open {
            grid-template-rows: 1fr;
            margin-inline-start: 0;
            margin-block-start: var(--space-md);
        }

        .modal-aside-panel {
            width: 100%;
            height: auto;
            min-height: 0;
            max-height: 45vh;
            translate: 0 var(--space-xl);
        }
    }

    @keyframes fadeIn {
        from {
            opacity: 0;
            backdrop-filter: blur(0px);
        }
        to {
            opacity: 1;
            backdrop-filter: blur(4px);
        }
    }

    @keyframes modalOpen {
        0% {
            opacity: 0;
            transform: scale(0.95) translateY(10px);
        }
        100% {
            opacity: 1;
            transform: scale(1) translateY(0);
        }
    }
</style>
