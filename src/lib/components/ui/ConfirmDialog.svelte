<script lang="ts">
    import { untrack, type Snippet } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import type { IconName } from '#lib/icons.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import Button from './Button.svelte';
    import Modal from './Modal.svelte';
    import type { ModalTone } from './modalTone';

    interface Props {
        open?: boolean;
        title: string;
        message: string;
        confirmLabel: string;
        /** `danger` is for irreversible actions or ones that remove files. */
        variant?: 'danger' | 'primary';
        /** Header icon; defaults to a warning or help mark by `variant`. */
        icon?: IconName;
        /** Icon color; defaults to red for `danger` and muted otherwise. */
        tone?: ModalTone;
        onconfirm: () => void;
        /** Declined by any path: button, close icon, Escape or a click outside. */
        oncancel?: () => void;
        children?: Snippet;
    }

    let {
        open = $bindable(false),
        title,
        message,
        confirmLabel,
        variant = 'danger',
        icon,
        tone,
        onconfirm,
        oncancel,
        children
    }: Props = $props();

    /** The layer mutes hotkeys below, so Delete under a delete prompt does not delete again. */
    const uid = $props.id();
    const layerId = `confirm:${uid}`;

    /** Under `untrack`: `set` reads the layer stack, so the effect would re-run itself. */
    $effect(() => {
        const visible = open;
        untrack(() => overlayStore.set(layerId, visible));
        return () => untrack(() => overlayStore.set(layerId, false));
    });

    function cancel() {
        open = false;
        oncancel?.();
    }

    function confirm() {
        open = false;
        onconfirm();
    }
</script>

<Modal
    bind:open
    {title}
    icon={icon ?? (variant === 'danger' ? 'alert' : 'info')}
    tone={tone ?? (variant === 'danger' ? 'danger' : 'neutral')}
    compact
    onclose={oncancel}
>
    <div class="confirm">
        <p class="confirm-message">{message}</p>
        {#if children}
            {@render children()}
        {/if}
    </div>
    {#snippet footer()}
        <Button icon="close" onclick={cancel}>{$t('common.cancel')}</Button>
        <Button {variant} icon={icon ?? 'check'} autofocus onclick={confirm}>{confirmLabel}</Button>
    {/snippet}
</Modal>

<style>
    .confirm {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        width: min(440px, 80vw);
    }

    .confirm-message {
        margin: 0;
        font-size: var(--font-lg);
        line-height: 1.5;
        color: var(--text-primary);
    }
</style>
