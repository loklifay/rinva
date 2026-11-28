<script lang="ts">
    /**
     * Arrows outside the input, for numbers with a unit. Pressing does not take focus from the
     * field, since arrows visible only on focus would vanish from under the cursor.
     */
    interface Props {
        onstep: (delta: 1 | -1) => void;
        increaseLabel: string;
        decreaseLabel: string;
    }

    let { onstep, increaseLabel, decreaseLabel }: Props = $props();
</script>

<span class="stepper">
    <button
        type="button"
        tabindex="-1"
        aria-label={increaseLabel}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => onstep(1)}
    >
        <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true">
            <path d="M2 5 5 2 8 5" />
        </svg>
    </button>
    <button
        type="button"
        tabindex="-1"
        aria-label={decreaseLabel}
        onmousedown={(event) => event.preventDefault()}
        onclick={() => onstep(-1)}
    >
        <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true">
            <path d="M2 1 5 4 8 1" />
        </svg>
    </button>
</span>

<style>
    .stepper {
        display: inline-flex;
        flex-direction: column;
        align-self: center;
        transition: opacity var(--duration-base);
    }

    button {
        display: grid;
        place-items: center;
        width: 14px;
        height: 10px;
        padding: 0;
        border: none;
        background: transparent;
        color: var(--stepper-fg, var(--text-muted));
        cursor: pointer;
        transition: color var(--duration-base);
    }

    button:hover {
        color: var(--stepper-fg-hover, var(--text-primary));
    }

    path {
        fill: none;
        stroke: currentColor;
        stroke-width: 1.6;
        stroke-linecap: round;
        stroke-linejoin: round;
    }
</style>
