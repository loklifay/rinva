<script lang="ts">
    import { onDestroy, untrack } from 'svelte';
    import Button from '#lib/components/ui/Button.svelte';
    import IconButton from '#lib/components/ui/IconButton.svelte';
    import Modal from '#lib/components/ui/Modal.svelte';
    import Select from '#lib/components/ui/Select.svelte';
    import { t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import {
        generateThumbnail,
        getPrinterDpi,
        getPrinters,
        previewPrintPage,
        printImages
    } from '#lib/services/tauri/index.js';
    import type {
        PaperSize,
        PrintCaption,
        PrinterDpi,
        PrinterInfo,
        PrintItem,
        PrintLayout,
        PrintPreviewCell,
        PrintSettings
    } from '#lib/services/tauri/fileService.js';
    import { discardThumbUrl } from '#lib/services/thumbnail-cache.js';
    import { errorText, isFileOutdated } from '#lib/errors.js';

    interface Props {
        open?: boolean;
        items: PrintItem[];
        /** Frame shown by the viewer, used as the preview of a single image. */
        previewData?: string | null;
        /** Dimensions of the shown frame; they pick the sheet orientation. */
        imageWidth?: number;
        imageHeight?: number;
    }

    let {
        open = $bindable(false),
        items,
        previewData = null,
        imageWidth = 0,
        imageHeight = 0
    }: Props = $props();

    let printers = $state<PrinterInfo[]>([]);
    let loadingPrinters = $state(false);
    let printing = $state(false);

    let selectedPrinter = $state('');
    let copies = $state(1);
    let orientation = $state<'portrait' | 'landscape'>('portrait');
    let scaleMode = $state('fit');
    let customScale = $state(100);
    let centerOnPage = $state(true);
    let grayscale = $state(false);
    let marginTop = $state(10);
    let marginBottom = $state(10);
    let marginLeft = $state(10);
    let marginRight = $state(10);
    let paperSize = $state('A4');
    let rows = $state(1);
    let columns = $state(1);
    let gap = $state(4);
    let autoRotate = $state(true);
    let caption = $state<PrintCaption>('none');

    let shownPage = $state<PrintPreviewCell[]>([]);
    let pageCount = $state(0);
    let pageIndex = $state(0);
    let previewError = $state<string | null>(null);
    let thumbs = $state<Record<string, string>>({});
    /** Thumbnails requested for the shown sheet, so an edit does not request one twice. */
    let requestedThumbs: Record<string, true> = {};
    let destroyed = false;

    const PAPER_SIZES: Record<string, { w: number; h: number }> = {
        A4: { w: 210, h: 297 },
        A3: { w: 297, h: 420 },
        A5: { w: 148, h: 210 },
        Letter: { w: 216, h: 279 },
        Legal: { w: 216, h: 356 },
        '10x15': { w: 100, h: 150 }
    };

    /**
     * Grids for a portrait sheet, labelled "columns x rows" as seen on the sheet: "2x3" is six
     * images in three rows of two. In landscape, rows and columns swap automatically.
     */
    const GRID_PRESETS = [
        { rows: 1, columns: 1 },
        { rows: 2, columns: 1 },
        { rows: 2, columns: 2 },
        { rows: 3, columns: 2 },
        { rows: 3, columns: 3 },
        { rows: 5, columns: 4 }
    ];
    const CONTACT_SHEET = '5x4';
    const CUSTOM_LAYOUT = 'custom';

    let layoutChoice = $state('1x1');

    const layoutOptions = $derived([
        ...GRID_PRESETS.map((preset) => {
            const value = `${preset.rows}x${preset.columns}`;
            const size = `${preset.columns}×${preset.rows}`;
            return {
                value,
                label: value === CONTACT_SHEET ? `${size} — ${$t('print.contactSheet')}` : size
            };
        }),
        { value: CUSTOM_LAYOUT, label: $t('print.layoutCustom') }
    ]);

    function chooseLayout(value: string) {
        layoutChoice = value;
        const preset = GRID_PRESETS.find((p) => `${p.rows}x${p.columns}` === value);
        if (preset) {
            rows = preset.rows;
            columns = preset.columns;
        }
    }

    const printerOptions = $derived(
        printers.map((printer) => ({
            value: printer.name,
            label: `${printer.name}${printer.isDefault ? ' *' : ''}${
                printer.isOnline ? '' : ` (${$t('print.offline')})`
            }`
        }))
    );

    const paperOptions = Object.keys(PAPER_SIZES).map((size) => ({ value: size, label: size }));

    /** In a grid an image cannot exceed its cell, which leaves two modes. */
    const multiCell = $derived(rows * columns > 1);
    const effectiveScale = $derived(multiCell && scaleMode !== 'fill' ? 'fit' : scaleMode);

    const scaleOptions = $derived([
        { value: 'fit', label: $t('print.fit') },
        { value: 'fill', label: $t('print.fill') },
        ...(multiCell
            ? []
            : [
                  { value: 'actual', label: $t('print.actual') },
                  { value: 'custom', label: $t('print.custom') }
              ])
    ]);

    const captionOptions = $derived([
        { value: 'none', label: $t('print.captionNone') },
        { value: 'fileName', label: $t('print.captionFileName') },
        { value: 'dateTaken', label: $t('print.captionDateTaken') }
    ]);

    $effect(() => {
        if (open) {
            loadPrinters();
            orientation = items.length === 1 && imageWidth > imageHeight ? 'landscape' : 'portrait';
        }
    });

    /** Only the reply for the latest opening counts. */
    let printersRequest = 0;

    async function loadPrinters() {
        const request = ++printersRequest;
        loadingPrinters = true;
        printers = [];
        selectedPrinter = '';
        try {
            const found = await getPrinters();
            if (request !== printersRequest) return;
            printers = found;
            selectedPrinter = (found.find((p) => p.isDefault) ?? found[0])?.name ?? '';
        } catch (e) {
            if (request !== printersRequest) return;
            toast.error(`${$t('print.error')}: ${errorText(e)}`);
        } finally {
            if (request === printersRequest) loadingPrinters = false;
        }
    }

    const layout: PrintLayout = $derived({
        copies,
        orientation,
        scaleMode: effectiveScale,
        customScale,
        centerOnPage,
        margins: {
            top: marginTop,
            bottom: marginBottom,
            left: marginLeft,
            right: marginRight
        },
        rows,
        columns,
        gap,
        autoRotate,
        caption
    });

    function currentSettings(): PrintSettings {
        return { ...layout, printerName: selectedPrinter, paperSize, grayscale };
    }

    const paper = $derived.by(() => {
        const size = PAPER_SIZES[paperSize] || PAPER_SIZES['A4'];
        return orientation === 'landscape'
            ? { width: size.h, height: size.w }
            : { width: size.w, height: size.h };
    });

    /** Last resolution a printer answered with, and the printer and sheet it answered for. */
    let answeredDpi = $state.raw<{
        printer: string;
        orientation: string;
        width: number;
        height: number;
        dpi: PrinterDpi;
    } | null>(null);
    let dpiRequest = 0;

    const printerDpi = $derived(
        answeredDpi?.printer === selectedPrinter &&
            answeredDpi.orientation === orientation &&
            answeredDpi.width === paper.width &&
            answeredDpi.height === paper.height
            ? answeredDpi.dpi
            : null
    );

    /** Only these modes size the image by printer dots, and a remote printer answers slowly. */
    const sizedByDots = $derived(effectiveScale === 'actual' || effectiveScale === 'custom');

    $effect(() => {
        const request = ++dpiRequest;
        if (!open || !sizedByDots || !selectedPrinter) return;
        const { width, height } = paper;
        const sheet = { printer: selectedPrinter, orientation, width, height };
        getPrinterDpi(sheet.printer, sheet.orientation, width, height).then(
            (dpi) => {
                if (request !== dpiRequest) return;
                if (dpi.x === printerDpi?.x && dpi.y === printerDpi.y) return;
                answeredDpi = { ...sheet, dpi };
            },
            (e: unknown) => console.error('Printer resolution is unknown:', e)
        );
    });

    interface PreviewRequest {
        items: PrintItem[];
        layout: PrintLayout;
        paper: { width: number; height: number };
        page: number;
        dpi: PrinterDpi | null;
    }

    /**
     * Last accepted request, compared by reference: `layout` and `paper` are derived and change
     * only with their fields. A response whose page index was clamped to the last sheet is stored
     * here too, or the updated `pageIndex` would request the same sheet again.
     */
    let latestPreview: PreviewRequest | null = null;
    /** At most one request in flight, so a series of edits does not read sheet images at once. */
    let queuedPreview: PreviewRequest | null = null;
    let previewInFlight = false;

    function samePreview(left: PreviewRequest, right: PreviewRequest): boolean {
        return (
            left.items === right.items &&
            left.layout === right.layout &&
            left.paper === right.paper &&
            left.page === right.page &&
            left.dpi === right.dpi
        );
    }

    function requestPreview(request: PreviewRequest) {
        if (latestPreview && samePreview(latestPreview, request)) return;
        latestPreview = request;
        queuedPreview = request;
        if (!previewInFlight) void runPreviews();
    }

    async function runPreviews() {
        previewInFlight = true;
        while (queuedPreview && !destroyed) {
            const request = queuedPreview;
            queuedPreview = null;
            try {
                const result = await previewPrintPage(
                    request.items,
                    request.layout,
                    request.paper.width,
                    request.paper.height,
                    request.page,
                    request.dpi
                );
                if (queuedPreview || destroyed) continue;
                latestPreview = { ...request, page: result.page };
                shownPage = result.cells;
                pageCount = result.pageCount;
                pageIndex = result.page;
                previewError = null;
            } catch (e) {
                if (queuedPreview || destroyed) continue;
                shownPage = [];
                pageCount = 0;
                previewError = errorText(e);
            }
        }
        previewInFlight = false;
    }

    /** The Rust side computes the layout with the same code as printing. */
    $effect(() => {
        if (!open) return;
        const dpi = sizedByDots ? printerDpi : null;
        requestPreview({ items, layout, paper, page: pageIndex, dpi });
    });

    /**
     * Images whose thumbnails are kept: those of the shown sheet while the dialog is open. The
     * dialog stays mounted after closing, so a closed one keeps none.
     */
    const sheetPaths: string[] = $derived.by(() => {
        if (!open || (items.length === 1 && previewData)) return [];
        return shownPage.flatMap((cell) => {
            const path = items[cell.item]?.path;
            return path ? [path] : [];
        });
    });

    $effect(() => {
        const wanted = sheetPaths;
        untrack(() => {
            const entries = Object.entries(thumbs);
            const dropped = entries.filter(([path]) => !wanted.includes(path));
            if (dropped.length > 0) {
                for (const [, url] of dropped) discardThumbUrl(url);
                thumbs = Object.fromEntries(entries.filter(([path]) => wanted.includes(path)));
            }
            requestedThumbs = Object.fromEntries(
                Object.entries(requestedThumbs).filter(([path]) => wanted.includes(path))
            );
            for (const path of wanted) {
                if (!requestedThumbs[path] && !thumbs[path]) requestThumb(path);
            }
        });
    });

    /** A reply for an image that left the sheet, or a second reply for one, is released at once. */
    function requestThumb(path: string) {
        requestedThumbs[path] = true;
        generateThumbnail(path, 512, 512)
            .then((result) => {
                if (destroyed || !result.data || thumbs[path] || !sheetPaths.includes(path)) {
                    discardThumbUrl(result.data);
                    return;
                }
                thumbs = { ...thumbs, [path]: result.data };
            })
            .catch(() => delete requestedThumbs[path]);
    }

    onDestroy(() => {
        destroyed = true;
        for (const url of Object.values(thumbs)) discardThumbUrl(url);
    });

    function cellSource(cell: PrintPreviewCell): string | null {
        if (items.length === 1 && previewData) return previewData;
        const path = items[cell.item]?.path;
        return path ? (thumbs[path] ?? null) : null;
    }

    /** The dialog's name for a sheet of that size in either orientation, else its size. */
    function paperLabel({ widthMm, heightMm }: PaperSize): string {
        const [short, long] = [Math.min(widthMm, heightMm), Math.max(widthMm, heightMm)];
        const named = Object.entries(PAPER_SIZES).find(
            ([, size]) => Math.abs(size.w - short) <= 2 && Math.abs(size.h - long) <= 2
        );
        if (named) return named[0];
        return $t('print.paperMillimeters', {
            values: { width: Math.round(widthMm), height: Math.round(heightMm) }
        });
    }

    async function handlePrint() {
        if (!selectedPrinter) return;
        printing = true;
        const selected = paperSize;
        try {
            const substituted = await printImages(
                items,
                currentSettings(),
                paper.width,
                paper.height
            );
            if (substituted) {
                toast.warning(
                    $t('print.paperSubstituted', {
                        values: { actual: paperLabel(substituted), selected }
                    })
                );
            } else {
                toast.success($t('print.success'));
            }
            open = false;
        } catch (e) {
            if (isFileOutdated(e)) {
                for (const { path, revision } of items) {
                    if (revision) imageStore.contentChanged(path);
                }
                toast.error($t('print.fileChanged'));
            } else {
                toast.error(`${$t('print.error')}: ${errorText(e)}`);
            }
        } finally {
            printing = false;
        }
    }
</script>

<Modal bind:open title={$t('print.title')} icon="print">
    <div class="print-dialog">
        <div class="print-preview">
            <div class="paper" style="aspect-ratio: {paper.width} / {paper.height}">
                <svg
                    viewBox="0 0 {paper.width} {paper.height}"
                    class:grayscale
                    role="img"
                    aria-label={$t('print.preview')}
                >
                    {#each shownPage as cell, index (index)}
                        {@const source = cellSource(cell)}
                        {@const box = cell.image}
                        {#if source}
                            {#if cell.rotated}
                                <image
                                    href={source}
                                    x={box.x + box.width / 2 - box.height / 2}
                                    y={box.y + box.height / 2 - box.width / 2}
                                    width={box.height}
                                    height={box.width}
                                    preserveAspectRatio={cell.cover ? 'xMidYMid slice' : 'none'}
                                    transform="rotate(90 {box.x + box.width / 2} {box.y +
                                        box.height / 2})"
                                />
                            {:else}
                                <image
                                    href={source}
                                    x={box.x}
                                    y={box.y}
                                    width={box.width}
                                    height={box.height}
                                    preserveAspectRatio={cell.cover ? 'xMidYMid slice' : 'none'}
                                />
                            {/if}
                        {:else}
                            <rect
                                class="placeholder"
                                x={box.x}
                                y={box.y}
                                width={box.width}
                                height={box.height}
                            />
                        {/if}
                        {#if cell.caption}
                            {@const rect = cell.caption.rect}
                            <svg x={rect.x} y={rect.y} width={rect.width} height={rect.height}>
                                <text class="caption" x={rect.width / 2} y="4" text-anchor="middle">
                                    {cell.caption.text}
                                </text>
                            </svg>
                        {/if}
                    {/each}
                </svg>

                <div
                    class="margin-overlay margin-top"
                    style="height: {(marginTop / paper.height) * 100}%"
                ></div>
                <div
                    class="margin-overlay margin-bottom"
                    style="height: {(marginBottom / paper.height) * 100}%"
                ></div>
                <div
                    class="margin-overlay margin-left"
                    style="width: {(marginLeft / paper.width) * 100}%"
                ></div>
                <div
                    class="margin-overlay margin-right"
                    style="width: {(marginRight / paper.width) * 100}%"
                ></div>
            </div>

            {#if previewError}
                <span class="preview-error">{previewError}</span>
            {:else if pageCount > 1}
                <div class="page-nav">
                    <IconButton
                        size="sm"
                        onclick={() => (pageIndex = Math.max(0, pageIndex - 1))}
                        disabled={pageIndex === 0}
                        title={$t('print.prevPage')}
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M15 6l-6 6 6 6z" />
                        </svg>
                    </IconButton>
                    <span class="page-label">
                        {$t('print.page', {
                            values: { current: pageIndex + 1, total: pageCount }
                        })}
                    </span>
                    <IconButton
                        size="sm"
                        onclick={() => (pageIndex = Math.min(pageCount - 1, pageIndex + 1))}
                        disabled={pageIndex >= pageCount - 1}
                        title={$t('print.nextPage')}
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M9 6l6 6-6 6z" />
                        </svg>
                    </IconButton>
                </div>
            {/if}
            {#if items.length > 1}
                <span class="selection-count">
                    {$t('print.selected', { values: { count: items.length } })}
                </span>
            {/if}
        </div>

        <div class="print-settings">
            <div class="field">
                <span class="field-label">{$t('print.printer')}</span>
                {#if loadingPrinters}
                    <span class="loading-text">{$t('print.loading')}</span>
                {:else if printers.length === 0}
                    <span class="no-printers">{$t('print.noPrinters')}</span>
                {:else}
                    <Select
                        value={selectedPrinter}
                        options={printerOptions}
                        label={$t('print.printer')}
                        onchange={(value) => (selectedPrinter = value)}
                    />
                {/if}
            </div>

            <div class="field-row">
                <div class="field compact">
                    <label for="copies">{$t('print.copies')}</label>
                    <input
                        id="copies"
                        type="number"
                        class="modal-underline"
                        min="1"
                        max="99"
                        bind:value={copies}
                    />
                </div>
                <div class="field compact">
                    <span class="field-label">{$t('print.paperSize')}</span>
                    <Select
                        value={paperSize}
                        options={paperOptions}
                        label={$t('print.paperSize')}
                        onchange={(value) => (paperSize = value)}
                    />
                </div>
            </div>

            <div class="field" role="radiogroup" aria-label={$t('print.orientation')}>
                <span class="field-label">{$t('print.orientation')}</span>
                <div class="radio-group">
                    <label class="radio-label">
                        <input type="radio" value="portrait" bind:group={orientation} />
                        {$t('print.portrait')}
                    </label>
                    <label class="radio-label">
                        <input type="radio" value="landscape" bind:group={orientation} />
                        {$t('print.landscape')}
                    </label>
                </div>
            </div>

            <div class="field">
                <span class="field-label">{$t('print.layout')}</span>
                <Select
                    value={layoutChoice}
                    options={layoutOptions}
                    label={$t('print.layout')}
                    onchange={chooseLayout}
                />
                {#if layoutChoice === CUSTOM_LAYOUT}
                    <div class="field-row">
                        <div class="margin-input">
                            <span>{$t('print.rows')}</span>
                            <input
                                type="number"
                                class="modal-underline"
                                min="1"
                                max="10"
                                bind:value={rows}
                            />
                        </div>
                        <div class="margin-input">
                            <span>{$t('print.columns')}</span>
                            <input
                                type="number"
                                class="modal-underline"
                                min="1"
                                max="10"
                                bind:value={columns}
                            />
                        </div>
                    </div>
                {/if}
            </div>

            <div class="field">
                <span class="field-label">{$t('print.scale')}</span>
                <div class="scale-row">
                    <Select
                        value={effectiveScale}
                        options={scaleOptions}
                        label={$t('print.scale')}
                        onchange={(value) => (scaleMode = value)}
                    />
                    {#if effectiveScale === 'custom'}
                        <input
                            type="number"
                            min="10"
                            max="400"
                            bind:value={customScale}
                            class="custom-scale modal-underline"
                        />
                        <span class="unit">%</span>
                    {/if}
                </div>
            </div>

            <div class="field" role="group" aria-label={$t('print.margins')}>
                <span class="field-label">{$t('print.margins')}</span>
                <div class="margins-grid">
                    <div class="margin-input">
                        <span>{$t('print.top')}</span>
                        <input
                            type="number"
                            class="modal-underline"
                            min="0"
                            max="50"
                            bind:value={marginTop}
                        />
                    </div>
                    <div class="margin-input">
                        <span>{$t('print.bottom')}</span>
                        <input
                            type="number"
                            class="modal-underline"
                            min="0"
                            max="50"
                            bind:value={marginBottom}
                        />
                    </div>
                    <div class="margin-input">
                        <span>{$t('print.left')}</span>
                        <input
                            type="number"
                            class="modal-underline"
                            min="0"
                            max="50"
                            bind:value={marginLeft}
                        />
                    </div>
                    <div class="margin-input">
                        <span>{$t('print.right')}</span>
                        <input
                            type="number"
                            class="modal-underline"
                            min="0"
                            max="50"
                            bind:value={marginRight}
                        />
                    </div>
                </div>
            </div>

            <div class="field-row">
                {#if multiCell}
                    <div class="field compact">
                        <label for="print-gap">{$t('print.gap')}</label>
                        <input
                            id="print-gap"
                            type="number"
                            class="modal-underline"
                            min="0"
                            max="50"
                            bind:value={gap}
                        />
                    </div>
                {/if}
                <div class="field compact">
                    <span class="field-label">{$t('print.caption')}</span>
                    <Select
                        value={caption}
                        options={captionOptions}
                        label={$t('print.caption')}
                        onchange={(value) => (caption = value as PrintCaption)}
                    />
                </div>
            </div>

            <div class="field-row checkboxes">
                {#if !multiCell}
                    <label class="checkbox-label">
                        <input type="checkbox" bind:checked={centerOnPage} />
                        {$t('print.centerOnPage')}
                    </label>
                {/if}
                <label class="checkbox-label">
                    <input type="checkbox" bind:checked={autoRotate} />
                    {$t('print.autoRotate')}
                </label>
                <label class="checkbox-label">
                    <input type="checkbox" bind:checked={grayscale} />
                    {$t('print.grayscale')}
                </label>
            </div>

            <div class="actions">
                <Button onclick={() => (open = false)} disabled={printing}>
                    {$t('common.cancel')}
                </Button>
                <Button
                    variant="primary"
                    onclick={handlePrint}
                    disabled={printing ||
                        !selectedPrinter ||
                        printers.length === 0 ||
                        previewError !== null}
                >
                    {#if printing}
                        {$t('print.printing')}
                    {:else}
                        {$t('print.printButton')}
                    {/if}
                </Button>
            </div>
        </div>
    </div>
</Modal>

<style>
    .print-dialog {
        display: flex;
        gap: var(--space-xl);
        min-width: 640px;
        max-width: 800px;
    }

    .print-preview {
        flex: 0 0 240px;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-sm);
    }

    /* The sheet and its label use paper and ink colors, not theme colors. */
    .paper {
        position: relative;
        width: 100%;
        background: #fff;
        border: 1px solid var(--border);
        border-radius: var(--radius-xs);
        box-shadow: var(--shadow-sm);
        overflow: hidden;
    }

    .paper svg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
    }

    .paper svg.grayscale {
        filter: grayscale(1);
    }

    .placeholder {
        fill: var(--bg-tertiary);
    }

    .caption {
        fill: #000;
        font-size: 3.2px;
    }

    .margin-overlay {
        position: absolute;
        background: rgba(var(--bg-primary-rgb), 0.5);
        border: 1px dashed var(--border);
    }

    .margin-top {
        top: 0;
        left: 0;
        right: 0;
    }

    .margin-bottom {
        bottom: 0;
        left: 0;
        right: 0;
    }

    .margin-left {
        top: 0;
        bottom: 0;
        left: 0;
    }

    .margin-right {
        top: 0;
        bottom: 0;
        right: 0;
    }

    .page-nav {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
    }

    .page-label,
    .selection-count,
    .preview-error {
        font-size: var(--font-sm);
        color: var(--text-secondary);
    }

    .preview-error {
        color: var(--danger);
        text-align: center;
    }

    .print-settings {
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
    }

    .field {
        display: flex;
        flex-direction: column;
        gap: var(--space-xs);
    }

    .field > label,
    .field-label {
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        color: var(--text-secondary);
    }

    .field-row {
        display: flex;
        gap: var(--space-md);
    }

    .field-row .compact {
        flex: 1;
    }

    input[type='number'] {
        width: 100%;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--text-primary);
        font-size: var(--font-md);
        text-align: center;
    }

    .radio-group {
        display: flex;
        gap: var(--space-lg);
    }

    .radio-label,
    .checkbox-label {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--font-md);
        color: var(--text-primary);
        cursor: pointer;
    }

    .scale-row {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    .scale-row :global(.select) {
        flex: 1;
    }

    .custom-scale {
        width: 70px !important;
    }

    .unit {
        font-size: var(--font-md);
        color: var(--text-secondary);
    }

    .margins-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: var(--space-sm);
    }

    .margin-input {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
    }

    .margin-input span {
        font-size: var(--font-sm);
        color: var(--text-secondary);
        min-width: 42px;
    }

    .margin-input input {
        width: 60px !important;
    }

    .checkboxes {
        flex-wrap: wrap;
        gap: var(--space-md);
    }

    .loading-text,
    .no-printers {
        font-size: var(--font-md);
        color: var(--text-secondary);
        font-style: italic;
    }

    .actions {
        --btn-secondary-bg-hover: var(--border);

        display: flex;
        justify-content: flex-end;
        gap: var(--space-md);
        margin-top: var(--space-sm);
        padding-top: var(--space-md);
        border-top: 1px solid var(--border);
    }
</style>
