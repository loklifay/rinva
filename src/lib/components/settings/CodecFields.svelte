<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { Slider } from '#lib/components/ui/index.js';
    import { PNG_COMPRESSION_RANGE, QUALITY_RANGE, type OutputFormat } from './convertFormats.js';

    interface Props {
        format: OutputFormat;
        jpegQuality: number;
        webpQuality: number;
        pngCompression: number;
    }

    let {
        format,
        jpegQuality = $bindable(),
        webpQuality = $bindable(),
        pngCompression = $bindable()
    }: Props = $props();
</script>

{#if format === 'jpg'}
    <div class="section">
        <span class="modal-caption">{$t('convert.jpegQuality')}</span>
        <Slider
            bind:value={jpegQuality}
            min={QUALITY_RANGE.min}
            max={QUALITY_RANGE.max}
            label={$t('convert.jpegQuality')}
            showLabel={false}
            layout="inline"
            format={(value) => `${value}%`}
        />
    </div>
{:else if format === 'webp'}
    <div class="section">
        <span class="modal-caption">{$t('convert.webpQuality')}</span>
        <Slider
            bind:value={webpQuality}
            min={QUALITY_RANGE.min}
            max={QUALITY_RANGE.max}
            label={$t('convert.webpQuality')}
            showLabel={false}
            layout="inline"
            format={(value) => `${value}%`}
        />
    </div>
{:else if format === 'png'}
    <div class="section">
        <span class="modal-caption">{$t('convert.pngCompression')}</span>
        <Slider
            bind:value={pngCompression}
            min={PNG_COMPRESSION_RANGE.min}
            max={PNG_COMPRESSION_RANGE.max}
            label={$t('convert.pngCompression')}
            showLabel={false}
            layout="inline"
        />
        <p class="hint">{$t('convert.pngCompressionHint')}</p>
    </div>
{/if}

<style>
    .section {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .hint {
        font-size: var(--font-sm);
        color: var(--text-muted);
        margin: 0;
        line-height: 1.4;
    }
</style>
