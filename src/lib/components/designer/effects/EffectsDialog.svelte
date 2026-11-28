<script lang="ts">
    import type { Attachment } from 'svelte/attachments';
    import { Modal } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import { EFFECT_PRESETS, renderEffect, type EffectPreset } from './presets';

    interface Props {
        open: boolean;
        /** Flattened document fitted into a square of the given side; the source of all tiles. */
        source: (size: number) => ImageData | null;
        onapply: (preset: EffectPreset) => void;
        onclose: () => void;
    }

    let { open, source, onapply, onclose }: Props = $props();

    /** Tile side in CSS pixels. */
    const TILE = 110;

    /** Captured once per opening; every tile is rendered from it. */
    const thumbnail = $derived(
        open ? source(Math.round(TILE * Math.max(1, window.devicePixelRatio))) : null
    );

    function tile(preset: EffectPreset | null): Attachment<HTMLCanvasElement> {
        return (canvas) => {
            const image = thumbnail;
            const ctx = canvas.getContext('2d');
            if (!image || !ctx) return;
            canvas.width = image.width;
            canvas.height = image.height;
            const pixels = preset
                ? renderEffect(image.data, image.width, image.height, preset)
                : image.data;
            ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), image.width), 0, 0);
        };
    }
</script>

<Modal {open} title={$t('designer.effects.title')} icon="effects" {onclose}>
    <div class="grid" style:--tile="{TILE}px">
        <figure class="tile original">
            <canvas {@attach tile(null)}></canvas>
            <figcaption>{$t('designer.effects.original')}</figcaption>
        </figure>
        {#each EFFECT_PRESETS as preset (preset.id)}
            <button class="tile" onclick={() => onapply(preset)}>
                <canvas {@attach tile(preset)}></canvas>
                <span>{$t(`designer.effects.preset.${preset.id}`)}</span>
            </button>
        {/each}
    </div>
    <p class="hint">{$t('designer.effects.hint')}</p>
</Modal>

<style>
    .grid {
        display: grid;
        grid-template-columns: repeat(4, var(--tile));
        gap: var(--space-sm);
    }

    .tile {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-2xs);
        margin: 0;
        padding: var(--space-2xs);
        background: none;
        border: 1px solid transparent;
        border-radius: var(--radius-md);
        color: var(--text-primary);
        font-family: inherit;
        font-size: var(--font-sm);
    }

    button.tile {
        cursor: pointer;
        transition: border-color var(--duration-fast);
    }

    button.tile:hover {
        border-color: var(--accent);
    }

    button.tile:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
    }

    .original {
        border-color: var(--border);
    }

    canvas {
        width: calc(var(--tile) - 2 * var(--space-2xs));
        aspect-ratio: 1;
        border-radius: var(--radius-sm);
        background: var(--bg-tertiary);
    }

    figcaption {
        color: var(--text-secondary);
    }

    .hint {
        margin: var(--space-sm) 0 0;
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }
</style>
