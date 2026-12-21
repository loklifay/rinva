<script lang="ts">
    import {
        Button,
        CloseButton,
        ConfirmDialog,
        Icon,
        IconButton,
        Modal,
        Slider,
        Switch,
        ToggleGroup,
        ToggleOption
    } from '#lib/components/ui/index.js';
    import type { IconName } from '#lib/icons.js';
    import {
        duplicatesStore,
        type DuplicateGroup,
        type SelectionRule
    } from '#lib/stores/duplicates.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { galleryStore } from '#lib/stores/gallery.svelte.js';
    import { generateThumbnail } from '#lib/services/tauri/index.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import { formatFileSize } from '#lib/utils.js';
    import { displayNameOf } from '#lib/paths.js';
    import type { DuplicateHashMethod } from '#lib/types/index.js';
    import { untrack } from 'svelte';
    import { SvelteSet } from 'svelte/reactivity';
    import { matchBadge } from './duplicateMatch';
    import { foldersInGroups, markAllButByDate, markInFolders } from './duplicateRules';
    import DuplicatesViewer from './DuplicatesViewer.svelte';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    const uid = $props.id();

    let optionsVisible = $state(false);
    let deleting = $state(false);
    let confirmOpen = $state(false);
    let viewerTarget = $state<{ groupId: number; imagePath: string } | null>(null);
    let folderRuleVisible = $state(false);
    const chosenFolders = new SvelteSet<string>();
    let resultFolders = $derived(folderRuleVisible ? foldersInGroups(duplicatesStore.groups) : []);

    let duplicateSettings = $derived(settingsStore.state.duplicates);
    let directory = $derived(galleryStore.state.directory ?? '');
    let folderName = $derived(displayNameOf(directory));

    /**
     * Cleanup follows window state because the window can close four ways. `untrack` keeps the
     * effect from subscribing to the groups it clears.
     */
    $effect(() => {
        if (open) return;
        untrack(() => {
            duplicatesStore.cancelScan();
            resetPreviewQueue();
            duplicatesStore.clear();
            scanCompleted = false;
            optionsVisible = false;
            confirmOpen = false;
            closeViewer();
            folderRuleVisible = false;
            chosenFolders.clear();
        });
    });

    function ruleClass(rule: SelectionRule): string {
        return duplicatesStore.appliedRule === rule ? 'rule-applied' : '';
    }

    function toggleFolderRule() {
        folderRuleVisible = !folderRuleVisible;
        chosenFolders.clear();
    }

    function toggleChosenFolder(folder: string) {
        if (!chosenFolders.delete(folder)) chosenFolders.add(folder);
    }

    function applyFolderRule() {
        const { marked, spared } = markInFolders(duplicatesStore.groups, chosenFolders);
        duplicatesStore.applyRule('byFolder', marked);
        if (spared > 0) {
            toast.warning($t('duplicates.rules.spared', { values: { count: spared } }));
        }
        folderRuleVisible = false;
        chosenFolders.clear();
    }

    const MIN_SIZE_OPTIONS = [0, 1024, 10 * 1024, 100 * 1024, 1024 * 1024] as const;

    function minSizeLabel(bytes: number): string {
        return bytes === 0
            ? $t('duplicates.minSizeAny')
            : formatFileSize(bytes, $locale ?? undefined);
    }

    const METHODS: { value: DuplicateHashMethod; icon: IconName; key: string }[] = [
        { value: 'exact', icon: 'check', key: 'methodExact' },
        { value: 'perceptual', icon: 'compare', key: 'methodPerceptual' },
        { value: 'both', icon: 'layers', key: 'methodBoth' }
    ];

    const THRESHOLD_TICKS = [50, 60, 70, 80, 90, 100] as const;

    /** An exact comparison has no threshold: bytes either match or they do not. */
    let thresholdApplies = $derived(duplicateSettings.hashMethod !== 'exact');

    let selectedMethod = $derived(
        METHODS.find((entry) => entry.value === duplicateSettings.hashMethod)
    );

    let optionsSummary = $derived.by(() => {
        const parts = [selectedMethod ? $t(`duplicates.${selectedMethod.key}`) : ''];
        if (thresholdApplies) parts.push(`≥ ${duplicateSettings.similarityThreshold}%`);
        if (duplicateSettings.minFileSize > 0) {
            parts.push(
                $t('duplicates.summary.minSize', {
                    values: { size: minSizeLabel(duplicateSettings.minFileSize) }
                })
            );
        }
        if (duplicateSettings.includeSubfolders) parts.push($t('duplicates.summary.subfolders'));
        return parts.filter(Boolean).join(' · ');
    });

    let hasSelection = $derived(duplicatesStore.selectedCount > 0);

    const PHASE_LABELS: Record<string, string> = {
        scanning: 'duplicates.phaseScanning',
        hashing: 'duplicates.phaseHashing',
        comparing: 'duplicates.phaseComparing',
        verifying: 'duplicates.phaseVerifying',
        done: 'duplicates.phaseDone'
    };

    let progressLabel = $derived.by(() => {
        const phase = duplicatesStore.progress?.phase;
        const key = phase ? PHASE_LABELS[phase] : undefined;
        return key ? $t(key) : $t('duplicates.scanning');
    });

    let progressPercent = $derived.by(() => {
        const progress = duplicatesStore.progress;
        if (!progress || progress.total === 0) return 0;
        return Math.min(100, (progress.current / progress.total) * 100);
    });

    /** False before the first sweep, so an empty list is not shown as "nothing found". */
    let scanCompleted = $state(false);

    async function handleScan() {
        if (!directory) {
            toast.warning($t('toast.noFolderOpen'));
            return;
        }

        scanCompleted = false;
        try {
            const scan = await duplicatesStore.scan({
                directory,
                includeSubfolders: duplicateSettings.includeSubfolders,
                hashMethod: duplicateSettings.hashMethod,
                similarityThreshold: duplicateSettings.similarityThreshold,
                minFileSize: duplicateSettings.minFileSize
            });
            if (!scan) return;
            scanCompleted = true;
            resetPreviewQueue();
            if (scan.unreadFolders > 0) {
                toast.warning(
                    $t('duplicates.unreadFolders', { values: { count: scan.unreadFolders } })
                );
            }
        } catch (e) {
            console.error('Duplicate scan failed:', e);
            toast.error($t('duplicates.scanFailed'));
        }
    }

    const PREVIEW_CONCURRENCY = 4;
    /** Previews held at once: the tiles near the viewport of a tall window fit with room. */
    const PREVIEW_BUDGET = 300;

    /**
     * Previews load as a tile nears the viewport. Tiles that scroll away before their turn are
     * skipped, and those far away give up their preview once the budget is exceeded.
     */
    let previewQueue: string[] = [];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- markup does not read it
    const requestedPreviews = new Set<string>();
    let previewWorkers = 0;
    /** Tiles within the approach margin. */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- markup does not read it
    const nearbyTiles = new Set<string>();
    /** Copies on the viewer strip, kept wherever the list is scrolled. */
    let viewerStrip = new Set<string>();

    function previewWanted(path: string): boolean {
        return (
            nearbyTiles.has(path) ||
            viewerStrip.has(path) ||
            (confirmOpen && confirmPreview.some((img) => img.path === path))
        );
    }

    function resetPreviewQueue() {
        previewQueue = [];
        requestedPreviews.clear();
    }

    function requestPreviews(paths: Iterable<string>) {
        for (const path of paths) {
            if (requestedPreviews.has(path) || duplicatesStore.previewOf(path) !== undefined) {
                continue;
            }
            requestedPreviews.add(path);
            previewQueue.push(path);
        }
        pumpPreviews();
    }

    /** A worker of an older scan leaves the queue alone, so its slot is offered again. */
    function pumpPreviews() {
        while (previewWorkers < PREVIEW_CONCURRENCY && previewQueue.length > 0) {
            previewWorkers += 1;
            void previewWorker(duplicatesStore.scanToken).finally(() => {
                previewWorkers -= 1;
                pumpPreviews();
            });
        }
    }

    async function previewWorker(token: number) {
        while (token === duplicatesStore.scanToken) {
            const path = previewQueue.shift();
            if (path === undefined) return;
            if (!previewWanted(path)) {
                requestedPreviews.delete(path);
                continue;
            }
            try {
                const result = await generateThumbnail(path, 150, 150);
                if (result.data) duplicatesStore.setPreview(path, result.data, token);
                duplicatesStore.trimPreviews(PREVIEW_BUDGET, previewWanted);
            } catch (e) {
                console.error(`Duplicate thumbnail failed for ${path}:`, e);
            } finally {
                if (token === duplicatesStore.scanToken) requestedPreviews.delete(path);
            }
        }
    }

    function showViewerStrip(paths: string[]) {
        viewerStrip = new Set(paths);
        requestPreviews(paths);
    }

    function closeViewer() {
        viewerTarget = null;
        viewerStrip = new Set();
    }

    /** One observer per scrolled list, shared by its tiles. */
    const tileObservers = new WeakMap<Element, IntersectionObserver>();
    const tilePaths = new WeakMap<Element, string>();

    function onTilesMoved(entries: IntersectionObserverEntry[]) {
        const approaching: string[] = [];
        for (const entry of entries) {
            const path = tilePaths.get(entry.target);
            if (path === undefined) continue;
            if (entry.isIntersecting) {
                nearbyTiles.add(path);
                approaching.push(path);
            } else {
                nearbyTiles.delete(path);
            }
        }
        requestPreviews(approaching);
    }

    /** 400 px of lead so a tile shows its preview before it scrolls into view. */
    function previewOnApproach(node: HTMLElement, path: string) {
        const root = node.closest('.groups');
        const observer =
            (root ? tileObservers.get(root) : undefined) ??
            new IntersectionObserver(onTilesMoved, { root, rootMargin: '400px' });
        if (root) tileObservers.set(root, observer);
        tilePaths.set(node, path);
        observer.observe(node);
        return {
            destroy() {
                observer.unobserve(node);
                tilePaths.delete(node);
                nearbyTiles.delete(path);
            }
        };
    }

    const CONFIRM_PREVIEW_LIMIT = 8;

    let confirmPreview = $derived(duplicatesStore.selectedImages.slice(0, CONFIRM_PREVIEW_LIMIT));
    let confirmOverflow = $derived(duplicatesStore.selectedCount - confirmPreview.length);

    /** Groups marked whole whose best copy was unmarked when the confirmation opened. */
    let sparedGroups = $state(0);

    /** The confirmation strip may show copies never scrolled to. */
    function handleDelete() {
        if (duplicatesStore.selectedCount === 0 || deleting) return;
        sparedGroups = duplicatesStore.spareWipedGroups();
        confirmOpen = true;
        requestPreviews(confirmPreview.map((img) => img.path));
    }

    async function deleteSelected() {
        deleting = true;
        try {
            const { deleted, failed, outdated, withheld } = await duplicatesStore.deleteSelected();
            if (failed > 0) {
                toast.warning($t('duplicates.deletedPartial', { values: { deleted, failed } }));
            } else if (deleted > 0) {
                toast.success($t('duplicates.deletedCount', { values: { count: deleted } }));
            }
            if (outdated > 0) {
                toast.warning($t('duplicates.outdated', { values: { count: outdated } }));
            }
            if (withheld > 0) {
                toast.warning($t('duplicates.withheld', { values: { count: withheld } }));
            }
            try {
                await galleryStore.syncDirectory();
            } catch (e) {
                console.error('Failed to refresh gallery after delete:', e);
            }
        } catch (e) {
            toast.error($t('toast.deleteFailed'));
            console.error('Delete failed:', e);
        } finally {
            deleting = false;
        }
    }

    function openViewer(group: DuplicateGroup, imagePath = group.images[0].path) {
        viewerTarget = { groupId: group.id, imagePath };
    }
</script>

<!-- Only deletion marks the window busy: a sweep can be interrupted, a deletion cannot. -->
<Modal
    bind:open
    fill
    title={$t('duplicates.title')}
    icon="findDuplicates"
    busy={deleting}
    busyLabel={deleting ? $t('duplicates.deleting') : undefined}
    bind:asideOpen={optionsVisible}
    asideLabel={$t('duplicates.options')}
>
    <div class="duplicates">
        <div class="scan-bar">
            <div class="scan-target">
                <Icon name="folder" size={18} />
                <div class="scan-text">
                    <span class="scan-folder" title={directory}>
                        {folderName || $t('duplicates.noFolder')}
                    </span>
                    <span class="scan-summary">{optionsSummary}</span>
                </div>
            </div>

            <div class="scan-actions">
                <IconButton
                    active={optionsVisible}
                    title={$t('duplicates.options')}
                    onclick={() => (optionsVisible = !optionsVisible)}
                >
                    <Icon name="sliders" size={18} />
                </IconButton>

                {#if duplicatesStore.scanning}
                    <Button variant="ghost" onclick={() => duplicatesStore.cancelScan()}>
                        <Icon name="close" size={16} />
                        <span>{$t('duplicates.stop')}</span>
                    </Button>
                {:else}
                    <Button
                        variant="ghost"
                        class="scan-button"
                        onclick={handleScan}
                        disabled={!directory}
                    >
                        <Icon name="search" size={16} />
                        <span>{$t('duplicates.scan')}</span>
                    </Button>
                {/if}
            </div>
        </div>

        {#if duplicatesStore.scanning}
            <div class="progress" role="status" aria-live="polite">
                <div class="progress-head">
                    <span class="progress-phase">{progressLabel}</span>
                    {#if duplicatesStore.progress && duplicatesStore.progress.total > 0}
                        <span class="progress-counter">
                            {duplicatesStore.progress.current} / {duplicatesStore.progress.total}
                        </span>
                    {/if}
                </div>
                <div
                    class="progress-track"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(progressPercent)}
                >
                    <div class="progress-fill" style:width="{progressPercent}%"></div>
                </div>
            </div>
        {/if}

        {#if duplicatesStore.groups.length > 0}
            <div class="results-head">
                <div class="results-summary">
                    <span class="results-count">
                        {$t('duplicates.found', {
                            values: { count: duplicatesStore.totalDuplicates }
                        })}
                    </span>
                    <span class="results-groups">
                        {$t('duplicates.groupsCount', {
                            values: { count: duplicatesStore.groups.length }
                        })}
                    </span>
                </div>

                <div class="results-actions">
                    <div
                        class="mark-rules"
                        class:applied={duplicatesStore.appliedRule !== null}
                        role="group"
                        aria-labelledby="{uid}-mark-rules"
                    >
                        <span class="mark-rules-caption" id="{uid}-mark-rules">
                            <Icon name="toolWand" size={14} />
                            <span>{$t('duplicates.rules.title')}</span>
                        </span>
                        <Button
                            variant="ghost"
                            size="sm"
                            class={ruleClass('allButBest')}
                            onclick={() => duplicatesStore.selectAllNonBest()}
                        >
                            <Icon name="selectAll" size={14} />
                            <span>{$t('duplicates.selectAll')}</span>
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            class={ruleClass('keepNewest')}
                            title={$t('duplicates.rules.keepNewestHint')}
                            onclick={() =>
                                duplicatesStore.applyRule(
                                    'keepNewest',
                                    markAllButByDate(duplicatesStore.groups, 'newest')
                                )}
                        >
                            <Icon name="dateNewest" size={14} />
                            <span>{$t('duplicates.rules.keepNewest')}</span>
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            class={ruleClass('keepOldest')}
                            title={$t('duplicates.rules.keepOldestHint')}
                            onclick={() =>
                                duplicatesStore.applyRule(
                                    'keepOldest',
                                    markAllButByDate(duplicatesStore.groups, 'oldest')
                                )}
                        >
                            <Icon name="dateOldest" size={14} />
                            <span>{$t('duplicates.rules.keepOldest')}</span>
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            class="{ruleClass('byFolder')} {folderRuleVisible ? 'rule-open' : ''}"
                            onclick={toggleFolderRule}
                        >
                            <Icon name="folder" size={14} />
                            <span>{$t('duplicates.rules.byFolder')}</span>
                        </Button>
                        <span
                            class="rule-undo"
                            class:shown={duplicatesStore.appliedRule !== null}
                            inert={duplicatesStore.appliedRule === null}
                        >
                            <span>
                                <CloseButton
                                    size={24}
                                    title={$t('duplicates.rules.undo')}
                                    onclick={() => duplicatesStore.undoRule()}
                                />
                            </span>
                        </span>
                    </div>

                    <Button
                        variant="ghost"
                        size="sm"
                        onclick={() => openViewer(duplicatesStore.groups[0])}
                    >
                        <Icon name="fullscreen" size={14} />
                        <span>{$t('duplicates.viewer.open')}</span>
                    </Button>
                </div>
            </div>

            {#if folderRuleVisible}
                <div
                    class="folder-rule"
                    role="group"
                    aria-label={$t('duplicates.rules.folderTitle')}
                >
                    <span class="option-label">{$t('duplicates.rules.folderTitle')}</span>
                    <div class="folder-chips">
                        {#each resultFolders as entry (entry.folder)}
                            <ToggleOption
                                active={chosenFolders.has(entry.folder)}
                                title={entry.folder}
                                onclick={() => toggleChosenFolder(entry.folder)}
                            >
                                <span class="folder-chip-name">
                                    {displayNameOf(entry.folder)}
                                </span>
                                <span class="folder-chip-count">{entry.count}</span>
                            </ToggleOption>
                        {/each}
                    </div>
                    <div class="folder-rule-actions">
                        <Button size="sm" icon="close" onclick={toggleFolderRule}>
                            <span>{$t('common.cancel')}</span>
                        </Button>
                        <Button
                            size="sm"
                            variant="primary"
                            icon="check"
                            disabled={chosenFolders.size === 0}
                            onclick={applyFolderRule}
                        >
                            <span>{$t('duplicates.rules.apply')}</span>
                        </Button>
                    </div>
                </div>
            {/if}

            <div class="results">
                <div class="groups">
                    {#each duplicatesStore.groups as group (group.id)}
                        {@const mark = matchBadge(group.matchType, group.similarity, $t)}
                        <section class="group">
                            <header class="group-head">
                                <span class="group-badge group-badge-{group.matchType}">
                                    <Icon name={mark.icon} size={13} strokeWidth={2.5} />
                                    <span>{mark.label}</span>
                                </span>
                                <span class="group-count">
                                    {group.images.length}
                                    {$t('duplicates.images', {
                                        values: { count: group.images.length }
                                    })}
                                </span>
                                <IconButton
                                    size="sm"
                                    title={$t('duplicates.viewer.openGroup')}
                                    onclick={() => openViewer(group)}
                                >
                                    <Icon name="fullscreen" size={15} />
                                </IconButton>
                            </header>

                            <div class="tiles">
                                {#each group.images as img (img.path)}
                                    {@const preview = duplicatesStore.previewOf(img.path)}
                                    <button
                                        use:previewOnApproach={img.path}
                                        class="tile"
                                        class:selected={duplicatesStore.isSelected(img.path)}
                                        class:keep={img.isBest}
                                        aria-pressed={duplicatesStore.isSelected(img.path)}
                                        onclick={() => duplicatesStore.toggleSelection(img.path)}
                                        ondblclick={() => openViewer(group, img.path)}
                                    >
                                        <span class="tile-frame">
                                            {#if preview}
                                                <img src={preview} alt={img.name} />
                                            {:else}
                                                <span class="tile-spinner"></span>
                                            {/if}

                                            {#if img.isBest}
                                                <span class="tile-tag tile-tag-keep">
                                                    <Icon name="check" size={11} strokeWidth={3} />
                                                    <span>{$t('duplicates.best')}</span>
                                                </span>
                                            {/if}
                                            {#if duplicatesStore.isSelected(img.path)}
                                                <span class="tile-tag tile-tag-delete">
                                                    <Icon
                                                        name="delete"
                                                        size={12}
                                                        strokeWidth={2.5}
                                                    />
                                                </span>
                                            {/if}
                                        </span>

                                        <span class="tile-name" title={img.path}>{img.name}</span>
                                        <span class="tile-meta">
                                            {#if img.width > 0 && img.height > 0}
                                                {img.width}×{img.height} ·
                                            {/if}
                                            {formatFileSize(img.size, $locale ?? undefined)}
                                        </span>
                                    </button>
                                {/each}
                            </div>
                        </section>
                    {/each}
                </div>

                <!-- A hidden bar stays in the markup, inert, so it can animate out. -->
                <div class="selection-bar" class:shown={hasSelection} inert={!hasSelection}>
                    <div class="selection-block selection-summary">
                        <span class="selection-count">
                            {$t('duplicates.selectedCount', {
                                values: { count: duplicatesStore.selectedCount }
                            })}
                        </span>
                        <span class="selection-size">
                            {formatFileSize(duplicatesStore.selectedBytes, $locale ?? undefined)}
                        </span>
                        <CloseButton
                            size={28}
                            title={$t('duplicates.clearSelection')}
                            onclick={() => duplicatesStore.clearSelection()}
                        />
                    </div>
                    <div class="selection-block">
                        <Button
                            variant="danger"
                            size="sm"
                            icon="delete"
                            onclick={handleDelete}
                            disabled={deleting}
                        >
                            {$t('duplicates.deleteSelected')}
                        </Button>
                    </div>
                </div>
            </div>
        {:else if !duplicatesStore.scanning}
            <div class="empty">
                <Icon
                    name={scanCompleted ? 'check' : 'findDuplicates'}
                    size={40}
                    strokeWidth={1.5}
                />
                <p class="empty-title">
                    {scanCompleted ? $t('duplicates.noResults') : $t('duplicates.idleTitle')}
                </p>
                <p class="empty-hint">
                    {scanCompleted ? $t('duplicates.noResultsHint') : $t('duplicates.idleHint')}
                </p>
            </div>
        {/if}
    </div>

    {#snippet aside()}
        <div class="options">
            <header class="options-head">
                <Icon name="sliders" size={16} />
                <span class="options-title">{$t('duplicates.options')}</span>
                <CloseButton size={28} onclick={() => (optionsVisible = false)} />
            </header>

            <section class="option">
                <span class="modal-caption">{$t('duplicates.method')}</span>
                <ToggleGroup
                    value={duplicateSettings.hashMethod}
                    label={$t('duplicates.method')}
                    fill
                    prominent
                    onchange={(hashMethod: DuplicateHashMethod) =>
                        settingsStore.updateDuplicates({ hashMethod })}
                >
                    {#each METHODS as method (method.value)}
                        <ToggleOption value={method.value}>
                            <Icon name={method.icon} size={14} />
                            <span>{$t(`duplicates.${method.key}`)}</span>
                        </ToggleOption>
                    {/each}
                </ToggleGroup>
                {#if selectedMethod}
                    <span class="option-hint">{$t(`duplicates.${selectedMethod.key}Hint`)}</span>
                {/if}
            </section>

            <div class="options-row">
                <div
                    class="threshold-slot"
                    class:shown={thresholdApplies}
                    inert={!thresholdApplies}
                >
                    <section class="option threshold">
                        <div class="threshold-head">
                            <span class="modal-caption">{$t('duplicates.threshold')}</span>
                            <span class="threshold-value">
                                {duplicateSettings.similarityThreshold}<small>%</small>
                            </span>
                        </div>
                        <Slider
                            value={duplicateSettings.similarityThreshold}
                            min={50}
                            max={100}
                            step={1}
                            label={$t('duplicates.threshold')}
                            showLabel={false}
                            ticks={THRESHOLD_TICKS}
                            format={(value) => `${value}%`}
                            onchange={(value) =>
                                settingsStore.setDuplicateSimilarityThreshold(value)}
                        />
                        <span class="option-hint">{$t('duplicates.thresholdHint')}</span>
                    </section>
                </div>

                <section class="option">
                    <span class="modal-caption">{$t('duplicates.minSize')}</span>
                    <ToggleGroup
                        value={duplicateSettings.minFileSize}
                        label={$t('duplicates.minSize')}
                        fill
                        textIndicator
                        onchange={(value: number) => settingsStore.setDuplicateMinFileSize(value)}
                    >
                        {#each MIN_SIZE_OPTIONS as bytes (bytes)}
                            <ToggleOption value={bytes}>{minSizeLabel(bytes)}</ToggleOption>
                        {/each}
                    </ToggleGroup>
                </section>

                <section class="option subfolders" class:on={duplicateSettings.includeSubfolders}>
                    <span class="subfolders-icon">
                        <Icon name="subfolders" size={18} />
                    </span>
                    <Switch
                        checked={duplicateSettings.includeSubfolders}
                        label={$t('duplicates.includeSubfolders')}
                        description={$t('duplicates.includeSubfoldersHint')}
                        onchange={(includeSubfolders) =>
                            settingsStore.updateDuplicates({ includeSubfolders })}
                    />
                </section>
            </div>
        </div>
    {/snippet}
</Modal>

<ConfirmDialog
    bind:open={confirmOpen}
    title={$t('dialogs.deleteDuplicatesTitle')}
    message={$t('dialogs.deleteDuplicatesMessage', {
        values: {
            count: duplicatesStore.selectedCount,
            size: formatFileSize(duplicatesStore.selectedBytes, $locale ?? undefined)
        }
    })}
    confirmLabel={$t('dialogs.confirmDelete')}
    icon="delete"
    onconfirm={deleteSelected}
>
    <div class="confirm-strip">
        {#each confirmPreview as img (img.path)}
            {@const preview = duplicatesStore.previewOf(img.path)}
            <span class="confirm-thumb" title={img.name}>
                {#if preview}
                    <img src={preview} alt={img.name} />
                {:else}
                    <Icon name="image" size={18} strokeWidth={1.5} />
                {/if}
            </span>
        {/each}
        {#if confirmOverflow > 0}
            <span class="confirm-more">+{confirmOverflow}</span>
        {/if}
    </div>
    {#if sparedGroups > 0}
        <p class="confirm-warning" role="alert">
            <Icon name="alert" size={16} />
            <span>{$t('duplicates.sparedBest', { values: { count: sparedGroups } })}</span>
        </p>
    {/if}
</ConfirmDialog>

{#if viewerTarget}
    <DuplicatesViewer
        groupId={viewerTarget.groupId}
        imagePath={viewerTarget.imagePath}
        onClose={closeViewer}
        onStripShown={showViewerStrip}
    />
{/if}

<style>
    /* Width cap: on a 4K monitor the tiles of a small group would spread to the edges. */
    .duplicates {
        display: flex;
        flex-direction: column;
        gap: var(--space-lg);
        flex: 1 1 auto;
        min-height: 0;
        width: min(1440px, calc(90vw * var(--modal-unzoom, 1) - 2 * var(--space-lg)));
        overflow-y: auto;
    }

    .duplicates > :not(.results) {
        flex-shrink: 0;
    }

    .scan-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-lg);
        flex-wrap: wrap;
    }

    .scan-target {
        display: flex;
        align-items: center;
        gap: var(--space-md);
        min-width: 0;
        color: var(--text-secondary);
    }

    .scan-text {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        min-width: 0;
    }

    .scan-folder,
    .scan-summary {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .scan-folder {
        font-size: var(--font-lg);
        font-weight: var(--weight-medium);
        color: var(--text-primary);
    }

    .scan-summary {
        font-size: var(--font-sm);
        color: var(--text-muted);
    }

    /* A checked toggle is a well, not the accent, which is white in the dark theme. */
    .scan-actions {
        --icon-btn-bg-active: var(--modal-well);
        --icon-btn-fg-active: var(--text-primary);
        --btn-ghost-fg: var(--text-primary);

        display: flex;
        align-items: center;
        gap: var(--space-2xs);
    }

    .options {
        display: flex;
        flex-direction: column;
        gap: var(--space-xl);
        padding: var(--space-md) var(--space-lg) var(--space-lg);
        container-type: inline-size;
    }

    .options-head {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        color: var(--text-secondary);
    }

    .options-title {
        flex: 1;
        font-size: var(--font-lg);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }

    .option {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .options-row {
        display: flex;
        flex-direction: column;
        gap: var(--space-xl);
    }

    /* A hidden threshold leaves the grid so it does not keep an empty column. */
    @container (min-width: 760px) {
        .options-row {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
            align-items: start;
        }

        .options-row .threshold-slot {
            margin-block-start: 0;
        }

        .options-row .threshold-slot:not(.shown) {
            display: none;
        }
    }

    .option-label {
        font-size: var(--font-lg);
        color: var(--text-primary);
    }

    .option-hint {
        font-size: var(--font-sm);
        color: var(--text-muted);
    }

    /* The threshold collapses in place; removing it from the markup makes the panel jump. */
    .threshold-slot {
        display: grid;
        grid-template-rows: 0fr;
        margin-block-start: calc(-1 * var(--space-xl));
        opacity: 0;
        transition:
            grid-template-rows var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
            margin var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
            opacity var(--duration-slow);
    }

    .threshold-slot.shown {
        grid-template-rows: 1fr;
        margin-block-start: 0;
        opacity: 1;
    }

    .threshold {
        min-height: 0;
        overflow: hidden;
    }

    .threshold-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
    }

    .threshold-value {
        font-size: var(--font-2xl);
        font-weight: var(--weight-semibold);
        font-variant-numeric: tabular-nums;
        color: var(--text-primary);
        line-height: 1;
    }

    .threshold-value small {
        margin-left: 1px;
        font-size: var(--font-md);
        font-weight: var(--weight-medium);
        color: var(--text-muted);
    }

    .subfolders {
        flex-direction: row;
        align-items: center;
        gap: var(--space-md);
        padding: var(--space-md);
        border-radius: var(--radius-lg);
        background: var(--modal-well);
        color: var(--text-secondary);
        transition: color var(--duration-base);
    }

    .subfolders.on {
        color: var(--text-primary);
    }

    .subfolders :global(.switch-row) {
        flex: 1;
        min-width: 0;
    }

    .subfolders-icon {
        display: flex;
        flex-shrink: 0;
    }

    .progress {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .progress-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: var(--space-sm);
        font-size: var(--font-md);
    }

    .progress-phase {
        color: var(--text-primary);
    }

    .progress-counter {
        color: var(--text-muted);
        font-variant-numeric: tabular-nums;
    }

    .progress-track {
        height: 4px;
        border-radius: var(--radius-pill);
        background: var(--modal-well);
        overflow: hidden;
    }

    .progress-fill {
        height: 100%;
        background: var(--accent);
        transition: width var(--duration-slow);
    }

    .results-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
        flex-wrap: wrap;
    }

    .results-summary {
        display: flex;
        align-items: baseline;
        gap: var(--space-sm);
    }

    .results-count {
        font-size: var(--font-xl);
        color: var(--text-primary);
        font-weight: var(--weight-semibold);
    }

    .results-groups {
        font-size: var(--font-md);
        color: var(--text-muted);
    }

    .results-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-sm);
    }

    .mark-rules {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-3xs);
    }

    .mark-rules-caption {
        display: inline-flex;
        align-items: center;
        gap: var(--space-xs);
        padding: 0 var(--space-sm);
        font-size: var(--font-xs);
        font-weight: var(--weight-semibold);
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--text-muted);
        transition: color var(--duration-base);
    }

    .mark-rules.applied .mark-rules-caption {
        color: var(--text-secondary);
    }

    .mark-rules :global(.rule-open),
    .mark-rules :global(.rule-applied) {
        color: var(--text-primary);
        font-weight: var(--weight-semibold);
    }

    .rule-undo {
        display: grid;
        grid-template-columns: 0fr;
        opacity: 0;
        transition:
            grid-template-columns var(--duration-slow) cubic-bezier(0.16, 1, 0.3, 1),
            opacity var(--duration-base);
    }

    .rule-undo.shown {
        grid-template-columns: 1fr;
        opacity: 1;
    }

    .rule-undo > :global(*) {
        min-width: 0;
        overflow: hidden;
    }

    .folder-rule {
        --toggle-bg-active: transparent;
        --toggle-bg-hover: transparent;

        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        padding: var(--space-lg);
        border-radius: var(--radius-lg);
        background: var(--modal-well);
    }

    .folder-chips {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-xs);
    }

    .folder-chip-name {
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .folder-chip-count {
        margin-left: var(--space-xs);
        color: var(--text-muted);
        font-variant-numeric: tabular-nums;
    }

    .folder-rule-actions {
        display: flex;
        justify-content: flex-end;
        gap: var(--space-sm);
    }

    /* Minimum height: in a short window the whole window scrolls instead of squeezing the list. */
    .results {
        position: relative;
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: min(240px, 40vh);
    }

    /* Bottom room for the selection bar. */
    .groups {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding-right: var(--space-2xs);
        padding-bottom: calc(var(--space-3xl) + var(--space-xl));
    }

    .group {
        border-radius: var(--radius-lg);
        background: var(--modal-well);
        padding: var(--space-md);
        /* Group heights vary, so the intrinsic size is only a scrollbar hint. */
        content-visibility: auto;
        contain-intrinsic-size: auto 220px;
    }

    .group-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-md);
        margin-bottom: var(--space-md);
    }

    .group-badge {
        display: inline-flex;
        align-items: center;
        gap: var(--space-2xs);
        padding: var(--space-3xs) var(--space-sm);
        border-radius: var(--radius-pill);
        font-size: var(--font-sm);
        font-weight: var(--weight-medium);
        /* A border, not a fill: `--danger` and related tokens are text colors. */
        border: 1px solid currentColor;
    }

    .group-badge-exact {
        color: var(--danger);
    }

    .group-badge-pixels {
        color: var(--warning);
    }

    .group-badge-similar {
        color: var(--text-secondary);
    }

    .group-count {
        flex: 1;
        font-size: var(--font-sm);
        color: var(--text-muted);
    }

    .tiles {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
        gap: var(--space-md);
    }

    .tile {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
        padding: var(--space-sm);
        border: 1px solid transparent;
        border-radius: var(--radius-lg);
        background: transparent;
        cursor: pointer;
        text-align: left;
        transition:
            background-color var(--duration-base),
            border-color var(--duration-base);
    }

    .tile:hover {
        background: var(--modal-well-hover);
    }

    .tile.keep {
        border-color: var(--success);
    }

    .tile.selected {
        border-color: var(--danger);
        background: color-mix(in srgb, var(--danger) 10%, transparent);
    }

    .tile-frame {
        position: relative;
        display: block;
        width: 100%;
        aspect-ratio: 1;
        border-radius: var(--radius-md);
        overflow: hidden;
        background: var(--modal-bg);
    }

    .tile-frame img {
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .tile-tag {
        position: absolute;
        top: var(--space-2xs);
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: var(--space-3xs) var(--space-xs);
        border-radius: var(--radius-pill);
        font-size: var(--font-2xs);
        font-weight: var(--weight-semibold);
    }

    /* Badges sit on the image: fill plus white text reads in both themes. */
    .tile-tag-keep {
        left: var(--space-2xs);
        background: var(--success);
        color: var(--on-dark-strong);
    }

    .tile-tag-delete {
        right: var(--space-2xs);
        padding: var(--space-3xs);
        background: var(--danger-surface);
        color: var(--on-dark-strong);
    }

    .tile-spinner {
        position: absolute;
        top: 50%;
        left: 50%;
        width: 20px;
        height: 20px;
        margin: -10px 0 0 -10px;
        border: 2px solid var(--border);
        border-top-color: var(--text-secondary);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .tile-name {
        font-size: var(--font-sm);
        color: var(--text-primary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .tile-meta {
        font-size: var(--font-2xs);
        color: var(--text-muted);
        font-variant-numeric: tabular-nums;
    }

    .empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-sm);
        padding: var(--space-3xl) var(--space-lg);
        color: var(--text-muted);
        text-align: center;
    }

    .empty-title {
        margin: 0;
        font-size: var(--font-lg);
        color: var(--text-primary);
    }

    .empty-hint {
        margin: 0;
        font-size: var(--font-md);
        max-width: 42ch;
    }

    /* Blocks float over the list so showing them does not shift groups under the cursor. */
    .selection-bar {
        --selection-bar-inset: var(--space-md);

        position: absolute;
        left: var(--selection-bar-inset);
        right: var(--selection-bar-inset);
        bottom: var(--selection-bar-inset);
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: var(--space-md);
        pointer-events: none;
        opacity: 0;
        visibility: hidden;
        /* Further than the inset, the hidden bar overflows and adds a scrollbar. */
        translate: 0 var(--selection-bar-inset);
        transition:
            opacity var(--duration-slow),
            translate var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
            visibility 0s linear var(--duration-slower);
    }

    .selection-bar.shown {
        opacity: 1;
        visibility: visible;
        translate: 0 0;
        transition-delay: 0s;
    }

    .selection-block {
        display: flex;
        align-items: center;
        padding: var(--space-xs);
        border-radius: var(--radius-xl);
        background: var(--modal-bg);
        box-shadow:
            0 0 0 1px var(--modal-edge),
            var(--shadow-lg);
        pointer-events: auto;
    }

    .selection-summary {
        gap: var(--space-sm);
        padding-left: var(--space-lg);
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
    }

    .selection-count {
        font-size: var(--font-lg);
        font-weight: var(--weight-semibold);
        color: var(--text-primary);
    }

    .selection-size {
        font-size: var(--font-md);
        color: var(--text-muted);
    }

    .confirm-strip {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--space-xs);
    }

    .confirm-thumb {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 44px;
        height: 44px;
        border-radius: var(--radius-md);
        overflow: hidden;
        background: var(--modal-well);
        color: var(--text-muted);
    }

    .confirm-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .confirm-more {
        padding: 0 var(--space-xs);
        font-size: var(--font-md);
        color: var(--text-secondary);
        font-variant-numeric: tabular-nums;
    }

    .confirm-warning {
        display: flex;
        align-items: flex-start;
        gap: var(--space-sm);
        margin: 0;
        padding: var(--space-sm) var(--space-md);
        border: 1px solid currentColor;
        border-radius: var(--radius-lg);
        color: var(--danger);
        font-size: var(--font-md);
        line-height: 1.4;
    }

    .confirm-warning :global(svg) {
        flex-shrink: 0;
        margin-top: 1px;
    }
</style>
