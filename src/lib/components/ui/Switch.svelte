<script lang="ts">
    /** Label-and-toggle row; the owner sets the palette through `--switch-*`. */
    interface Props {
        checked: boolean;
        label: string;
        description?: string;
        title?: string;
        disabled?: boolean;
        onchange: (checked: boolean) => void;
    }

    let { checked, label, description, title, disabled = false, onchange }: Props = $props();
</script>

<label class="switch-row" class:disabled {title}>
    <span class="switch-info">
        <span class="switch-label">{label}</span>
        {#if description}
            <span class="switch-desc">{description}</span>
        {/if}
    </span>
    <span class="switch">
        <input
            type="checkbox"
            {checked}
            {disabled}
            onchange={(event) => onchange(event.currentTarget.checked)}
        />
        <span class="switch-track"></span>
    </span>
</label>

<style>
    .switch-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
        cursor: pointer;
    }

    .switch-row.disabled {
        cursor: not-allowed;
        opacity: 0.5;
    }

    .switch-info {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        min-width: 0;
    }

    .switch-label {
        font-size: var(--switch-label-size, var(--font-lg));
        color: var(--switch-fg, var(--text-primary));
    }

    .switch-desc {
        font-size: var(--font-sm);
        color: var(--switch-fg-muted, var(--text-muted));
    }

    .switch {
        position: relative;
        width: 38px;
        height: 22px;
        flex-shrink: 0;
    }

    .switch input {
        position: absolute;
        opacity: 0;
        width: 0;
        height: 0;
    }

    .switch input:focus-visible + .switch-track {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
    }

    .switch-track {
        position: absolute;
        inset: 0;
        border-radius: var(--radius-pill);
        background: var(--switch-track, var(--bg-tertiary));
        transition: background-color var(--duration-slower);
    }

    /* An off toggle has no border: a --text-muted thumb gives over 3:1 against the track (WCAG
       1.4.11). While pressed it grows toward the side it will move to. */
    .switch-track::before {
        content: '';
        position: absolute;
        top: 3px;
        left: 3px;
        width: 16px;
        height: 16px;
        border-radius: var(--radius-pill);
        background: var(--switch-thumb, var(--text-muted));
        box-shadow: var(--shadow-sm);
        transition:
            left var(--duration-slower) cubic-bezier(0.34, 1.4, 0.64, 1),
            width var(--duration-slow),
            background-color var(--duration-slower);
    }

    .switch-row:active:not(.disabled) .switch-track::before {
        width: 21px;
    }

    .switch input:checked + .switch-track {
        background: var(--switch-track-on, var(--accent));
    }

    .switch input:checked + .switch-track::before {
        left: calc(100% - 19px);
        background: var(--switch-thumb-on, var(--accent-text));
    }

    .switch-row:active:not(.disabled) .switch input:checked + .switch-track::before {
        left: calc(100% - 24px);
    }
</style>
