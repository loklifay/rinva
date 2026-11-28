<script lang="ts">
    interface Props {
        value: number;
        max: number;
        labelledby?: string;
        /** For the dark overlay of a busy window; colors ignore the theme. */
        onDark?: boolean;
    }

    let { value, max, labelledby, onDark = false }: Props = $props();

    const fraction = $derived(max > 0 ? Math.max(0, Math.min(1, value / max)) : 0);
</script>

<div
    class="progress"
    class:on-dark={onDark}
    role="progressbar"
    aria-valuemin={0}
    aria-valuemax={max}
    aria-valuenow={Math.round(value)}
    aria-labelledby={labelledby}
>
    <div class="progress-fill" style:width="{fraction * 100}%"></div>
</div>

<style>
    .progress {
        height: 4px;
        background: var(--modal-well);
        border-radius: var(--radius-xs);
        overflow: hidden;
    }

    .progress-fill {
        height: 100%;
        background: var(--accent);
        transition: width var(--duration-slow);
    }

    .progress.on-dark {
        background: var(--on-dark-track);
        border-radius: var(--radius-round);
    }

    .on-dark .progress-fill {
        background: var(--on-dark-progress);
        transition: width var(--duration-fast) linear;
    }
</style>
