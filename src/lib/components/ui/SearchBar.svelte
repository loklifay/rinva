<script lang="ts">
    import CloseButton from './CloseButton.svelte';
    import { t } from '#lib/i18n/index.js';
    import Icon from './Icon.svelte';

    interface Props {
        value?: string;
        placeholder?: string;
        onInput?: (value: string) => void;
        onClose?: () => void;
        /** Enter asks for the next match, Shift+Enter for the previous one. */
        onStep?: (step: 1 | -1) => void;
    }

    let { value = '', placeholder, onInput, onClose, onStep }: Props = $props();
    let inputRef: HTMLInputElement | undefined = $state();

    function handleInput(e: Event) {
        const target = e.target as HTMLInputElement;
        value = target.value;
        onInput?.(target.value);
    }

    function handleKeyDown(e: KeyboardEvent) {
        if (e.ctrlKey && e.code === 'KeyF') {
            e.preventDefault();
            e.stopPropagation();
            onClose?.();
            return;
        }

        if (e.key === 'Enter' && onStep && !e.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            onStep(e.shiftKey ? -1 : 1);
            return;
        }

        if (e.key === 'Escape') {
            if (value) {
                value = '';
                onInput?.('');
            } else {
                onClose?.();
            }
            e.stopPropagation();
        }
    }

    function handleClear() {
        value = '';
        onInput?.('');
        inputRef?.focus();
    }

    export function focus() {
        inputRef?.focus();
    }
</script>

<div class="search-bar">
    <Icon name="search" size={16} class="search-icon" />
    <input
        bind:this={inputRef}
        type="text"
        class="search-input"
        {value}
        placeholder={placeholder || $t('search.placeholder')}
        aria-label={placeholder || $t('search.placeholder')}
        oninput={handleInput}
        onkeydown={handleKeyDown}
    />
    <CloseButton
        onclick={() => {
            if (value) {
                handleClear();
            } else {
                onClose?.();
            }
        }}
        title={$t('common.clearSearch')}
    />
</div>

<style>
    .search-bar {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: 0 var(--space-md);
        height: 36px;
        background: var(--search-bar-bg, transparent);
        border-bottom: var(--search-bar-underline, 1px solid var(--accent));
        border-radius: var(--search-bar-radius, 0);
    }

    .search-bar :global(.search-icon) {
        color: var(--text-muted);
        flex-shrink: 0;
    }

    .search-input {
        flex: 1;
        background: transparent;
        border: none;
        outline: none;
        color: var(--text-primary);
        font-size: var(--font-lg);
        padding: 0;
    }

    .search-input::placeholder {
        color: var(--text-muted);
    }
</style>
