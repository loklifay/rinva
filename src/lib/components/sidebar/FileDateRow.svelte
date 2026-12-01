<script lang="ts">
    import { Icon, IconButton } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import type { FileDateEditor } from '#lib/services/file-date-editor.svelte.js';

    /** The owner styles the row through `--file-date-*` on the `class` value. */
    interface Props {
        editor: FileDateEditor;
        label: string;
        display: { time: string; date: string };
        title?: string;
        class?: string;
    }

    let { editor, label, display, title, class: extraClass = '' }: Props = $props();
</script>

<div class="file-date-row {extraClass}">
    {#if editor.editing}
        <div class="edit-row" role="group" aria-label={label}>
            <input
                class="time-input underline-field"
                type="time"
                bind:value={editor.time}
                onkeydown={editor.keydown}
            />
            <input
                class="date-input underline-field"
                type="date"
                bind:value={editor.date}
                onkeydown={editor.keydown}
            />
            <IconButton size={28} class="save-btn" onclick={editor.save} title={$t('actions.save')}>
                <Icon name="check" size={14} />
            </IconButton>
        </div>
    {:else}
        <button
            class="editable"
            onclick={() => (editor.editing = true)}
            disabled={!editor.editable}
            {title}
        >
            <span class="label">{label}</span>
            <span class="display">
                <span class="time-value">{display.time}</span>
                <span class="separator">|</span>
                <span class="date-value">{display.date}</span>
            </span>
            <Icon name="edit" size={12} class="file-date-edit-icon" />
        </button>
    {/if}
</div>

<style>
    .editable {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: var(--space-2xs);
        background: none;
        border: none;
        color: var(--file-date-fg, var(--on-dark-strong));
        font-size: var(--font-lg);
        padding: var(--space-2xs) var(--space-xs);
        margin: calc(-1 * var(--space-2xs)) calc(-1 * var(--space-xs));
        border-radius: var(--radius-md);
        cursor: pointer;
        transition: background var(--duration-base);
        text-align: left;
        width: 100%;
        position: relative;
    }

    .editable:disabled {
        cursor: default;
    }

    .editable:hover:enabled {
        background: var(--on-dark-fill-hover);
    }

    .label {
        font-size: var(--font-xs);
        color: var(--file-date-muted, var(--on-dark-secondary));
        text-transform: uppercase;
        letter-spacing: 0.5px;
    }

    .display {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .time-value {
        font-weight: var(--weight-semibold);
        font-family: monospace;
    }

    .separator {
        color: var(--file-date-separator, var(--on-dark-idle));
        opacity: var(--file-date-separator-opacity, 1);
    }

    .date-value {
        color: var(--file-date-value, inherit);
    }

    .editable :global(.file-date-edit-icon) {
        position: absolute;
        right: 0.375rem;
        top: 50%;
        transform: translateY(-50%);
        flex-shrink: 0;
        opacity: 0;
        transition: opacity var(--duration-base);
        color: var(--file-date-muted, var(--on-dark-secondary));
    }

    .editable:hover:enabled :global(.file-date-edit-icon) {
        opacity: 0.7;
    }

    .edit-row {
        display: flex;
        gap: var(--space-xs);
        align-items: center;
        width: 100%;
    }

    /* The theme accent is invisible on the dark gallery preview, so focus uses text color. */
    .date-input,
    .time-input {
        --underline-focus: var(--file-date-fg, var(--on-dark-strong));

        padding: var(--space-xs) var(--space-2xs);
        font-size: var(--font-sm);
        color: var(--file-date-fg, var(--on-dark-strong));
        color-scheme: dark;
    }

    .date-input {
        flex: 1;
        min-width: 0;
    }

    .time-input {
        width: 80px;
    }

    .edit-row :global(.save-btn) {
        --icon-btn-fg: var(--on-dark-success);
        --icon-btn-fg-hover: var(--on-dark-success);
        --icon-btn-bg: var(--on-dark-success-fill);
        --icon-btn-bg-hover: var(--on-dark-success-fill-hover);

        flex-shrink: 0;
    }
</style>
