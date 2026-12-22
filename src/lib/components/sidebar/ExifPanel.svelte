<script lang="ts">
    import { Button, Icon, IconButton, Switch } from '#lib/components/ui/index.js';
    import FileDateRow from './FileDateRow.svelte';
    import MetadataEditor from './MetadataEditor.svelte';
    import { onDestroy, untrack } from 'svelte';
    import { locale, t } from '#lib/i18n/index.js';
    import { imageStore } from '#lib/stores/image.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import {
        getBasicExif,
        getExif,
        setExif,
        openUrl,
        getFileDates,
        getColorProfile,
        copyToClipboard,
        type ColorProfileInfo
    } from '#lib/services/tauri/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { createFileDates, shownDateRows } from '#lib/services/file-date-editor.svelte.js';
    import { renameResolvingConflict } from '#lib/services/file-transfer.svelte.js';
    import { revealInExplorerReporting } from '#lib/services/file-actions.js';
    import { fileNameOf, isBareFileName } from '#lib/paths.js';
    import { historyStore } from '#lib/stores/history.svelte.js';
    import { formatDateTimeDisplay, formatFileSize } from '#lib/utils.js';
    import { errorText } from '#lib/errors.js';
    import { exifToInput, inputToExif } from '#lib/components/settings/batchDate.js';
    import type {
        BasicExifInfo,
        ExifData,
        ExifWriteData,
        GpsCoords,
        ImageEntry
    } from '#lib/types/index.js';

    interface Props {
        /** Path of the file to start renaming (F2 hotkey), taken once through `onRenameTaken`. */
        renameRequest?: string | null;
        onRenameTaken?: () => void;
    }

    let { renameRequest = null, onRenameTaken }: Props = $props();

    /** Derived, so that a change elsewhere in the folder does not reread the file. */
    const selected = $derived(galleryStore.currentImage);

    /** The last file read, shown only while that file is selected. */
    let details = $state.raw<{
        path: string;
        exif: BasicExifInfo | null;
        profile: ColorProfileInfo | null;
    } | null>(null);
    const ownDetails = $derived(details?.path === selected?.path ? details : null);
    const exifData = $derived(ownDetails?.exif ?? null);
    const colorProfile = $derived(ownDetails?.profile ?? null);

    let showLoading = $state(false);
    let loadingShowTimeout: ReturnType<typeof setTimeout> | null = null;
    let editingName = $state(false);
    let editedName = $state('');
    let renameError = $state('');
    let copySuccess = $state(false);
    let exifLoadTimeout: ReturnType<typeof setTimeout> | null = null;
    let loadToken = 0;

    let showExifEditor = $state(false);
    let fullExif = $state<ExifData | null>(null);
    /** The write targets this file, not the current frame, since the panel may have moved on. */
    let editorPath: string | null = null;
    /** Description, author and copyright are edited as captions; XMP holds them, EXIF mirrors. */
    let exifEditing = $state<ExifFields>(emptyExifFields());
    /** Fields as read from the file; only values that differ from them are written. */
    let exifLoaded: ExifFields = emptyExifFields();
    /** Fields stay locked until `exifLoaded` holds the file's values. */
    let exifReady = $state(false);
    /** Only the latest read fills the fields, so a reopened editor ignores the earlier reply. */
    let exifRead = 0;
    let exifSaving = $state(false);
    /** The fields are locked while the write and its reread replace them. */
    const exifLocked = $derived(!exifReady || exifSaving);

    interface ExifFields {
        dateTaken: string;
        latitude: string;
        longitude: string;
        altitude: string;
    }

    function emptyExifFields(): ExifFields {
        return { dateTaken: '', latitude: '', longitude: '', altitude: '' };
    }

    function exifFieldsOf(exif: ExifData): ExifFields {
        return {
            dateTaken: exif.dateTaken ? exifToInput(exif.dateTaken) : '',
            latitude: exif.gps?.latitude?.toString() ?? '',
            longitude: exif.gps?.longitude?.toString() ?? '',
            altitude: exif.gps?.altitude?.toString() ?? ''
        };
    }

    /** A numeric field yields a number or `null`, never a string. */
    function fieldText(value: unknown): string {
        return String(value ?? '').trim();
    }

    const fileDates = createFileDates();
    const dateRows = $derived(shownDateRows(fileDates.rows, $locale ?? undefined));

    async function handleCopyPath() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return;

        try {
            await copyToClipboard(currentImage.path);
            copySuccess = true;
            setTimeout(() => (copySuccess = false), 2000);
        } catch (e) {
            console.error('Failed to copy path:', e);
        }
    }

    function formatCoords(gps: GpsCoords): string {
        const value = (n: number) => n.toFixed(5);
        const altitude = gps.altitude
            ? ` · ${$t('exifEditor.altitudeValue', { values: { meters: Math.round(gps.altitude) } })}`
            : '';
        return `${value(gps.latitude)}, ${value(gps.longitude)}${altitude}`;
    }

    /** OpenStreetMap opens as a plain link, with no API key or trackers. */
    function openOnMap(gps: GpsCoords) {
        const latitude = gps.latitude.toFixed(6);
        const longitude = gps.longitude.toFixed(6);
        openUrl(
            `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=15/${latitude}/${longitude}`
        );
    }

    function handleOpenInExplorer() {
        const currentImage = galleryStore.currentImage;
        if (currentImage) void revealInExplorerReporting(currentImage.path);
    }

    function closeExifEditor() {
        editorPath = null;
        showExifEditor = false;
        fullExif = null;
        exifReady = false;
        exifEditing = emptyExifFields();
        exifLoaded = emptyExifFields();
    }

    /** Path the panel was last on, to tell another file from a new entry of the same one. */
    let followedPath: string | null = null;

    $effect(() => {
        const image = selected;
        untrack(() => follow(image));
    });

    function follow(image: ImageEntry | null) {
        const path = image?.path ?? null;
        if (path !== editorPath) closeExifEditor();
        fileDates.target(path);
        if (path !== followedPath) {
            followedPath = path;
            abandonRead();
            editedName = image?.name ?? '';
        }

        if (exifLoadTimeout) clearTimeout(exifLoadTimeout);
        exifLoadTimeout = null;
        if (path === null) return;
        exifLoadTimeout = setTimeout(() => {
            exifLoadTimeout = null;
            void loadExif(path);
        }, 150);
    }

    onDestroy(() => {
        if (exifLoadTimeout) clearTimeout(exifLoadTimeout);
        abandonRead();
    });

    function hideLoading() {
        if (loadingShowTimeout) clearTimeout(loadingShowTimeout);
        loadingShowTimeout = null;
        showLoading = false;
    }

    function abandonRead() {
        loadToken++;
        hideLoading();
    }

    async function loadExif(path: string) {
        abandonRead();
        const token = loadToken;
        loadingShowTimeout = setTimeout(() => (showLoading = true), 200);

        try {
            const [exif, dates, profile] = await Promise.all([
                getBasicExif(path),
                getFileDates(path).catch(() => null),
                getColorProfile(path).catch(() => null)
            ]);

            if (token !== loadToken) return;

            details = { path, exif, profile };
            fileDates.loaded(path, dates);
        } catch {
            if (token !== loadToken) return;
            details = { path, exif: null, profile: null };
            fileDates.loaded(path, null);
        }
        hideLoading();
    }

    function formatDate(dateStr: string | undefined): { time: string; date: string } | null {
        if (!dateStr) return null;

        try {
            const parts = dateStr.split(' ');
            if (parts.length >= 2) {
                const datePart = parts[0].replace(/:/g, '-');
                const timePart = parts[1];

                const date = new Date(`${datePart}T${timePart}`);
                if (isNaN(date.getTime())) return null;

                return formatDateTimeDisplay(date.getTime() / 1000, $locale ?? undefined);
            }
        } catch (e) {
            console.error('Date parse error:', e);
        }
        return null;
    }

    async function toggleExifEditor() {
        showExifEditor = !showExifEditor;
        if (showExifEditor && !fullExif) {
            const path = galleryStore.currentImage?.path;
            if (!path) return;
            editorPath = path;
            exifReady = false;
            const read = ++exifRead;
            let fields = emptyExifFields();
            let exif: ExifData | null = null;
            try {
                exif = await getExif(path);
                fields = exifFieldsOf(exif);
            } catch {
                // An unreadable file opens with empty fields.
            }
            if (editorPath !== path || read !== exifRead) return;
            fullExif = exif;
            exifLoaded = fields;
            exifEditing = { ...fields };
            exifReady = true;
        }
    }

    async function saveExifData() {
        const path = editorPath;
        if (!path || exifLocked) return;

        exifSaving = true;
        try {
            const editedDate = inputToExif(fieldText(exifEditing.dateTaken));
            const loadedDate = inputToExif(exifLoaded.dateTaken);
            let dateTaken: ExifWriteData['dateTaken'];
            if (editedDate !== loadedDate) {
                dateTaken = editedDate ? { op: 'set', value: editedDate } : { op: 'remove' };
            }

            const latStr = fieldText(exifEditing.latitude);
            const lngStr = fieldText(exifEditing.longitude);
            const altStr = fieldText(exifEditing.altitude);
            const gpsChanged =
                latStr !== exifLoaded.latitude ||
                lngStr !== exifLoaded.longitude ||
                altStr !== exifLoaded.altitude;
            let gps: ExifWriteData['gps'];

            if (gpsChanged && !latStr && !lngStr && !altStr) {
                gps = { op: 'remove' };
            } else if (gpsChanged) {
                if (!latStr || !lngStr) {
                    toast.warning($t('exifEditor.gpsIncomplete'));
                    return;
                }
                const lat = parseFloat(latStr);
                const lng = parseFloat(lngStr);
                const alt = altStr ? parseFloat(altStr) : undefined;
                if (
                    isNaN(lat) ||
                    isNaN(lng) ||
                    lat < -90 ||
                    lat > 90 ||
                    lng < -180 ||
                    lng > 180 ||
                    (alt !== undefined && !Number.isFinite(alt))
                ) {
                    toast.error($t('exifEditor.gpsInvalid'));
                    return;
                }
                gps = { op: 'set', value: { latitude: lat, longitude: lng, altitude: alt } };
            }

            if (dateTaken || gps) await setExif(path, { dateTaken, gps });
            const exif = await getExif(path);
            toast.success($t('exifEditor.saved'));
            if (editorPath !== path) return;
            fullExif = exif;
            exifLoaded = exifFieldsOf(exif);
            exifEditing = exifFieldsOf(exif);
            await loadExif(path);
        } catch (e) {
            console.error('Failed to save EXIF:', e);
            toast.error($t('exifEditor.saveFailed'));
        } finally {
            exifSaving = false;
        }
    }

    function startEditing() {
        editingName = true;
        renameError = '';
    }

    $effect(() => {
        const requested = renameRequest;
        if (requested === null) return;
        untrack(() => {
            onRenameTaken?.();
            if (galleryStore.currentImage?.path === requested) startEditing();
        });
    });

    /** The name-conflict dialog steals focus; its `blur` would repeat the running rename. */
    let renaming = false;

    async function handleRename() {
        if (renaming) return;
        renaming = true;
        try {
            await renameEditedFile();
        } finally {
            renaming = false;
        }
    }

    async function renameEditedFile() {
        const currentImage = galleryStore.currentImage;
        if (!currentImage || editedName === currentImage.name) {
            editingName = false;
            return;
        }

        if (!editedName.trim()) {
            renameError = $t('errors.file.nameEmpty');
            return;
        }
        if (!isBareFileName(editedName)) {
            renameError = $t('errors.file.nameInvalid');
            return;
        }

        try {
            const oldPath = currentImage.path;
            const oldName = currentImage.name;
            const renamed = await renameResolvingConflict(oldPath, editedName);
            if (!renamed) {
                editingName = false;
                editedName = oldName;
                return;
            }
            const newPath = renamed.path;
            // The page loads the file that is selected, which may be in another folder by now.
            const showRenamed = async (from: string, to: string) => {
                galleryStore.updateImagePath(from, to, fileNameOf(to));
                if (renamed.replaced) await galleryStore.syncDirectory();
            };
            await showRenamed(oldPath, newPath);
            editingName = false;
            renameError = '';

            // The history step reports its own failure reason; the Ctrl+Z handler cannot know it.
            const reporting = (step: () => Promise<void>) => async () => {
                try {
                    await step();
                } catch (e) {
                    toast.error(`${$t('toast.renameFailed')}: ${errorText(e)}`);
                    throw e;
                }
            };
            historyStore.push({
                type: 'rename',
                undo: reporting(async () => {
                    await renamed.undo();
                    await showRenamed(newPath, oldPath);
                }),
                redo: reporting(async () => {
                    await renamed.redo();
                    await showRenamed(oldPath, newPath);
                })
            });
        } catch (e) {
            renameError = errorText(e);
        }
    }

    function handleKeydown(e: KeyboardEvent) {
        if (e.key === 'Enter') {
            handleRename();
        } else if (e.key === 'Escape') {
            editingName = false;
            editedName = galleryStore.currentImage?.name || '';
            renameError = '';
        }
    }

    function getFileExtension(): string {
        const currentImage = galleryStore.currentImage;
        if (!currentImage) return '';
        const parts = currentImage.name.split('.');
        return parts.length > 1 ? parts.pop()?.toUpperCase() || '' : '';
    }

    const frameShown = $derived(selected !== null && imageStore.shows(selected.path));

    /** Dimensions from the file header, falling back to the displayed frame. */
    let dimensions = $derived.by((): { width: number; height: number } | null => {
        if (exifData?.dimensions) return exifData.dimensions;
        if (!frameShown) return null;
        const { width, height } = imageStore.state;
        return width && height ? { width, height } : null;
    });

    let megapixels = $derived.by(() => {
        if (!dimensions) return null;
        const value = (dimensions.width * dimensions.height) / 1_000_000;
        return value >= 0.1
            ? value.toLocaleString($locale ?? undefined, { maximumFractionDigits: 1 })
            : null;
    });

    let shooting = $derived(
        [
            { label: 'details.iso', value: exifData?.iso ? String(exifData.iso) : undefined },
            { label: 'details.exposure', value: exifData?.exposure },
            { label: 'details.aperture', value: exifData?.aperture },
            { label: 'details.focalLength', value: exifData?.focalLength }
        ].filter((stat): stat is { label: string; value: string } => Boolean(stat.value))
    );

    let shotDate = $derived(formatDate(exifData?.date));
</script>

<div class="details-panel" data-theme="dark" role="region" aria-label={$t('details.title')}>
    {#if selected}
        {@const image = selected}
        <header class="hero">
            {#if editingName}
                <!-- The field appears only on an explicit rename request. -->
                <!-- svelte-ignore a11y_autofocus -->
                <input
                    class="filename-input underline-field"
                    type="text"
                    aria-label={$t('actions.rename')}
                    bind:value={editedName}
                    onblur={handleRename}
                    onkeydown={handleKeydown}
                    autofocus
                />
                {#if renameError}
                    <span class="rename-error">{renameError}</span>
                {/if}
            {:else}
                <button
                    class="filename-editable"
                    onclick={startEditing}
                    title={$t('actions.rename')}
                >
                    <span class="filename-text">{image.name}</span>
                    <Icon name="edit" size={13} class="edit-icon" />
                </button>
            {/if}
            <div class="chips">
                {#if getFileExtension()}
                    <span class="chip chip-format">{getFileExtension()}</span>
                {/if}
                {#if dimensions}
                    <span class="chip">{dimensions.width} × {dimensions.height}</span>
                {/if}
                {#if megapixels}
                    <span class="chip">
                        {$t('details.megapixels', { values: { value: megapixels } })}
                    </span>
                {/if}
                <span class="chip">{formatFileSize(image.size, $locale ?? undefined)}</span>
            </div>
        </header>

        {#if showLoading && !ownDetails}
            <div class="loading" role="status" aria-label={$t('app.loading')}>
                <div class="spinner"></div>
            </div>
        {/if}

        {#if exifData?.camera || shooting.length > 0 || shotDate}
            <section class="group">
                <h4 class="group-caption">{$t('details.groupShooting')}</h4>
                {#if exifData?.camera}
                    <div class="camera">
                        <Icon name="camera" size={16} strokeWidth={1.75} />
                        <span>{exifData.camera}</span>
                    </div>
                {/if}
                {#if shooting.length > 0}
                    <dl class="stats">
                        {#each shooting as stat (stat.label)}
                            <div class="stat">
                                <dt>{$t(stat.label)}</dt>
                                <dd>{stat.value}</dd>
                            </div>
                        {/each}
                    </dl>
                {/if}
                {#if shotDate}
                    <div class="row">
                        <span class="row-label">{$t('details.exifDate')}</span>
                        <span class="row-value">
                            <span class="time-value">{shotDate.time}</span>
                            <span class="row-dot">·</span>
                            {shotDate.date}
                        </span>
                    </div>
                {/if}
            </section>
        {/if}

        <section class="group">
            <h4 class="group-caption">{$t('details.groupFile')}</h4>
            {#each dateRows as row (row.kind)}
                <FileDateRow
                    class="file-date"
                    editor={row.editor}
                    label={$t(row.labelKey)}
                    display={row.display}
                    title={$t('actions.edit')}
                />
            {/each}
            <div class="path">
                <span class="row-label">{$t('details.filePath')}</span>
                <div class="path-box">
                    <button
                        class="path-value"
                        onclick={handleOpenInExplorer}
                        title={$t('explorer.openInExplorer')}
                    >
                        {image.path}
                    </button>
                    <IconButton
                        size={26}
                        class="copy-path-btn"
                        onclick={handleCopyPath}
                        title={$t('explorer.copyPath')}
                    >
                        <Icon name={copySuccess ? 'check' : 'copy'} size={14} />
                    </IconButton>
                </div>
            </div>
        </section>

        {#if colorProfile}
            <section class="group">
                <h4 class="group-caption">{$t('details.colorProfile')}</h4>
                <span class="row-value">
                    {colorProfile.description ?? $t('details.colorProfileUnnamed')}
                </span>
                {#if colorProfile.switchable}
                    <Switch
                        checked={imageStore.state.colorManaged}
                        label={$t('details.applyColorProfile')}
                        disabled={!frameShown}
                        onchange={(checked) => imageStore.setColorManaged(checked)}
                    />
                {/if}
            </section>
        {/if}

        {#if exifData?.gps}
            {@const gps = exifData.gps}
            <section class="group">
                <h4 class="group-caption">{$t('details.groupPlace')}</h4>
                <div class="place">
                    <Icon name="mapPin" size={16} strokeWidth={1.75} />
                    <span class="coords">{formatCoords(gps)}</span>
                </div>
                <button class="map-link" onclick={() => openOnMap(gps)}>
                    <Icon name="externalLink" size={14} />
                    {$t('details.showOnMap')}
                </button>
            </section>
        {/if}

        <div class="disclosures">
            <MetadataEditor path={image.path} revision={image} />

            <div class="exif-editor-section">
                <button
                    class="exif-toggle-btn"
                    onclick={toggleExifEditor}
                    aria-expanded={showExifEditor}
                >
                    <Icon name="clock" size={16} strokeWidth={1.5} />
                    <span>{$t('exifEditor.title')}</span>
                    <Icon
                        name="chevronDown"
                        size={14}
                        class={showExifEditor ? 'chevron open' : 'chevron'}
                    />
                </button>

                {#if showExifEditor}
                    <div class="exif-fields">
                        <label class="exif-field">
                            <span class="exif-field-label">{$t('exifEditor.dateTaken')}</span>
                            <input
                                type="datetime-local"
                                step="1"
                                class="exif-input underline-field"
                                bind:value={exifEditing.dateTaken}
                                disabled={exifLocked}
                            />
                        </label>
                        <div class="exif-gps-header">
                            <Icon name="mapPin" size={14} strokeWidth={1.5} />
                            <span>{$t('exifEditor.gps')}</span>
                        </div>
                        <div class="exif-gps-row">
                            <label class="exif-field">
                                <span class="exif-field-label">{$t('exifEditor.latitude')}</span>
                                <input
                                    type="number"
                                    step="any"
                                    class="exif-input underline-field"
                                    bind:value={exifEditing.latitude}
                                    disabled={exifLocked}
                                    placeholder="48.8566"
                                />
                            </label>
                            <label class="exif-field">
                                <span class="exif-field-label">{$t('exifEditor.longitude')}</span>
                                <input
                                    type="number"
                                    step="any"
                                    class="exif-input underline-field"
                                    bind:value={exifEditing.longitude}
                                    disabled={exifLocked}
                                    placeholder="2.3522"
                                />
                            </label>
                            <label class="exif-field">
                                <span class="exif-field-label">{$t('exifEditor.altitude')}</span>
                                <input
                                    type="number"
                                    step="any"
                                    class="exif-input underline-field"
                                    bind:value={exifEditing.altitude}
                                    disabled={exifLocked}
                                    placeholder="0"
                                />
                            </label>
                        </div>
                        <Button
                            variant="primary"
                            icon="save"
                            class="exif-save-btn"
                            onclick={saveExifData}
                            disabled={exifLocked}
                        >
                            {exifSaving ? $t('exifEditor.saving') : $t('exifEditor.save')}
                        </Button>
                    </div>
                {/if}
            </div>
        </div>
    {:else}
        <div class="empty">
            <Icon name="image" size={28} strokeWidth={1.5} />
            <span>{$t('app.noImage')}</span>
        </div>
    {/if}
</div>

<style>
    /* DraggablePanel is dark in both themes; its root `data-theme` gives nested forms the dark
       tokens. */
    .details-panel {
        --underline-focus: var(--on-dark-accent);

        container: details / inline-size;
        display: flex;
        flex-direction: column;
        gap: var(--space-lg);
        padding: var(--space-md) var(--space-lg) var(--space-lg);
        color: var(--on-dark-strong);
        background: transparent;
    }

    .hero {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .filename-editable {
        display: flex;
        align-items: flex-start;
        gap: var(--space-xs);
        width: 100%;
        margin: calc(-1 * var(--space-2xs)) calc(-1 * var(--space-xs));
        padding: var(--space-2xs) var(--space-xs);
        border: none;
        border-radius: var(--radius-md);
        background: none;
        color: var(--on-dark-strong);
        font-family: inherit;
        font-size: var(--font-xl);
        font-weight: var(--weight-semibold);
        line-height: 1.25;
        text-align: left;
        cursor: text;
        transition: background-color var(--duration-base);
    }

    .filename-editable:hover {
        background: var(--on-dark-fill);
    }

    .filename-text {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
        line-clamp: 3;
        overflow: hidden;
    }

    .details-panel :global(.edit-icon) {
        flex-shrink: 0;
        margin-top: 0.3em;
        color: var(--on-dark-muted);
        opacity: 0;
        transition: opacity var(--duration-base);
    }

    .filename-editable:hover :global(.edit-icon),
    .filename-editable:focus-visible :global(.edit-icon) {
        opacity: 1;
    }

    .filename-input {
        width: 100%;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--on-dark-strong);
        font-family: inherit;
        font-size: var(--font-xl);
        font-weight: var(--weight-semibold);
    }

    .rename-error {
        font-size: var(--font-xs);
        color: var(--on-dark-danger);
    }

    .chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-2xs);
    }

    .chip {
        padding: var(--space-3xs) var(--space-sm);
        border-radius: var(--radius-pill);
        background: var(--on-dark-fill);
        color: var(--on-dark-secondary);
        font-size: var(--font-sm);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
    }

    .chip-format {
        background: var(--on-dark-fill-active);
        color: var(--on-dark-strong);
        font-weight: var(--weight-semibold);
        letter-spacing: 0.04em;
    }

    .group {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        padding: var(--space-md);
        border-radius: var(--radius-lg);
        background: var(--on-dark-fill);
    }

    .group-caption {
        margin: 0;
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--on-dark-muted);
    }

    .camera,
    .place {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        font-size: var(--font-lg);
        color: var(--on-dark-strong);
    }

    .camera :global(svg),
    .place :global(svg) {
        flex-shrink: 0;
        color: var(--on-dark-secondary);
    }

    .stats {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--space-2xs);
        margin: 0;
    }

    @container details (min-width: 360px) {
        .stats {
            grid-template-columns: repeat(4, minmax(0, 1fr));
        }
    }

    .stat {
        display: flex;
        flex-direction: column-reverse;
        gap: var(--space-3xs);
        padding: var(--space-xs) var(--space-sm);
        border-radius: var(--radius-md);
        background: var(--on-dark-fill);
    }

    .stat dt {
        font-size: var(--font-2xs);
        color: var(--on-dark-muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .stat dd {
        margin: 0;
        font-size: var(--font-md);
        font-weight: var(--weight-semibold);
        font-variant-numeric: tabular-nums;
        color: var(--on-dark-strong);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .row,
    .path {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
    }

    @container details (min-width: 400px) {
        .row {
            flex-direction: row;
            align-items: baseline;
            justify-content: space-between;
            gap: var(--space-md);
        }
    }

    .row-label {
        font-size: var(--font-sm);
        color: var(--on-dark-muted);
    }

    .row-value {
        font-size: var(--font-md);
        color: var(--on-dark-strong);
        font-variant-numeric: tabular-nums;
    }

    .row-dot {
        margin: 0 var(--space-3xs);
        color: var(--on-dark-dim);
    }

    .time-value {
        font-weight: var(--weight-semibold);
    }

    .group :global(.file-date) {
        --file-date-fg: var(--on-dark-strong);
        --file-date-muted: var(--on-dark-muted);
        --file-date-separator: var(--on-dark-dim);
        --file-date-separator-opacity: 1;
    }

    .path-box {
        display: flex;
        align-items: flex-start;
        gap: var(--space-2xs);
    }

    .path-value {
        flex: 1;
        min-width: 0;
        padding: var(--space-xs) var(--space-sm);
        border: none;
        border-radius: var(--radius-md);
        background: var(--on-dark-fill);
        color: var(--on-dark-secondary);
        font-family: inherit;
        font-size: var(--font-xs);
        line-height: 1.45;
        text-align: left;
        overflow-wrap: anywhere;
        cursor: pointer;
        transition:
            background-color var(--duration-base),
            color var(--duration-base);
    }

    .path-value:hover {
        background: var(--on-dark-fill-hover);
        color: var(--on-dark-strong);
    }

    .path-box :global(.copy-path-btn) {
        --icon-btn-fg: var(--on-dark-secondary);
        --icon-btn-fg-hover: var(--on-dark-strong);
        --icon-btn-bg: var(--on-dark-fill);
        --icon-btn-bg-hover: var(--on-dark-fill-hover);
        --icon-btn-radius: var(--radius-md);

        flex-shrink: 0;
    }

    .group :global(.switch-row) {
        --switch-label-size: var(--font-sm);
        --switch-fg: var(--on-dark-strong);
        --switch-track: var(--on-dark-fill-active);
        --switch-thumb: var(--on-dark-secondary);
        --switch-track-on: var(--on-dark-strong);
        --switch-thumb-on: var(--on-dark-panel);
    }

    .coords {
        font-variant-numeric: tabular-nums;
    }

    .map-link {
        display: inline-flex;
        align-items: center;
        align-self: flex-start;
        gap: var(--space-xs);
        padding: var(--space-xs) var(--space-sm);
        border: none;
        border-radius: var(--radius-md);
        background: var(--on-dark-fill);
        color: var(--on-dark-strong);
        font-family: inherit;
        font-size: var(--font-sm);
        cursor: pointer;
        transition: background-color var(--duration-base);
    }

    .map-link:hover {
        background: var(--on-dark-fill-hover);
    }

    .disclosures {
        display: flex;
        flex-direction: column;
        border-top: 1px solid var(--on-dark-border-soft);
    }

    .disclosures > :global(*) {
        border-bottom: 1px solid var(--on-dark-border-soft);
    }

    .exif-editor-section {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        padding: var(--space-md) 0;
    }

    .exif-toggle-btn {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        width: 100%;
        padding: 0;
        border: none;
        background: none;
        color: var(--on-dark-strong);
        font-family: inherit;
        font-size: var(--font-sm);
        cursor: pointer;
    }

    .exif-toggle-btn :global(.chevron) {
        margin-left: auto;
        color: var(--on-dark-muted);
        transition: transform var(--duration-base);
    }

    .exif-toggle-btn :global(.chevron.open) {
        transform: rotate(180deg);
    }

    .exif-fields {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .exif-field {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
        min-width: 0;
    }

    .exif-field-label {
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .exif-input {
        width: 100%;
        box-sizing: border-box;
        padding: var(--space-xs) var(--space-2xs);
        color: var(--on-dark-strong);
        font-family: inherit;
        font-size: var(--font-md);
        color-scheme: dark;
    }

    .exif-input::placeholder {
        color: var(--on-dark-dim);
    }

    .exif-gps-header {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        margin-top: var(--space-2xs);
        font-size: var(--font-xs);
        color: var(--on-dark-muted);
    }

    .exif-gps-row {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: var(--space-sm);
    }

    @container details (min-width: 400px) {
        .exif-gps-row {
            grid-template-columns: repeat(3, minmax(0, 1fr));
        }
    }

    .exif-editor-section :global(.exif-save-btn) {
        align-self: flex-end;
        margin-top: var(--space-2xs);
    }

    .loading {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: var(--space-2xl);
    }

    .spinner {
        width: 24px;
        height: 24px;
        border: 2px solid var(--on-dark-dim);
        border-top-color: var(--on-dark);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-2xl) var(--space-lg);
        color: var(--on-dark-muted);
        font-size: var(--font-md);
        text-align: center;
    }
</style>
