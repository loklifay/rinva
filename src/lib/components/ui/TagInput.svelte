<script lang="ts">
    import Icon from './Icon.svelte';
    import { suggestKeywords } from '#lib/services/keyword-dictionary.js';

    interface Props {
        /** Order is significant, as for authors. */
        value: string[];
        label: string;
        placeholder?: string;
        disabled?: boolean;
        /**
         * Values present on only some of the edited files. They stay where they were on save until
         * removed or made common.
         */
        partial?: string[];
        /** From most to least useful. */
        suggestions?: readonly string[];
        /** Label of the button that makes a partial value common. */
        promoteLabel?: string;
        onchange: (value: string[], partial: string[]) => void;
    }

    let {
        value,
        label,
        placeholder = '',
        disabled = false,
        partial = [],
        suggestions = [],
        promoteLabel = '',
        onchange
    }: Props = $props();

    const uid = $props.id();

    let draft = $state('');
    let inputRef: HTMLInputElement | undefined = $state();
    let activeIndex = $state(-1);
    /** Escape hides suggestions until the next input and keeps the typed text. */
    let dismissed = $state(false);

    let matches = $derived(suggestKeywords(suggestions, draft, [...value, ...partial]));
    let listOpen = $derived(!disabled && !dismissed && matches.length > 0);
    let optionId = (index: number) => `${uid}-suggestion-${index}`;

    function add(items: string[]) {
        const added = items.filter((item) => item.length > 0 && !value.includes(item));
        if (added.length === 0) return;
        onchange(
            [...value, ...added],
            partial.filter((item) => !added.includes(item))
        );
    }

    /**
     * A comma separates values, since lists are often pasted whole. Typing a partial value makes
     * it common, because it was named explicitly.
     */
    function commit() {
        const items = draft.split(',').map((item) => item.trim());
        draft = '';
        activeIndex = -1;
        add(items);
    }

    function choose(index: number) {
        const word = matches[index];
        if (word === undefined) return;
        draft = '';
        activeIndex = -1;
        add([word]);
        inputRef?.focus();
    }

    function remove(index: number) {
        onchange(
            value.filter((_, i) => i !== index),
            partial
        );
        inputRef?.focus();
    }

    function removePartial(item: string) {
        onchange(
            value,
            partial.filter((other) => other !== item)
        );
        inputRef?.focus();
    }

    function promote(item: string) {
        add([item]);
    }

    function handleInput() {
        dismissed = false;
        activeIndex = -1;
    }

    function handleKeydown(e: KeyboardEvent) {
        if (listOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            activeIndex = (activeIndex + step + matches.length + 1) % (matches.length + 1);
            if (activeIndex === matches.length) activeIndex = -1;
            return;
        }
        if (listOpen && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            dismissed = true;
            activeIndex = -1;
            return;
        }
        if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            if (e.key === 'Enter' && listOpen && activeIndex >= 0) choose(activeIndex);
            else commit();
            return;
        }
        if (e.key === 'Backspace' && draft === '' && value.length > 0) {
            e.preventDefault();
            onchange(value.slice(0, -1), partial);
        }
    }
</script>

<div class="tag-input" class:disabled>
    <span class="tag-label" id="tag-label-{label}">{label}</span>
    <ul class="tags underline-field" aria-labelledby="tag-label-{label}">
        {#each value as item, index (item)}
            <li class="tag">
                <span class="tag-text">{item}</span>
                <button
                    type="button"
                    class="tag-remove"
                    {disabled}
                    aria-label="{label}: {item}"
                    onclick={() => remove(index)}
                >
                    <Icon name="close" size={12} strokeWidth={2} />
                </button>
            </li>
        {/each}
        {#each partial as item (item)}
            <li class="tag partial">
                <button
                    type="button"
                    class="tag-promote"
                    {disabled}
                    title={promoteLabel}
                    aria-label="{promoteLabel}: {item}"
                    onclick={() => promote(item)}
                >
                    <span class="tag-text">{item}</span>
                </button>
                <button
                    type="button"
                    class="tag-remove"
                    {disabled}
                    aria-label="{label}: {item}"
                    onclick={() => removePartial(item)}
                >
                    <Icon name="close" size={12} strokeWidth={2} />
                </button>
            </li>
        {/each}
        <li class="tag-entry">
            <input
                bind:this={inputRef}
                type="text"
                bind:value={draft}
                {placeholder}
                {disabled}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={listOpen}
                aria-controls="{uid}-suggestions"
                aria-activedescendant={listOpen && activeIndex >= 0
                    ? optionId(activeIndex)
                    : undefined}
                aria-labelledby="tag-label-{label}"
                oninput={handleInput}
                onkeydown={handleKeydown}
                onblur={commit}
            />
            {#if listOpen}
                <ul
                    id="{uid}-suggestions"
                    class="tag-suggestions"
                    role="listbox"
                    aria-labelledby="tag-label-{label}"
                >
                    {#each matches as word, index (word)}
                        <!-- pointerdown, not click: the field blur would add a fragment first. -->
                        <li
                            id={optionId(index)}
                            class="tag-suggestion"
                            class:active={index === activeIndex}
                            role="option"
                            aria-selected={index === activeIndex}
                            onpointerdown={(event) => {
                                event.preventDefault();
                                choose(index);
                            }}
                            onpointermove={() => (activeIndex = index)}
                        >
                            {word}
                        </li>
                    {/each}
                </ul>
            {/if}
        </li>
    </ul>
</div>

<style>
    .tag-input {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .tag-label {
        font-size: var(--font-xs);
        color: var(--text-secondary);
    }

    .tags {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-2xs);
        margin: 0;
        padding: var(--space-2xs) 0;
        list-style: none;
        color: var(--text-primary);
    }

    .tag {
        display: inline-flex;
        align-items: center;
        gap: var(--space-3xs);
        padding: 0 var(--space-2xs);
        background: var(--bg-secondary);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        font-size: var(--font-xs);
        color: var(--text-primary);
    }

    .tag.partial {
        background: none;
        border-style: dashed;
        color: var(--text-secondary);
    }

    .tag-promote {
        padding: 0;
        border: none;
        background: none;
        color: inherit;
        font: inherit;
        cursor: pointer;
    }

    .tag-promote:hover:not(:disabled) {
        color: var(--text-primary);
    }

    .tag-remove {
        display: inline-flex;
        align-items: center;
        padding: 0;
        border: none;
        background: none;
        color: var(--text-secondary);
        cursor: pointer;
    }

    .tag-remove:hover:not(:disabled) {
        color: var(--text-primary);
    }

    .tag-entry {
        position: relative;
        flex: 1 1 6ch;
        min-width: 6ch;
    }

    .tag-entry input {
        width: 100%;
        padding: 0;
        border: none;
        background: none;
        color: var(--text-primary);
        font-size: var(--font-sm);
        outline: none;
    }

    .tag-suggestions {
        position: absolute;
        top: calc(100% + var(--space-2xs));
        left: 0;
        z-index: var(--z-sort-menu);
        min-width: 160px;
        max-height: 240px;
        margin: 0;
        padding: var(--space-2xs);
        list-style: none;
        overflow-y: auto;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--bg-primary);
        box-shadow: var(--shadow-md);
    }

    .tag-suggestion {
        padding: var(--space-xs) var(--space-sm);
        border-radius: var(--radius-sm);
        color: var(--text-primary);
        font-size: var(--font-sm);
        cursor: pointer;
    }

    .tag-suggestion.active {
        background: var(--bg-tertiary);
    }

    .tag-input.disabled .tags {
        opacity: 0.6;
    }
</style>
