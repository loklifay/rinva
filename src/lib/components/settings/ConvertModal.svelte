<script lang="ts">
    import { untrack } from 'svelte';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { besideCurrentImage } from '#lib/services/file-actions.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { Modal, Button, Slider, ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import DimensionFields from './DimensionFields.svelte';
    import CodecFields from './CodecFields.svelte';
    import {
        OUTPUT_FORMATS,
        codecOptions,
        initialFormat,
        frameChoice,
        isFormatAvailable,
        type OutputFormat
    } from './convertFormats.js';
    import {
        convertImage,
        getConvertSource,
        getFramePreview,
        traceToSvg,
        getSvgInfo,
        pagedFrameCount,
        type FrameInfo
    } from '#lib/services/tauri/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { errorText, isCancelled } from '#lib/errors.js';
    import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
    import {
        chooseSaveTarget,
        writeResolvingConflict
    } from '#lib/services/file-transfer.svelte.js';
    import { HexDraft } from '#lib/components/ui/hexDraft.svelte.js';
    import { splitExtension } from '#lib/paths.js';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    const SVG_EXPORT_MAX_SIDE = 10000;

    let selectedFormat = $state<OutputFormat>('png');
    let jpegQuality = $state(95);
    let webpQuality = $state(80);
    let pngCompression = $state(6);
    /** These colors go into the written file, not the UI, so they ignore the theme. */
    const BACKGROUND_PRESETS: { value: string; labelKey: string }[] = [
        { value: '#FFFFFF', labelKey: 'convert.colorWhite' },
        { value: '#000000', labelKey: 'convert.colorBlack' },
        { value: '#808080', labelKey: 'convert.colorGray' }
    ];

    let backgroundColor = $state(BACKGROUND_PRESETS[0].value);
    const backgroundHex = new HexDraft(
        () => backgroundColor,
        (color) => (backgroundColor = color),
        { short: false }
    );
    let loading = $state(false);
    /** Running backend job; tracing and conversion are cancelled the same way. */
    let runningRequestId = $state<number | null>(null);
    let runningIsTrace = $state(false);
    let error = $state('');

    let sourceFormat = $state('');
    /** Judged from the header of the whole file. A preview refines it for the shown frame. */
    let sourceHasAlpha = $state(false);

    let frameInfo = $state<FrameInfo | null>(null);
    let selectedFrame = $state(0);
    let keepAllFrames = $state(true);
    let framePreview = $state('');
    let previewedFrame = $state<{ frame: number; transparent: boolean } | null>(null);
    let loadingFramePreview = $state(false);
    /** The preview request in flight, cancelled when a newer frame or a closed selector replaces it. */
    let framePreviewRequest: number | null = null;
    /** Source info arriving after the window was reopened belongs to the previous file. */
    let sourceInfoToken = 0;

    let isSourceSvg = $state(false);
    let svgOriginalWidth = $state(0);
    let svgOriginalHeight = $state(0);
    let svgExportWidth = $state(1024);
    let svgExportHeight = $state(1024);
    let svgMaintainAspect = $state(true);
    let svgAspectRatio = $state(1);

    let traceColorMode = $state<'color' | 'binary'>('color');
    let traceFilterSpeckle = $state(4);

    let showSvgExportOptions = $derived(isSourceSvg && selectedFormat !== 'svg');

    let showSvgTraceOptions = $derived(!isSourceSvg && selectedFormat === 'svg');

    let pagedFrames = $derived(frameInfo ? pagedFrameCount(frameInfo) : 1);

    let frames = $derived(frameChoice(sourceFormat, selectedFormat, pagedFrames, keepAllFrames));

    let showFrameSelector = $derived(frames.showsFrameSelector);

    let hasTransparency = $derived(
        showFrameSelector && previewedFrame?.frame === selectedFrame
            ? previewedFrame.transparent
            : sourceHasAlpha
    );

    let needsBackgroundColor = $derived(
        hasTransparency &&
            !OUTPUT_FORMATS.find((f) => f.value === selectedFormat)?.supportsTransparency
    );

    let frameLabel = $derived(
        frameInfo?.kind === 'pages' ? $t('frames.pages') : $t('frames.frames')
    );

    /** Frames are decoded only for a visible selector. */
    let previewPath = $derived(
        open && showFrameSelector ? (galleryStore.currentImage?.path ?? null) : null
    );

    $effect(() => {
        if (open) {
            const currentImage = galleryStore.currentImage;
            if (currentImage) {
                const ext = splitExtension(currentImage.name).extension.toLowerCase();
                sourceFormat = ext;
                isSourceSvg = ext === 'svg';
                sourceHasAlpha = false;
                framePreview = '';
                previewedFrame = null;
                loadingFramePreview = false;

                jpegQuality = settingsStore.state.convert.jpegQuality;
                webpQuality = settingsStore.state.convert.webpQuality;
                pngCompression = settingsStore.state.convert.pngCompression;
                backgroundColor = settingsStore.state.convert.defaultBackgroundColor;
                svgExportWidth = settingsStore.state.convert.svgExportWidth;
                svgExportHeight = settingsStore.state.convert.svgExportHeight;
                svgMaintainAspect = settingsStore.state.convert.svgMaintainAspect;

                selectedFormat = initialFormat(settingsStore.state.convert.lastFormat, isSourceSvg);

                error = '';
                frameInfo = null;

                const token = ++sourceInfoToken;
                loadConvertSource(currentImage.path, token);

                if (isSourceSvg) {
                    loadSvgInfo(currentImage.path, token);
                }
            }
        }
    });

    async function loadConvertSource(path: string, token: number) {
        try {
            const source = await getConvertSource(path);
            if (token !== sourceInfoToken) return;
            frameInfo = source;
            sourceHasAlpha = source.hasAlpha;
            selectedFrame = 0;
        } catch (e) {
            if (token !== sourceInfoToken) return;
            console.error('Failed to load frame info:', e);
            toast.warning($t('toast.frameInfoFailed'));
            frameInfo = null;
            sourceHasAlpha = true;
        }
    }

    async function loadFramePreview(path: string, frame: number) {
        const requestId = nextBatchId();
        framePreviewRequest = requestId;
        loadingFramePreview = true;
        try {
            const preview = await getFramePreview(requestId, path, frame, 200);
            if (requestId !== framePreviewRequest) return;
            framePreview = preview.dataUrl;
            previewedFrame = { frame, transparent: preview.transparent };
        } catch (e) {
            if (requestId !== framePreviewRequest) return;
            console.error('Failed to load frame preview:', e);
            toast.warning($t('toast.framePreviewFailed'));
            framePreview = '';
        } finally {
            if (requestId === framePreviewRequest) {
                framePreviewRequest = null;
                loadingFramePreview = false;
            }
        }
    }

    function abandonFramePreview() {
        if (framePreviewRequest !== null) cancelBatch(framePreviewRequest);
        framePreviewRequest = null;
    }

    async function loadSvgInfo(path: string, token: number) {
        try {
            const [width, height] = await getSvgInfo(path);
            if (token !== sourceInfoToken) return;
            svgOriginalWidth = width;
            svgOriginalHeight = height;
            svgAspectRatio = width / height;
            svgExportWidth = width;
            svgExportHeight = height;
        } catch (e) {
            if (token !== sourceInfoToken) return;
            console.error('Failed to load SVG info:', e);
            toast.warning($t('toast.svgInfoFailed'));
            svgOriginalWidth = 1024;
            svgOriginalHeight = 1024;
            svgAspectRatio = 1;
        }
    }

    $effect(() => {
        const path = previewPath;
        const frame = selectedFrame;
        if (path === null) return;
        // The first preview goes at once, later ones wait for the slider to settle.
        const delay = untrack(() => framePreview) ? 180 : 0;
        const timer = setTimeout(() => loadFramePreview(path, frame), delay);
        return () => {
            clearTimeout(timer);
            abandonFramePreview();
        };
    });

    function setSvgWidth(value: number) {
        svgExportWidth = value || 1;
        if (svgMaintainAspect && svgExportWidth > 0) {
            svgExportHeight = Math.round(svgExportWidth / svgAspectRatio);
        }
    }

    function setSvgHeight(value: number) {
        svgExportHeight = value || 1;
        if (svgMaintainAspect && svgExportHeight > 0) {
            svgExportWidth = Math.round(svgExportHeight * svgAspectRatio);
        }
    }

    /** Fields are read before the first await; the window stays live under the save dialog. */
    async function handleConvert() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;

        const format = selectedFormat;
        const trace = format === 'svg' && !isSourceSvg;
        const codec = codecOptions(format, { jpegQuality, webpQuality, pngCompression });
        const background = needsBackgroundColor ? backgroundColor : undefined;
        const frame = showFrameSelector ? selectedFrame : undefined;
        const svgSize = showSvgExportOptions
            ? { width: svgExportWidth, height: svgExportHeight, maintainAspect: svgMaintainAspect }
            : undefined;
        const traceOptions = { colorMode: traceColorMode, filterSpeckle: traceFilterSpeckle };

        loading = true;
        error = '';

        try {
            const { stem } = splitExtension(currentImage.name);

            const destination = await chooseSaveTarget({
                defaultPath: besideCurrentImage(`${stem}.${format}`),
                filters: [{ name: getFormatName(format), extensions: [format] }]
            });

            if (destination) {
                const requestId = nextBatchId();
                runningRequestId = requestId;
                runningIsTrace = trace;
                let keptEveryFrame = false;
                const converted = await writeResolvingConflict(
                    currentImage.path,
                    destination,
                    (target, existing) =>
                        trace
                            ? traceToSvg(requestId, {
                                  sourcePath: currentImage.path,
                                  destPath: target,
                                  existing,
                                  ...traceOptions
                              })
                            : convertImage(requestId, {
                                  sourcePath: currentImage.path,
                                  destPath: target,
                                  existing,
                                  format,
                                  ...codec,
                                  backgroundColor: background,
                                  frame,
                                  svgWidth: svgSize?.width,
                                  svgHeight: svgSize?.height
                              }).then((result) => {
                                  keptEveryFrame = result.keptEveryFrame;
                              })
                );
                if (!converted) return;

                settingsStore.updateConvert({
                    lastFormat: format,
                    ...(background !== undefined && { defaultBackgroundColor: background }),
                    ...(svgSize && { svgMaintainAspect: svgSize.maintainAspect })
                });
                if (format === 'jpg' && codec.quality !== undefined)
                    settingsStore.setConvertJpegQuality(codec.quality);
                if (format === 'webp' && codec.quality !== undefined)
                    settingsStore.setConvertWebpQuality(codec.quality);
                if (codec.pngCompression !== undefined)
                    settingsStore.setConvertPngCompression(codec.pngCompression);
                if (svgSize) settingsStore.setConvertSvgExportSize(svgSize.width, svgSize.height);

                open = false;
                toast.success(
                    keptEveryFrame ? $t('toast.convertKeptEveryFrame') : $t('toast.imageConverted')
                );
            }
        } catch (e) {
            if (!isCancelled(e)) error = errorText(e);
        } finally {
            loading = false;
            runningRequestId = null;
        }
    }

    function getFormatName(format: OutputFormat): string {
        const names: Record<OutputFormat, string> = {
            png: 'PNG Image',
            jpg: 'JPEG Image',
            webp: 'WebP Image',
            gif: 'GIF Image',
            bmp: 'Bitmap Image',
            ico: 'Icon File',
            tiff: 'TIFF Image',
            svg: 'SVG Vector'
        };
        return names[format];
    }
</script>

<Modal
    bind:open
    title={$t('convert.title')}
    icon="convert"
    busy={loading}
    busyLabel={$t('convert.converting')}
>
    {#snippet busyAction()}
        {#if runningRequestId !== null}
            <Button icon="stop" onclick={() => cancelBatch(runningRequestId ?? 0)}>
                {runningIsTrace ? $t('convert.stopTracing') : $t('convert.stopConverting')}
            </Button>
        {/if}
    {/snippet}

    <div class="convert-container">
        {#if error}
            <div class="error-message">{error}</div>
        {/if}

        <div class="section">
            <span class="modal-caption">{$t('convert.outputFormat')}</span>
            <ToggleGroup
                value={selectedFormat}
                onchange={(format) => (selectedFormat = format)}
                label={$t('convert.outputFormat')}
                fill
            >
                {#each OUTPUT_FORMATS as format (format.value)}
                    <ToggleOption
                        value={format.value}
                        disabled={!isFormatAvailable(format.value, isSourceSvg)}
                    >
                        {format.label}
                    </ToggleOption>
                {/each}
            </ToggleGroup>
        </div>

        {#if frames.showsKeepAllToggle}
            {@const pages = frameInfo?.kind === 'pages'}
            <div class="section">
                <label class="animated-toggle">
                    <input type="checkbox" bind:checked={keepAllFrames} />
                    <span>
                        {pages ? $t('convert.keepAllPages') : $t('convert.keepAllFrames')}
                    </span>
                </label>
                {#if frames.overwriteKeepsFrames}
                    <p class="background-hint">
                        {pages
                            ? $t('convert.overwriteKeepsPages')
                            : $t('convert.overwriteKeepsFrames')}
                    </p>
                {/if}
            </div>
        {/if}

        {#if showFrameSelector}
            <div class="section">
                <span class="modal-caption">{$t('convert.selectFrame')}</span>
                <div class="frame-section">
                    <div class="frame-preview">
                        {#if loadingFramePreview}
                            <div class="frame-preview-loading">{$t('app.loading')}</div>
                        {:else if framePreview}
                            <img src={framePreview} alt="{frameLabel} {selectedFrame + 1}" />
                        {/if}
                    </div>
                    <div class="frame-controls">
                        <Slider
                            bind:value={selectedFrame}
                            min={0}
                            max={pagedFrames - 1}
                            label={$t('convert.selectFrame')}
                            showLabel={false}
                            showValue={false}
                        />
                        <span class="frame-info">
                            {frameLabel}
                            {selectedFrame + 1} / {pagedFrames}
                        </span>
                    </div>
                </div>
            </div>
        {/if}

        {#if showSvgExportOptions}
            <div class="section">
                <span class="modal-caption">{$t('convert.exportResolution')}</span>
                <div class="svg-export-section">
                    <DimensionFields
                        width={svgExportWidth}
                        height={svgExportHeight}
                        linked={svgMaintainAspect}
                        max={SVG_EXPORT_MAX_SIDE}
                        onwidth={setSvgWidth}
                        onheight={setSvgHeight}
                        onlink={(linked) => (svgMaintainAspect = linked)}
                    />
                    <div class="original-size">
                        <span class="modal-caption">{$t('resize.original')}</span>
                        {svgOriginalWidth} × {svgOriginalHeight} px
                    </div>
                </div>
            </div>
        {/if}

        {#if showSvgTraceOptions}
            <div class="section">
                <span class="modal-caption">{$t('convert.traceOptions')}</span>
                <div class="trace-section">
                    <div class="trace-option">
                        <span class="option-label">{$t('convert.colorMode')}</span>
                        <div class="toggle-buttons">
                            <ToggleGroup
                                value={traceColorMode}
                                onchange={(mode) => (traceColorMode = mode)}
                                label={$t('convert.colorMode')}
                                variant="plain"
                            >
                                <ToggleOption value="color">
                                    {$t('convert.colorModeColor')}
                                </ToggleOption>
                                <ToggleOption value="binary">
                                    {$t('convert.colorModeBinary')}
                                </ToggleOption>
                            </ToggleGroup>
                        </div>
                    </div>
                    <div class="trace-option">
                        <span class="option-label">{$t('convert.filterSpeckle')}</span>
                        <Slider
                            bind:value={traceFilterSpeckle}
                            min={0}
                            max={16}
                            label={$t('convert.filterSpeckle')}
                            showLabel={false}
                            layout="inline"
                        />
                    </div>
                    <p class="trace-hint">{$t('convert.traceHint')}</p>
                </div>
            </div>
        {/if}

        <CodecFields
            format={selectedFormat}
            bind:jpegQuality
            bind:webpQuality
            bind:pngCompression
        />

        {#if needsBackgroundColor}
            <div class="section">
                <span class="modal-caption">{$t('convert.backgroundColor')}</span>
                <p class="background-hint">{$t('convert.backgroundHint')}</p>
                <div class="color-picker-row">
                    <input
                        type="color"
                        aria-label={$t('convert.backgroundColor')}
                        bind:value={backgroundColor}
                        class="color-input"
                    />
                    <input
                        type="text"
                        aria-label={$t('convert.backgroundColor')}
                        value={backgroundHex.shown}
                        oninput={(event) => backgroundHex.input(event.currentTarget.value)}
                        onblur={() => backgroundHex.blur()}
                        class="color-text modal-underline"
                        placeholder={BACKGROUND_PRESETS[0].value}
                    />
                    <div class="color-presets">
                        {#each BACKGROUND_PRESETS as preset (preset.value)}
                            <button
                                class="preset-btn"
                                style:background={preset.value}
                                onclick={() => (backgroundColor = preset.value)}
                                title={$t(preset.labelKey)}
                            ></button>
                        {/each}
                    </div>
                </div>
            </div>
        {/if}

        <div class="source-info">
            <span class="modal-caption">{$t('convert.sourceFormat')}</span>
            <span class="format-route">
                <span class="format-tag">{sourceFormat.toUpperCase()}</span>
                <svg
                    class="route-arrow"
                    width="16"
                    height="10"
                    viewBox="0 0 16 10"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                >
                    <path d="M1 5h13M10 1l4 4-4 4" />
                </svg>
                <span class="format-tag target">{selectedFormat.toUpperCase()}</span>
            </span>
            {#if imageStore.state.width && imageStore.state.height}
                <span class="source-size">
                    {imageStore.state.width} × {imageStore.state.height}
                </span>
            {/if}
        </div>
    </div>

    {#snippet footer()}
        <Button icon="close" onclick={() => (open = false)} disabled={loading}>
            {$t('common.cancel')}
        </Button>
        <Button variant="primary" icon="convert" onclick={handleConvert} disabled={loading}>
            {loading ? $t('app.loading') : $t('convert.convert')}
        </Button>
    {/snippet}
</Modal>

<style>
    .convert-container {
        width: 460px;
        display: flex;
        flex-direction: column;
        gap: var(--space-xl);
        color: var(--text-primary);

        /* Hover on the `plain` variant is unreadable without a backing. */
        --toggle-bg-hover: var(--modal-well);
        --slider-value-width: 3rem;
    }

    .error-message {
        padding: var(--space-sm) var(--space-md);
        background: color-mix(in srgb, var(--danger) 12%, transparent);
        border-radius: var(--radius-lg);
        color: var(--danger);
        font-size: var(--font-md);
    }

    .section {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .frame-section {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        align-items: center;
    }

    .animated-toggle {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        cursor: pointer;
        font-size: var(--font-lg);
    }

    .frame-preview {
        width: 180px;
        height: 180px;
        background: var(--modal-well);
        border-radius: var(--radius-lg);
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
    }

    .frame-preview img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
    }

    .frame-preview-loading {
        color: var(--text-secondary);
        font-size: var(--font-md);
    }

    .frame-controls {
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        align-items: center;
    }

    .frame-controls > :global(.slider-container) {
        width: 100%;
    }

    .frame-info {
        font-size: var(--font-md);
        color: var(--text-secondary);
        font-variant-numeric: tabular-nums;
    }

    .svg-export-section {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .original-size {
        display: flex;
        align-items: baseline;
        justify-content: center;
        gap: var(--space-sm);
        font-size: var(--font-md);
        color: var(--text-muted);
        font-variant-numeric: tabular-nums;
    }

    .trace-section {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .trace-option {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .option-label {
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .toggle-buttons {
        display: flex;
        gap: var(--space-sm);
    }

    .toggle-buttons :global(.toggle-option) {
        flex: 1;
    }

    .trace-hint,
    .background-hint {
        font-size: var(--font-sm);
        color: var(--text-muted);
        margin: 0;
        line-height: 1.4;
    }

    .color-picker-row {
        display: flex;
        align-items: center;
        gap: var(--space-md);
    }

    .color-input {
        width: 32px;
        height: 32px;
        flex-shrink: 0;
        padding: 0;
        border: none;
        border-radius: var(--radius-round);
        background: transparent;
        cursor: pointer;
        overflow: hidden;
    }

    .color-input::-webkit-color-swatch-wrapper {
        padding: 0;
    }

    .color-input::-webkit-color-swatch {
        border: none;
        border-radius: var(--radius-round);
    }

    .color-text {
        flex: 1;
        min-width: 0;
        padding: var(--space-2xs) 0;
        color: var(--text-primary);
        font-size: var(--font-lg);
        font-family: monospace;
        text-transform: uppercase;
    }

    .color-presets {
        display: flex;
        gap: var(--space-xs);
    }

    /* The fill comes from BACKGROUND_PRESETS; the ring keeps a black swatch visible on black. */
    .preset-btn {
        width: 22px;
        height: 22px;
        border: none;
        border-radius: var(--radius-round);
        box-shadow: 0 0 0 1px var(--modal-divider);
        cursor: pointer;
        transition: transform var(--duration-base);
    }

    .preset-btn:hover {
        transform: scale(1.12);
    }

    .source-info {
        display: flex;
        align-items: center;
        gap: var(--space-md);
        padding-top: var(--space-md);
        border-top: 1px solid var(--modal-divider);
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .format-route {
        display: inline-flex;
        align-items: center;
        gap: var(--space-xs);
    }

    .format-tag {
        padding: var(--space-3xs) var(--space-xs);
        border-radius: var(--radius-sm);
        background: var(--modal-well);
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        letter-spacing: 0.04em;
    }

    .format-tag.target {
        background: color-mix(in srgb, var(--accent) 14%, transparent);
        color: var(--text-primary);
    }

    .route-arrow {
        color: var(--text-muted);
    }

    .source-size {
        margin-left: auto;
        color: var(--text-muted);
        font-variant-numeric: tabular-nums;
    }
</style>
