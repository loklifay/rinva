<script lang="ts">
    import { Button, Icon, Modal, ProgressBar } from '#lib/components/ui/index.js';
    import { flushSync, onMount, onDestroy, untrack } from 'svelte';
    import { registerDesignerLeave } from '#lib/services/designer-leave.js';
    import { fade } from 'svelte/transition';
    import { motionDuration } from '#lib/motion.js';
    import { locale, t } from '#lib/i18n/index.js';
    import { designerStore } from '#lib/stores/designer.svelte.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { matchesShortcut as matchShortcut } from '#lib/services/keyboard/index.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
    import { toast } from '#lib/stores/toast.svelte.js';
    import {
        errorText,
        isBackendError,
        isContentWouldBeLost,
        isUnsupportedFormat
    } from '#lib/errors.js';
    import { open } from '@tauri-apps/plugin-dialog';
    import { saveImageFilters } from '#lib/services/extensions.js';
    import { getCurrentWindow } from '@tauri-apps/api/window';
    import {
        LINKED_FILES_EVENT,
        abortTimelapse,
        addTimelapseFrame,
        beginTimelapse,
        destinationRevision,
        finishTimelapse,
        readClipboardImage,
        saveDesignerImage,
        toggleWindowFullscreen,
        watchContentFillProgress,
        watchLinkedFiles,
        type FileRevision
    } from '#lib/services/tauri/index.js';
    import type { ConflictOperation } from '#lib/stores/conflict.svelte.js';
    import { registerDraftCleanup } from '#lib/stores/designerSession.svelte.js';
    import { sourceBudget } from './documentBudget';
    import { createDraftKeeper } from './draftKeeper';
    import {
        embedLinkedLayer,
        layerLink,
        linkedPaths,
        relinkLayer,
        updateLinkedLayers
    } from './linkedFiles';
    import { formatFileSize } from '#lib/utils.js';
    import ReferenceWindow from './ReferenceWindow.svelte';
    import { referenceWindows } from './referenceWindows.svelte';
    import type { ReferenceSource } from './designerMenus';
    import { pngToCanvas } from './png';
    import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
    import { logError } from '#lib/services/diagnostics.js';
    import {
        chooseSaveTarget,
        writeResolvingConflict,
        type SaveTarget
    } from '#lib/services/file-transfer.svelte.js';
    import { listen, type UnlistenFn } from '@tauri-apps/api/event';
    import { createListeners } from '#lib/services/listeners.js';
    import DesignerHeader from './DesignerHeader.svelte';
    import DesignerToolbar from './DesignerToolbar.svelte';
    import FloatingPanel from './FloatingPanel.svelte';
    import ColorPickerPopup from './ColorPickerPopup.svelte';
    import DesignerCanvas from './DesignerCanvas.svelte';
    import DesignerTopBar from './DesignerTopBar.svelte';
    import DesignerStatusBar from './DesignerStatusBar.svelte';
    import DesignerRightPanel from './DesignerRightPanel.svelte';
    import DesignerCompare from './DesignerCompare.svelte';
    import FillDialog from './FillDialog.svelte';
    import ImageSizeDialog from './ImageSizeDialog.svelte';
    import CanvasSizeDialog from './CanvasSizeDialog.svelte';
    import RotateDialog from './RotateDialog.svelte';
    import SelectionModifyDialog from './SelectionModifyDialog.svelte';
    import ColorRangeDialog from './ColorRangeDialog.svelte';
    import type { ColorRangeTarget } from './colorRange';
    import type { RefineEdgeTargets } from './selection/refineEdge';
    import NameDialog from './NameDialog.svelte';
    import { designerLibrary } from './designerLibrary.svelte';
    import { flattenRegion } from './patterns';
    import { tipFromPixels } from './brushTips';
    import { uniquePresetName } from './brushPresets';
    import type { SelectionModifyKind } from './selection';
    import {
        defaultFillOptions,
        fillColor,
        fillDamage,
        fillLayerWithColor,
        fillLayerWithContent,
        type FillOptions
    } from './fill';
    import type {
        CanvasApi,
        ColorPickRequest,
        HistoryActionOptions,
        HistorySnapshot,
        GlobalLight,
        Layer,
        LayerStyle,
        PngBytes,
        SelectionData,
        SmartObjectData
    } from '#lib/types/designer.js';
    import { isStyleActive, sameGlobalLight } from './layerStyleFormat';
    import { getTool, FlipTool, TransformTool, type ToolContext } from './tools';
    import { snapshotComposite } from './canvasCompositor';
    import { selectionBounds } from './selection';
    import { TOOL_OPTIONS, cycledToolForShortcut, toolForShortcut } from './toolDefs';
    import * as layerOps from './layerOps.svelte';
    import * as smartObjectOps from './smartObjectOps';
    import * as colorizeOps from './colorizeOps';
    import type { ColorizeOp } from './colorizeOps';
    import {
        canConvertToSmartObject,
        smartFilterOf,
        type PendingSmartFilter
    } from './smartObjectOps';
    import { MAX_SMART_FILTERS, isSmartFilterCorrection } from './smartObjects';
    import SmartFilterBlendDialog from './SmartFilterBlendDialog.svelte';
    import { decodeFileImage, isPlaceableFile, placeFileFilters } from './placeFile';
    import { pathKey, samePath, splitExtension } from '#lib/paths.js';
    import ExportDialog from './ExportDialog.svelte';
    import {
        exportPath,
        exportPng,
        exportQuality,
        exportSize,
        type CompositeSnapshot,
        type ExportOptions
    } from './exportImage';
    import {
        lazyComponent,
        type LazyComponent
    } from '#lib/components/viewer/lazyComponent.svelte.js';
    import {
        defaultTimelapseOptions,
        playTimelapse,
        timelapseDelays,
        timelapseDoneMessage,
        timelapseExtension,
        timelapsePath,
        timelapseSize,
        timelapseSteps,
        type TimelapseOptions,
        type TimelapsePhase
    } from './timelapse';
    import { drawFitted } from './canvasCompositor';
    import {
        carriedMetadata,
        documentSavePayload,
        writeDocumentImage,
        type DocumentWrite
    } from './documentSave';
    import { placesSmartObject, type CanvasResizeOptions } from './documentOps';
    import { isVectorLayer } from './vectorLayers';
    import { arrangeLayers, type ArrangeRequest } from './layerAlign';
    import {
        PROJECT_EXTENSION,
        discardRecovery,
        setAsideRecovery,
        onlyProjectKeeps,
        readProject,
        readRecovery,
        recoveryOrigin,
        recoveryTimestamp,
        saveProject,
        saveRecovery
    } from './project';
    import { ProjectFormatError } from './projectFormat';
    import { objectSelectionStatus, pluginAvailable } from './objectSelection';
    import AdjustmentDialog from './adjustments/AdjustmentDialog.svelte';
    import { createLiveCorrection } from './liveCorrection';
    import { documentPick } from './documentPick.svelte';
    import { uiScale } from '#lib/stores/uiScale.svelte.js';
    import EffectsDialog from './effects/EffectsDialog.svelte';
    import { defaultAdjustment } from './adjustments';
    import { isInstantAdjustment } from './adjustments/types';
    import { defaultFilter, isFilterKind } from './filters';
    import {
        correctionLabelKey,
        defaultCorrection,
        type Correction,
        type CorrectionKind
    } from './corrections';
    import { recordOnceDone, recorder } from './actions/recorder.svelte';
    import {
        executeStep,
        playSteps,
        type ExportCommand,
        type PlaybackHost
    } from './actions/playback';
    import { describeStep, type ActionStep, type StepCommand } from './actions/steps';
    import { defaultFill } from './fills';
    import {
        commandForKey,
        guardCommands,
        runExclusive,
        whenIdle,
        type DesignerCommands
    } from './designerCommands';
    import {
        containKeydown,
        controlOwnsKey,
        focusedPanelElement,
        isTextField,
        startsHandHold
    } from './designerKeys';
    import { OpacityDigits, digitOf, steppedBrushSize, steppedHardness } from './toolOptionKeys';
    import { EdgeDock } from './edgeDock.svelte';

    interface Props {
        imageData: string;
        imagePath: string;
        imageRevision?: FileRevision | null;
        /** Name shown to the user; for a clipboard snapshot it is not a file name. */
        imageName: string;
        /** The image is a copy in the app cache: it is never overwritten or saved next to. */
        readOnly?: boolean;
        downscaled?: boolean;
        width: number;
        height: number;
        onExit?: () => void;
    }

    let {
        imageData,
        imagePath,
        imageRevision = null,
        imageName,
        readOnly = false,
        downscaled = false,
        width,
        height,
        onExit
    }: Props = $props();

    let showExitConfirm = $state(false);
    let showCompare = $state(false);
    let showFill = $state(false);
    let showImageSize = $state(false);
    let showCanvasSize = $state(false);
    let showRotate = $state(false);
    let showEffects = $state(false);
    let showExport = $state(false);
    let showTimelapse = $state(false);
    let timelapseOptions = $state<TimelapseOptions>(defaultTimelapseOptions());
    let timelapsePhase = $state<TimelapsePhase | null>(null);
    let timelapseProgress = $state<number | undefined>(undefined);
    let timelapseCancelled = false;
    /** Open adjustment or filter of the active layer; `null` when no dialog is open. */
    let adjustmentKind = $state<CorrectionKind | null>(null);
    /** Selection modification being asked for; `null` when the dialog is closed. */
    let modifyKind = $state<SelectionModifyKind | null>(null);
    let colorRangeTarget = $state<ColorRangeTarget | null>(null);
    /** Outputs available to the open Select and Mask dialog; `null` when it is closed. */
    let refineEdgeTargets = $state<RefineEdgeTargets | null>(null);
    let showSaveSelection = $state(false);
    /** What is being defined from the selection: the open pattern or brush name dialog. */
    let defining = $state<'pattern' | 'brush' | null>(null);
    /** Layer whose style is edited; `null` when the dialog is closed. */
    let styleLayerId = $state<string | null>(null);
    /** Layer style at dialog open time; Cancel and Reset restore it. */
    let styleBackup: LayerStyle | null = null;
    let revertStylePreview: (() => void) | null = null;
    let lightBackup: GlobalLight = designerStore.state.globalLight;

    /** Rarely used dialogs stay out of the designer chunk and load on first open. */
    const layerStyleDialog = lazyComponent(() => import('./LayerStyleDialog.svelte'));
    const refineEdgeDialog = lazyComponent(() => import('./RefineEdgeDialog.svelte'));
    const timelapseDialog = lazyComponent(() => import('./TimelapseDialog.svelte'));

    /** A dialog whose chunk failed to load is closed with `close`. The next open retries. */
    function loadDialog(dialog: LazyComponent<unknown>, close: () => void): void {
        void untrack(() => dialog.ensure()).then((loaded) => {
            if (loaded) return;
            close();
            toast.error($t('toast.windowLoadFailed'));
        });
    }

    $effect(() => {
        if (styleLayerId) loadDialog(layerStyleDialog, () => closeStyleDialog(false));
    });
    $effect(() => {
        if (refineEdgeTargets) loadDialog(refineEdgeDialog, closeRefineEdge);
    });
    $effect(() => {
        if (showTimelapse) loadDialog(timelapseDialog, () => (showTimelapse = false));
    });

    /** Adjustment layer whose adjustment itself is edited. */
    let adjustmentLayerId = $state<string | null>(null);
    /** Layer adjustment at dialog open time; cancelling restores it. */
    let adjustmentLayerBackup: Correction | null = null;
    let revertAdjustmentPreview: (() => void) | null = null;
    /** Layer created for this dialog; cancelling removes it. */
    let newAdjustmentLayer: layerOps.PendingAdjustmentLayer | null = null;

    /** Smart filter whose parameters are edited in the adjustment dialog. */
    let smartFilterEdit = $state<{ layerId: string; filterId: string } | null>(null);
    /** Smart object at dialog open time; cancelling restores it. */
    let smartFilterBackup: SmartObjectData | null = null;
    let revertSmartFilterPreview: (() => void) | null = null;
    /** Filter added for this dialog; cancelling removes it. */
    let newSmartFilter: PendingSmartFilter | null = null;
    /** Smart filter whose blend mode and opacity are edited. */
    let smartBlendEdit = $state<{ layerId: string; filterId: string } | null>(null);
    let smartBlendBackup: SmartObjectData | null = null;
    let revertSmartBlendPreview: (() => void) | null = null;

    const editedLayerAdjustment = $derived(
        designerStore.state.layers.find((layer) => layer.id === adjustmentLayerId)?.adjustment ??
            (smartFilterEdit
                ? smartFilterOf(smartFilterEdit.layerId, smartFilterEdit.filterId)?.correction
                : null) ??
            null
    );
    const blendedSmartFilter = $derived(
        smartBlendEdit ? smartFilterOf(smartBlendEdit.layerId, smartBlendEdit.filterId) : null
    );
    /**
     * A dialog is writing values the user has not accepted yet. The draft must not store them, and
     * nothing else may edit the layers, since cancelling restores whole objects.
     */
    const previewing = $derived(
        styleLayerId !== null ||
            adjustmentLayerId !== null ||
            adjustmentKind !== null ||
            smartFilterEdit !== null ||
            smartBlendEdit !== null
    );
    /** Project that opens if the user agrees to discard the current one. */
    let pendingProject = $state<string | null>(null);
    /** Time the found autosave draft was written; `null` when there is no draft. */
    let recoverySavedAt = $state<number | null>(null);
    let autosaveTimer: ReturnType<typeof setInterval> | null = null;
    /** A draft write is in progress, so a slow document does not stack writes. */
    let autosaveBusy = false;
    /** Downscaled document copy for the navigator and histogram. */
    let navigatorPreview = $state.raw<OffscreenCanvas | null>(null);

    /**
     * Visible part of the document, derived by the canvas from the view and window.
     */
    const navigatorViewport = $derived.by(() => {
        void designerStore.view();
        return canvasApi?.viewport() ?? null;
    });

    /**
     * Designer zoom in CSS pixels per document pixel; it is rescaled when the UI scale changes
     * so the document keeps its on-screen size.
     */
    let drawnUnderZoom = untrack(() => uiScale.current);
    $effect(() => {
        const zoom = uiScale.current;
        if (zoom === drawnUnderZoom) return;
        const ratio = drawnUnderZoom / zoom;
        drawnUnderZoom = zoom;
        untrack(() => designerStore.setZoom(designerStore.state.zoom * ratio));
    });

    /** The navigator and histogram copy is taken per history step, not per frame. */
    $effect(() => {
        void designerStore.state.historyIndex;
        void designerStore.state.layers.length;
        const api = canvasApi;
        if (!api) {
            navigatorPreview = null;
            return;
        }
        let stale = false;
        void api.getThumbnail().then((thumbnail) => {
            if (!stale) navigatorPreview = thumbnail;
        });
        return () => {
            stale = true;
        };
    });
    let fillBusy = $state(false);
    let fillProgress = $state<number | undefined>(undefined);
    let fillRequestId: number | null = null;
    let fillProgressUnlisten: UnlistenFn | null = null;
    let fillOptions = $state<FillOptions>(defaultFillOptions());
    let canvasApi = $state<CanvasApi | undefined>();
    let panelsHidden = $state(false);
    let isFullscreen = $state(false);
    let onnxPluginLoaded = $state(false);
    const leftDock = new EdgeDock();
    const rightDock = new EdgeDock();
    let rightPanelTab = $state<
        'layers' | 'correction' | 'color' | 'history' | 'properties' | 'histogram' | undefined
    >();

    const AUTO_HIDE_EDGE = 60;

    let colorPicker = $state<ColorPickRequest | null>(null);

    function pickSwatchColor(target: 'foreground' | 'background', anchor: DOMRect) {
        const foreground = target === 'foreground';
        colorPicker = {
            title: foreground ? $t('designer.colors.foreground') : $t('designer.colors.background'),
            anchor,
            read: () =>
                foreground
                    ? designerStore.state.foregroundColor
                    : designerStore.state.backgroundColor,
            apply: (color) =>
                foreground
                    ? designerStore.setForegroundColor(color)
                    : designerStore.setBackgroundColor(color)
        };
    }
    let header: DesignerHeader | undefined = $state();
    let root: HTMLDivElement | undefined = $state();
    let rightPanelWrapper: HTMLDivElement | undefined = $state();

    $effect(() => {
        const element = root;
        if (!element) return;
        return containKeydown(element);
    });

    /** Auto-hide waits while the cursor is over a visible panel. */
    function pointerOver(element: Element | null | undefined, e: MouseEvent): boolean {
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return (
            e.clientX >= rect.left &&
            e.clientX <= rect.right &&
            e.clientY >= rect.top &&
            e.clientY <= rect.bottom
        );
    }

    function handleDesignerMouseMove(e: MouseEvent) {
        const ds = settingsStore.state.designer;
        if (panelsHidden) return;

        if (ds.autoHideLeftPanel) {
            const overToolbar =
                !leftDock.hidden && pointerOver(root?.querySelector('.floating-panel.toolbar'), e);
            if (e.clientX <= AUTO_HIDE_EDGE || overToolbar) leftDock.reveal();
            else leftDock.leave(ds.autoHideDelay);
        }

        if (ds.autoHideRightPanel) {
            const overPanel =
                !rightDock.hidden &&
                pointerOver(rightPanelWrapper?.querySelector('.right-panel'), e);
            if (e.clientX >= window.innerWidth - AUTO_HIDE_EDGE || overPanel) rightDock.reveal();
            else rightDock.leave(ds.autoHideDelay);
        }
    }

    function getToolContext(): ToolContext | null {
        return (canvasApi?.getToolContext?.() as ToolContext) ?? null;
    }

    /**
     * Swallows keys before the command dispatcher while a long operation runs.
     */
    function handleKeyDown(e: KeyboardEvent) {
        if (e.altKey && e.key === 'F4') return;
        // Capture-phase listener; an open menu handles keys itself.
        if (contextMenuStore.state.visible) return;
        if (controlOwnsKey(e, root)) return;
        e.stopImmediatePropagation();
        if (designerStore.state.isProcessing) {
            e.preventDefault();
            return;
        }

        const sc = settingsStore.state.designer.shortcuts;

        if (e.key === 'Escape' && canvasApi?.cancelViewRotation()) {
            e.preventDefault();
            return;
        }
        if (rotateHold?.code === e.code) {
            e.preventDefault();
            return;
        }

        const editing = isTextField(document.activeElement);
        const tool = getTool(designerStore.state.currentTool);
        const toolCtx = getToolContext();

        if (!editing && startsHandHold(e, tool?.holdsAlt() ?? false)) {
            e.preventDefault();
            if (!spaceHeld) {
                spaceHeld = true;
                canvasApi?.beginPanHold();
            }
            return;
        }

        if (tool && toolCtx && (!editing || designerStore.state.currentTool === 'text')) {
            if (tool.onKeyDown(e, toolCtx)) return;
        }
        if (editing) return;

        if (e.key === 'Escape') {
            e.preventDefault();
            const focused = focusedPanelElement(root);
            if (focused) focused.blur();
            else commands.onExit();
            return;
        }

        if (e.key === 'F10' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            header?.openMenu();
            return;
        }

        if (
            matchShortcut(e, settingsStore.state.shortcuts.help) ||
            matchShortcut(e, 'Shift+Slash')
        ) {
            e.preventDefault();
            overlayStore.set('cheatSheet', true);
            return;
        }

        if (!e.repeat && matchShortcut(e, sc.rotateView)) {
            e.preventDefault();
            rotateHold = { code: e.code, press: e };
            canvasApi?.beginViewRotationHold();
            return;
        }

        dispatchShortcut(e);
    }

    /**
     * Secondary Actual Size shortcut, as in Photoshop. It is not configurable, so it is
     * checked after all assigned shortcuts.
     */
    const ZOOM_ACTUAL_ALIAS = 'Ctrl+Alt+0';

    function dispatchShortcut(e: KeyboardEvent) {
        const sc = settingsStore.state.designer.shortcuts;
        const command = commandForKey(sc, (shortcut) => matchShortcut(e, shortcut));
        if (command) {
            e.preventDefault();
            command(commands);
            return;
        }
        if (matchShortcut(e, ZOOM_ACTUAL_ALIAS)) {
            e.preventDefault();
            commands.onZoomActual();
            return;
        }

        const shortcutTool =
            toolForShortcut(sc, (shortcut) => matchShortcut(e, shortcut)) ??
            cycledToolForShortcut(sc, designerStore.state.currentTool, (shortcut) =>
                matchShortcut(e, shortcut)
            );
        if (shortcutTool) {
            designerStore.setTool(shortcutTool);
            return;
        }
        setOpacityFromDigit(e);
    }

    /**
     * Held view-rotation key and its press. Release is matched by `code` because Shift changes
     * the shortcut. Without a canvas drag the press is handled normally, so `R` selects Blur.
     */
    let rotateHold: { code: string; press: KeyboardEvent } | null = null;

    /** Space held acts as a temporary hand tool; release or window blur ends it. */
    let spaceHeld = false;

    function releaseSpaceHold() {
        if (!spaceHeld) return;
        spaceHeld = false;
        canvasApi?.endPanHold();
    }

    function handleKeyUp(e: KeyboardEvent) {
        if (e.code === 'Space') releaseSpaceHold();
        const tool = getTool(designerStore.state.currentTool);
        const toolCtx = getToolContext();
        if (tool && toolCtx && tool.onKeyUp(e, toolCtx)) e.preventDefault();
        const hold = rotateHold;
        if (!hold || e.code !== hold.code) return;
        rotateHold = null;
        const rotated = canvasApi?.endViewRotationHold() ?? false;
        if (!rotated && !designerStore.state.isProcessing && !contextMenuStore.state.visible) {
            dispatchShortcut(hold.press);
        }
    }

    /** A key release may never arrive after the window loses focus. */
    function releaseHolds() {
        releaseSpaceHold();
        if (!rotateHold) return;
        rotateHold = null;
        canvasApi?.endViewRotationHold();
    }

    function projectFilters() {
        return [{ name: $t('designer.project.filter'), extensions: [PROJECT_EXTENSION] }];
    }

    /**
     * Image next to which save dialogs offer to save. The app cache directory is never
     * offered; only the name is taken from a cached copy.
     */
    function suggestionBase(): string {
        return designerStore.state.imagePath ?? (readOnly ? imageName : imagePath);
    }

    function defaultProjectPath(): string {
        return suggestionBase().replace(/\.[^.]+$/, '') + `.${PROJECT_EXTENSION}`;
    }

    function projectErrorText(error: unknown): string {
        if (error instanceof ProjectFormatError) return $t(`designer.project.${error.reason}`);
        return errorText(error);
    }

    async function handleOpenProject() {
        const selected = await open({ multiple: false, filters: projectFilters() });
        if (typeof selected !== 'string') return;
        if (designerStore.state.hasUnsavedChanges) {
            pendingProject = selected;
            return;
        }
        await openProject(selected);
    }

    async function openProject(path: string) {
        await runExclusive(async () => {
            try {
                // Before the read, so a race makes a save ask needlessly but never miss a change.
                const opened = await destinationRevision(path).catch(() => null);
                const document = await readProject(path);
                canvasApi?.loadProject(document, {
                    imagePath: null,
                    projectPath: path,
                    saved: true
                });
                designerStore.setProjectFile(path, opened);
                // The draft belongs to the replaced document, whose edits were discarded.
                void dropRecovery(true);
                toast.success($t('designer.project.opened'));
            } catch (error) {
                logError('Open project failed', error);
                toast.error(`${$t('designer.project.openFailed')}: ${projectErrorText(error)}`);
            }
        });
    }

    /** @returns whether the project was saved. */
    async function handleSaveProject(): Promise<boolean> {
        const path = designerStore.state.projectPath;
        if (!path) return handleSaveProjectAs();
        return writeProject({ path, existing: designerStore.saveOver(path) }, 'saveChanged');
    }

    /** Autosave failures are reported to the user once per run of failures. */
    let autosaveFailing = false;

    async function autosave() {
        if (autosaveBusy || designerStore.state.isProcessing) return;
        if (!designerStore.state.hasUnsavedChanges || !designerStore.state.active) return;
        if (draftKeeper.holding) return;
        // The next tick saves it: settling here would cut the user's stroke or close their frame.
        if (canvasApi?.editInProgress()) return;
        if (previewing) return;
        const content = designerStore.contentKey;
        if (draftKeeper.covers(content)) return;
        autosaveBusy = true;
        try {
            await draftKeeper.store(content, saveRecovery);
            autosaveFailing = false;
        } catch (error) {
            logError('Autosave failed', error);
            if (!autosaveFailing) {
                autosaveFailing = true;
                toast.warning(
                    `${$t('designer.recovery.autosaveFailed')}: ${projectErrorText(error)}`
                );
            }
        } finally {
            autosaveBusy = false;
        }
    }

    const draftKeeper = createDraftKeeper(
        {
            discard: () =>
                discardRecovery().catch((error) => logError('Draft cleanup failed', error)),
            setAside: setAsideRecovery
        },
        (error) => logError('Draft not set aside, autosave stays off for this session', error)
    );

    /**
     * Deletes the draft through its queue when `clean` ([`createDraftKeeper`]). The document as
     * it is now needs no draft. Autosave resumes after the next edit.
     */
    function dropRecovery(clean: boolean): Promise<void> {
        return draftKeeper.dropIfCovered(clean, designerStore.contentKey) ?? Promise.resolve();
    }

    $effect(() => registerDraftCleanup(() => dropRecovery(!designerStore.state.hasUnsavedChanges)));

    async function restoreRecovery() {
        const stamp = recoverySavedAt;
        recoverySavedAt = null;
        if (stamp === null) return;
        await runExclusive(async () => {
            try {
                const document = await readRecovery();
                canvasApi?.loadProject(document, recoveryOrigin(document, imagePath));
                draftKeeper.decided();
                toast.success($t('designer.recovery.restored'));
            } catch (error) {
                logError('Recovery failed', error);
                toast.error(`${$t('designer.project.openFailed')}: ${projectErrorText(error)}`);
                // The draft that did not open is offered again on the next entry.
                void draftKeeper.undecided();
            }
        });
    }

    /** Restore and Discard clear the offer first, so only an undecided close gets here with it. */
    function closeRecoveryOffer() {
        if (recoverySavedAt === null) return;
        recoverySavedAt = null;
        void draftKeeper.undecided();
    }

    function dismissRecovery() {
        recoverySavedAt = null;
        draftKeeper.decided();
        void dropRecovery(true);
    }

    async function handleSaveProjectAs(): Promise<boolean> {
        let destination: SaveTarget | null;
        try {
            destination = await chooseSaveTarget({
                defaultPath: designerStore.state.projectPath ?? defaultProjectPath(),
                filters: projectFilters()
            });
        } catch (error) {
            logError('Save project dialog failed', error);
            toast.error($t('designer.project.saveFailed'));
            return false;
        }
        return destination ? writeProject(destination) : false;
    }

    async function writeProject(
        destination: SaveTarget,
        operation: ConflictOperation = 'save'
    ): Promise<boolean> {
        if (!(await canvasApi?.settleEdits())) return false;
        const saved = await runExclusive(async () => {
            try {
                let written: Awaited<ReturnType<typeof saveProject>> | null = null;
                const path = await writeResolvingConflict(
                    destination.path,
                    destination,
                    async (target, existing) => {
                        written = await saveProject(target, existing);
                    },
                    operation
                );
                if (!path || !written) return false;
                const { revision, file }: Awaited<ReturnType<typeof saveProject>> = written;
                designerStore.setProjectFile(path, file);
                designerStore.markSaved(revision);
                void dropRecovery(!designerStore.state.hasUnsavedChanges);
                toast.success($t('designer.project.saved'));
                return true;
            } catch (error) {
                logError('Save project failed', error);
                toast.error(`${$t('designer.project.saveFailed')}: ${projectErrorText(error)}`);
                return false;
            }
        });
        return saved ?? false;
    }

    async function handleSaveProjectAndExit() {
        if (!(await handleSaveProject())) return;
        await finishExit();
    }

    /** Whether the document has content that flattening to PNG would lose. */
    const hasStructure = $derived(onlyProjectKeeps(designerStore.state));

    function layerHistory(action: string, options?: HistoryActionOptions) {
        canvasApi?.saveHistoryState(action, options);
    }

    async function runColorizeOp(op: ColorizeOp) {
        const layerId = designerStore.state.activeLayerId;
        if (!layerId) return;
        if (op === 'apply') {
            colorizeOps.applyColorizeMask(layerId, layerHistory);
            return;
        }
        await runExclusive(async () => {
            try {
                await colorizeOps.updateColorizeMask(layerId, layerHistory);
            } catch (error) {
                logError('Colorize failed', error);
                toast.error(`${$t('designer.colorize.failed')}: ${errorText(error)}`);
            }
        });
    }

    /** New alpha channel name, shared by the save dialog and the Channels panel button. */
    function nextSavedSelectionName(): string {
        return $t('designer.selection.savedName', {
            values: { n: designerStore.state.savedSelections.length + 1 }
        });
    }

    /**
     * Commands for the main menu, shortcuts and the canvas context menu; `guardCommands`
     * blocks them while the document is busy.
     */
    const commands = guardCommands<DesignerCommands>(
        {
            onSave: () => void handleSave(),
            onSaveAs: () => void handleSaveAs(),
            onExport: async () => {
                if (await canvasApi?.settleEdits()) showExport = true;
            },
            onExportTimelapse: () => {
                settleToolBeforeTravel();
                showTimelapse = true;
            },
            onOpenProject: () => void handleOpenProject(),
            onSaveProject: () => void handleSaveProject(),
            onSaveProjectAs: () => void handleSaveProjectAs(),
            onCompare: () => (showCompare = !showCompare),
            onExit: handleExit,

            onUndo: handleUndo,
            onRedo: handleRedo,
            onCut: () => canvasApi?.cutSelection(),
            onCopy: () => canvasApi?.copySelection(),
            onCopyMerged: () => canvasApi?.copyMerged(),
            onPaste: () => canvasApi?.pasteClipboard('paste'),
            onPasteInPlace: () => canvasApi?.pasteClipboard('inPlace'),
            onPasteInto: () => canvasApi?.pasteClipboard('into'),
            onFill: () => (showFill = true),
            onDefinePattern: () => (defining = 'pattern'),
            onDefineBrush: () => (defining = 'brush'),
            onStroke: () => canvasApi?.strokeSelection(),
            onDelete: () => canvasApi?.deleteSelection(),
            onTransform: (mode) => {
                designerStore.setToolOption('transformMode', mode);
                designerStore.setTool('transform');
            },
            onTransformAgain: () => {
                const tool = getTool('transform');
                const ctx = getToolContext();
                if (tool instanceof TransformTool && ctx) void tool.transformAgain(ctx);
            },

            onImageSize: () => (showImageSize = true),
            onCanvasSize: () => (showCanvasSize = true),
            onRotate: (quarterTurns) => canvasApi?.transformDocument({ quarterTurns }),
            onRotateArbitrary: () => (showRotate = true),
            onFlip: (axis) => {
                const ctx = getToolContext();
                if (ctx) new FlipTool(axis).flip(ctx);
            },
            onCropToSelection: cropToSelection,
            onAdjustment: openAdjustment,
            onEffects: () => (showEffects = true),

            onNewFilterLayer: (kind) => addCorrectionLayer(defaultFilter(kind)),
            onFilterPixels: openAdjustment,

            onNewLayer: () => layerOps.addLayer(layerHistory),
            onPlaceFile: () => void handlePlaceFile(false),
            onPlaceLinked: () => void handlePlaceFile(true),
            onNewAdjustmentLayer: (kind) => addCorrectionLayer(defaultAdjustment(kind)),
            onNewFillLayer: (kind) =>
                addCorrectionLayer(
                    defaultFill(
                        kind,
                        designerStore.state.foregroundColor,
                        designerStore.state.backgroundColor
                    )
                ),
            onNewColorizeMask: () => colorizeOps.addColorizeMask(layerHistory),
            onToggleClipped: () => {
                const layer = designerStore.getActiveLayer();
                if (layer) layerOps.toggleClipped(layer.id, layerHistory);
            },
            onEditStyle: () => {
                const layerId = designerStore.state.activeLayerId;
                if (layerId) openStyleDialog(layerId);
            },
            onGroupLayers: () => {
                const layer = designerStore.getActiveLayer();
                if (layer) layerOps.groupLayer(layer.id, layerHistory);
            },
            onUngroupLayers: () => {
                const layer = designerStore.getActiveLayer();
                if (layer) layerOps.ungroupLayer(layer.id, layerHistory);
            },
            onToggleMaskView: () => {
                const layer = designerStore.getActiveLayer();
                if (layer) layerOps.toggleMaskView(layer.id);
            },
            onInvertMask: () => canvasApi?.invertLayerMask(),
            onApplyMask: () => canvasApi?.applyLayerMask(),
            onDuplicateLayer: duplicateActiveLayer,
            onCloneLayer: () => {
                const layer = designerStore.getActiveLayer();
                if (layer) layerOps.cloneLayer(layer.id, layerHistory);
            },
            onDeleteLayer: () => layerOps.requestLayerDelete(designerStore.getActiveLayer()),
            onMergeDown: () => {
                const layer = designerStore.getActiveLayer();
                if (designerStore.selectedLayers().length > 1) {
                    layerOps.mergeSelectedLayers(layerHistory);
                } else if (layer) {
                    layerOps.mergeLayerDown(layer.id, layerHistory);
                }
            },
            onMergeVisible: () => layerOps.mergeVisibleLayers(layerHistory),
            onStampVisible: () => layerOps.stampVisibleLayers(layerHistory),
            onFlatten: () => layerOps.flattenImage(layerHistory),
            onReorderLayer: (to) => {
                const layer = designerStore.getActiveLayer();
                if (!layer) return;
                if (to === 'up' || to === 'down') layerOps.moveLayer(layer.id, to, layerHistory);
                else layerOps.moveLayerToEdge(layer.id, to === 'top' ? 'up' : 'down', layerHistory);
            },
            onSelectLayer: (direction, extend) =>
                designerStore.selectNeighbourLayer(direction, extend),
            onRasterizeLayer: () => {
                const layer = designerStore.getActiveLayer();
                if (layer) layerOps.rasterizeLayer(layer.id, layerHistory);
            },
            onAddMask: toggleActiveLayerMask,
            onRemoveMask: toggleActiveLayerMask,
            onCopyToLayer: () => canvasApi?.layerViaCopy(),
            onCutToLayer: () => canvasApi?.layerViaCut(),
            onArrange: arrange,
            onConvertToSmartObject: () => {
                const layers = designerStore.selectedLayers();
                if (!canConvertToSmartObject(layers)) return;
                if (!smartObjectOps.convertToSmartObject(layers, layerHistory)) {
                    toast.info($t('designer.smart.nothingToConvert'));
                }
            },
            onReplaceContents: () => void handleReplaceContents(),
            onToggleSmartFilterMask: () => withActiveLayer(smartObjectOps.toggleSmartFilterMask),
            onInvertSmartFilterMask: () => withActiveLayer(smartObjectOps.invertSmartFilterMask),
            onToggleSmartFilterMaskEnabled: () =>
                withActiveLayer(smartObjectOps.toggleSmartFilterMaskEnabled),
            onUpdateLinked: () => void handleUpdateLinked(),
            onRelinkFile: () => void handleRelinkFile(),
            onEmbedLinked: () => withActiveLayer(embedLinkedLayer),

            onSelectAll: () => canvasApi?.selectAll(),
            onModifySelection: (kind) => (modifyKind = kind),
            onSaveSelection: () => (showSaveSelection = true),
            onLoadSelection: (id) =>
                canvasApi?.loadSelection(id, designerStore.state.toolOptions.selectionMode),
            onRemoveSavedSelection: (id) => designerStore.removeSavedSelection(id),
            onDeselect: () => canvasApi?.deselect(),
            onInvertSelection: () => canvasApi?.invertSelection(),
            onSelectObject: () => canvasApi?.selectObject(null, 'new'),
            onColorRange: () => (colorRangeTarget = 'selection'),
            onRefineEdge: () => {
                if (!refineEdgeTargets) refineEdgeTargets = canvasApi?.beginRefineEdge() ?? null;
            },
            onToggleQuickMask: () => canvasApi?.toggleQuickMask(),

            onZoomIn: () => designerStore.zoomIn(),
            onZoomOut: () => designerStore.zoomOut(),
            onFit: () => canvasApi?.fitToWindow(),
            onZoomActual: () => designerStore.resetZoom(),
            onZoomToSelection: () => canvasApi?.zoomToSelection(),
            onToggleGrid: () =>
                settingsStore.updateDesigner({
                    gridVisible: !settingsStore.state.designer.gridVisible
                }),
            onToggleSnap: () =>
                settingsStore.updateDesigner({
                    snapToGrid: !settingsStore.state.designer.snapToGrid
                }),
            onToggleRulers: () => designerStore.toggleRulersVisible(),
            onToggleGuides: () => designerStore.toggleGuidesVisible(),
            onToggleViewMirror: () => designerStore.toggleViewMirror(),
            onToggleWrapAround: () => designerStore.toggleWrapAround(),
            onToggleSmartGuides: () =>
                settingsStore.updateDesigner({
                    smartGuides: !settingsStore.state.designer.smartGuides
                }),
            onToggleAssistants: () => designerStore.toggleAssistantsVisible(),
            onToggleSnapToAssistants: () =>
                settingsStore.updateDesigner({
                    snapToAssistants: !settingsStore.state.designer.snapToAssistants
                }),
            onToggleGridIsometric: () => {
                const isometric = !settingsStore.state.designer.gridIsometric;
                settingsStore.updateDesigner({
                    gridIsometric: isometric,
                    gridVisible: isometric || settingsStore.state.designer.gridVisible
                });
            },
            onTogglePerspectiveGrid: () =>
                settingsStore.updateDesigner({
                    perspectiveGrid: !settingsStore.state.designer.perspectiveGrid
                }),
            onShowHistogram: () => {
                panelsHidden = false;
                rightPanelTab = 'histogram';
            },
            onOpenReference: (source) => void openReference(source),
            onTogglePanels: () => (panelsHidden = !panelsHidden),
            onToggleFullscreen: () => {
                void toggleWindowFullscreen().then((fs) => (isFullscreen = fs));
            },
            onToggleToolOptions: () =>
                settingsStore.updateDesigner({
                    showToolOptions: !settingsStore.state.designer.showToolOptions
                }),
            onSetWorkspaceOpacity: (percent) => settingsStore.setDesignerWorkspaceOpacity(percent),
            onResetPanels: () => {
                settingsStore.setDesignerPanelPosition('toolbar', null);
                settingsStore.setDesignerPanelPosition('options', null);
            },

            onFillForeground: () =>
                void runFill({ ...defaultFillOptions(), contents: 'foreground' }),
            onFillBackground: () =>
                void runFill({ ...defaultFillOptions(), contents: 'background' }),
            onSwapColors: () => designerStore.swapColors(),
            onResetColors: () => designerStore.resetColors(),
            onBrushSizeDecrease: () => stepBrushSize(-1),
            onBrushSizeIncrease: () => stepBrushSize(1),
            onBrushHardnessDecrease: () => stepHardness(-1),
            onBrushHardnessIncrease: () => stepHardness(1),

            get panelsHidden() {
                return panelsHidden;
            },

            get isFullscreen() {
                return isFullscreen;
            },

            get objectSelection() {
                return objectSelectionStatus(
                    onnxPluginLoaded,
                    settingsStore.state.backgroundRemoval
                );
            },

            get canTransformAgain() {
                const tool = getTool('transform');
                return tool instanceof TransformTool && tool.canTransformAgain;
            }
        },
        () => canvasApi?.settlePress()
    );

    /** Without a selection, duplicate is Copy to New Layer, like Ctrl+J in Photoshop. */
    function duplicateActiveLayer() {
        const layer = designerStore.getActiveLayer();
        if (layer) layerOps.duplicateLayer(layer.id, layerHistory);
    }

    function stepBrushSize(direction: 1 | -1) {
        designerStore.setToolOption(
            'size',
            steppedBrushSize(
                designerStore.state.toolOptions.size,
                direction,
                settingsStore.state.designer.brushSizeStep
            )
        );
    }

    function stepHardness(direction: 1 | -1) {
        designerStore.setToolOption(
            'hardness',
            steppedHardness(designerStore.state.toolOptions.hardness, direction)
        );
    }

    const opacityDigits = new OpacityDigits();

    /** Digit keys set opacity only for tools that have it. */
    function setOpacityFromDigit(e: KeyboardEvent) {
        const digit = digitOf(e);
        if (digit === null) return;
        if (!TOOL_OPTIONS[designerStore.state.currentTool].includes('opacity')) return;
        e.preventDefault();
        designerStore.setToolOption('opacity', opacityDigits.press(digit, e.timeStamp));
    }

    function toggleActiveLayerMask() {
        const layer = designerStore.getActiveLayer();
        if (layer) layerOps.toggleLayerMask(layer.id, layerHistory);
    }

    /**
     * Adjustments without parameters apply immediately; other adjustments and filters preview
     * while the dialog is open.
     */
    function openAdjustment(kind: CorrectionKind) {
        const layer = designerStore.getActiveLayer();
        if (!layer || layer.kind === 'adjustment') {
            toast.error(
                $t(
                    isFilterKind(kind)
                        ? 'designer.filters.needsRasterLayer'
                        : 'designer.adjustments.needsRasterLayer'
                )
            );
            return;
        }
        if (layer.locked) {
            toast.error($t('designer.fill.layerLocked'));
            return;
        }
        if (layer.kind === 'smart') {
            addSmartFilter(layer, defaultCorrection(kind));
            return;
        }
        if (isVectorLayer(layer)) {
            void layerOps.ensureRasterLayer(layer, layerHistory).then((rasterized) => {
                if (rasterized) startAdjustment(kind);
            });
            return;
        }
        startAdjustment(kind);
    }

    function startAdjustment(kind: CorrectionKind) {
        if (!canvasApi?.beginAdjustment()) return;
        if (isInstantAdjustment(kind)) {
            const adjustment = defaultCorrection(kind);
            canvasApi.previewAdjustment(adjustment);
            void canvasApi.commitAdjustment(adjustment);
            return;
        }
        pixelAdjustmentInitial = null;
        adjustmentKind = kind;
    }

    function addCorrectionLayer(correction: Correction) {
        layerOps.addAdjustmentLayer(correction, layerHistory);
        revealProperties();
    }

    function openLayerProperties(layerId: string) {
        if (designerStore.state.activeLayerId !== layerId) designerStore.setActiveLayer(layerId);
        revealProperties();
    }

    function revealProperties() {
        rightDock.reveal();
        panelsHidden = false;
        rightPanelTab = 'properties';
    }

    /** Whether a button is pressed over Properties; the preview runs while a slider is held. */
    let pointerOverProperties = false;

    const liveCorrection = createLiveCorrection({
        begin: (layerId) => canvasApi?.beginScreenPreview(layerId),
        end: () => canvasApi?.endScreenPreview(),
        pointerHeld: () => pointerOverProperties || documentPick.dragging,
        correctionOf: (layerId) =>
            designerStore.state.layers.find((layer) => layer.id === layerId)?.adjustment ?? null
    });

    const editLayerCorrection = whenIdle((layerId: string, correction: Correction) =>
        liveCorrection.edit(layerId, () =>
            layerOps.editLayerCorrection(layerId, correction, layerHistory)
        )
    );

    const resetLayerCorrection = whenIdle((layerId: string) =>
        liveCorrection.edit(layerId, () => layerOps.resetLayerCorrection(layerId, layerHistory))
    );

    $effect(() => {
        void designerStore.state.layers;
        untrack(() => liveCorrection.observe());
    });

    /**
     * A press outside Properties ends the preview, so a following stroke shows on a fresh copy.
     */
    $effect(() => {
        const press = (event: PointerEvent) => {
            const inside =
                event.target instanceof Element &&
                event.target.closest('[data-live-correction]') !== null;
            pointerOverProperties = inside;
            if (!inside) liveCorrection.end();
        };
        const release = () => (pointerOverProperties = false);
        window.addEventListener('pointerdown', press, true);
        window.addEventListener('pointerup', release, true);
        window.addEventListener('pointercancel', release, true);
        return () => {
            window.removeEventListener('pointerdown', press, true);
            window.removeEventListener('pointerup', release, true);
            window.removeEventListener('pointercancel', release, true);
            liveCorrection.end();
        };
    });

    /**
     * Action step with a stop: a new adjustment layer, removed on cancel.
     * @returns whether the dialog opened.
     */
    function addCorrectionLayerInDialog(correction: Correction): boolean {
        const pending = layerOps.beginAdjustmentLayer(correction);
        if (!pending) return false;
        newAdjustmentLayer = pending;
        openLayerAdjustment(pending.layerId);
        return true;
    }

    /**
     * Layer adjustment dialog, used only for an action step with a stop. It leaves pixels
     * alone: the preview writes the adjustment to the layer and cancelling restores the old one.
     */
    function openLayerAdjustment(layerId: string) {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (layer?.kind !== 'adjustment' || !layer.adjustment) return;
        adjustmentLayerBackup = layer.adjustment;
        adjustmentLayerId = layerId;
        revertAdjustmentPreview = designerStore.beginPreview();
        canvasApi?.beginScreenPreview(layerId);
    }

    /** On a smart object an adjustment becomes a smart filter; the source pixels are unchanged. */
    function addSmartFilter(layer: Layer, correction: Correction) {
        if (!isSmartFilterCorrection(correction)) return;
        const pending = smartObjectOps.beginSmartFilter(layer.id, correction);
        if (!pending) {
            toast.error(
                $t('designer.smart.filtersLimit', { values: { count: MAX_SMART_FILTERS } })
            );
            return;
        }
        if (isInstantAdjustment(correction.kind)) {
            pending.commit(layerHistory);
            return;
        }
        newSmartFilter = pending;
        openSmartFilter(layer.id, pending.filterId);
    }

    /** The preview writes the filter into the object; flatten uses the screen-sized copy. */
    function openSmartFilter(layerId: string, filterId: string) {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (!layer?.smart || !smartFilterOf(layerId, filterId)) return;
        smartFilterBackup = layer.smart;
        smartFilterEdit = { layerId, filterId };
        revertSmartFilterPreview = designerStore.beginPreview();
        canvasApi?.beginScreenPreview(layerId);
    }

    /** Closes the smart filter dialog; `correction` is the accepted parameters, `null` a cancel. */
    function closeSmartFilter(correction: Correction | null) {
        const edit = smartFilterEdit;
        const backup = smartFilterBackup;
        const revert = revertSmartFilterPreview;
        const created = newSmartFilter;
        smartFilterEdit = null;
        smartFilterBackup = null;
        revertSmartFilterPreview = null;
        newSmartFilter = null;
        canvasApi?.endScreenPreview();
        if (!edit) return;
        if (correction) {
            smartObjectOps.patchSmartFilter(edit.layerId, edit.filterId, { correction });
            if (created) created.commit(layerHistory);
            else layerHistory('smartFilterEdit', { layerIds: [] });
            return;
        }
        if (created) {
            created.cancel();
            return;
        }
        if (backup) designerStore.setLayerSmart(edit.layerId, backup);
        revert?.();
    }

    function openSmartFilterBlend(layerId: string, filterId: string) {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (!layer?.smart || !smartFilterOf(layerId, filterId)) return;
        smartBlendBackup = layer.smart;
        smartBlendEdit = { layerId, filterId };
        revertSmartBlendPreview = designerStore.beginPreview();
        canvasApi?.beginScreenPreview(layerId);
    }

    function closeSmartFilterBlend(accept: boolean) {
        const edit = smartBlendEdit;
        const backup = smartBlendBackup;
        const revert = revertSmartBlendPreview;
        smartBlendEdit = null;
        smartBlendBackup = null;
        revertSmartBlendPreview = null;
        canvasApi?.endScreenPreview();
        if (!edit) return;
        const before = backup?.filters.find((filter) => filter.id === edit.filterId);
        const after = smartFilterOf(edit.layerId, edit.filterId);
        const changed =
            !!before &&
            !!after &&
            (before.blendMode !== after.blendMode || before.opacity !== after.opacity);
        if (accept && changed) {
            layerHistory('smartFilterBlend', { layerIds: [] });
            return;
        }
        if (backup) designerStore.setLayerSmart(edit.layerId, backup);
        revert?.();
    }

    function withActiveLayer(command: (layerId: string, history: layerOps.HistoryPush) => void) {
        const layerId = designerStore.state.activeLayerId;
        if (layerId) command(layerId, layerHistory);
    }

    function previewLayerAdjustment(adjustment: Correction) {
        if (smartFilterEdit) {
            const { layerId, filterId } = smartFilterEdit;
            smartObjectOps.patchSmartFilter(layerId, filterId, { correction: adjustment });
            return;
        }
        if (adjustmentLayerId) designerStore.setLayerAdjustment(adjustmentLayerId, adjustment);
    }

    function commitLayerAdjustment(adjustment: Correction) {
        if (smartFilterEdit) {
            closeSmartFilter(adjustment);
            return;
        }
        const layerId = adjustmentLayerId;
        const created = newAdjustmentLayer;
        adjustmentLayerId = null;
        adjustmentLayerBackup = null;
        revertAdjustmentPreview = null;
        newAdjustmentLayer = null;
        canvasApi?.endScreenPreview();
        if (created) created.commit(adjustment, layerHistory);
        else if (layerId) layerOps.setLayerCorrection(layerId, adjustment, layerHistory);
        finishStep('layer', true);
    }

    function cancelLayerAdjustment() {
        if (smartFilterEdit) {
            closeSmartFilter(null);
            return;
        }
        const layerId = adjustmentLayerId;
        const backup = adjustmentLayerBackup;
        const revert = revertAdjustmentPreview;
        const created = newAdjustmentLayer;
        adjustmentLayerId = null;
        adjustmentLayerBackup = null;
        revertAdjustmentPreview = null;
        newAdjustmentLayer = null;
        canvasApi?.endScreenPreview();
        if (created) {
            created.cancel();
        } else {
            if (layerId && backup) designerStore.setLayerAdjustment(layerId, backup);
            revert?.();
        }
        finishStep('layer', false);
    }

    async function commitAdjustment(adjustment: Correction) {
        adjustmentKind = null;
        pixelAdjustmentInitial = null;
        await canvasApi?.commitAdjustment(adjustment);
        finishStep('pixels', true);
    }

    function cancelAdjustment() {
        adjustmentKind = null;
        pixelAdjustmentInitial = null;
        canvasApi?.cancelAdjustment();
        finishStep('pixels', false);
    }

    /**
     * The style is written without history while the dialog is open; closing records one step
     * if it changed.
     */
    function openStyleDialog(layerId: string) {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (!layer || layer.kind === 'adjustment') return;
        styleBackup = layer.style;
        lightBackup = designerStore.state.globalLight;
        styleLayerId = layerId;
        revertStylePreview = designerStore.beginPreview();
    }

    function closeRefineEdge() {
        canvasApi?.cancelRefineEdge();
        refineEdgeTargets = null;
    }

    function closeStyleDialog(accept: boolean) {
        const layerId = styleLayerId;
        const before = styleBackup;
        const lightBefore = lightBackup;
        const revert = revertStylePreview;
        styleLayerId = null;
        styleBackup = null;
        revertStylePreview = null;
        if (!layerId) return;
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        let after = layer?.style ?? null;
        if (!accept || (before === null && !isStyleActive(after))) {
            designerStore.setLayerStyle(layerId, before);
            after = before;
        }
        if (!accept) designerStore.setGlobalLight(lightBefore);
        const lightChanged = !sameGlobalLight(designerStore.state.globalLight, lightBefore);
        if (JSON.stringify(after) !== JSON.stringify(before)) {
            layerOps.applyLayerStyle(layerId, after, layerHistory);
        } else if (lightChanged) {
            layerHistory('layerStyle', { layerIds: [] });
        } else {
            revert?.();
        }
        finishStep('style', accept);
    }

    function cropToSelection() {
        const sel = designerStore.state.selection;
        if (!sel || !canvasApi) return;
        canvasApi.cropDocument(
            selectionBounds(sel, designerStore.state.canvasWidth, designerStore.state.canvasHeight)
        );
    }

    function handleExit() {
        if (designerStore.state.hasUnsavedChanges) {
            showExitConfirm = true;
        } else {
            doExit();
        }
    }

    /** Quitting the app waits for the queued cleanup (`designerSession.draftSettled`). */
    function doExit() {
        void dropRecovery(true);
        designerStore.deactivate();
        onExit?.();
    }

    /**
     * Answer to the app's prompt before leaving the document. While it is pending, the exit
     * dialog does not leave the mode; the app finishes the exit itself.
     */
    let leaveAnswer: ((leave: boolean) => void) | null = null;

    function settleLeave(leave: boolean) {
        const answer = leaveAnswer;
        leaveAnswer = null;
        answer?.(leave);
    }

    function askLeave(): Promise<boolean> {
        if (!designerStore.state.hasUnsavedChanges) return Promise.resolve(true);
        settleLeave(false);
        showExitConfirm = true;
        return new Promise((resolve) => (leaveAnswer = resolve));
    }

    $effect(() => {
        if (!showExitConfirm) settleLeave(false);
    });

    /** The app is told to leave only after the draft is gone, or it may outlive the process. */
    async function finishExit() {
        const answer = leaveAnswer;
        leaveAnswer = null;
        showExitConfirm = false;
        if (!answer) {
            doExit();
            return;
        }
        await dropRecovery(true);
        answer(true);
    }

    async function handleDiscardAndExit() {
        await finishExit();
    }

    async function handleSaveAndExit() {
        if (!(await handleSave())) return;
        await finishExit();
    }

    /** @returns whether saving succeeded; having nothing to save also counts as success. */
    async function handleSave(): Promise<boolean> {
        const confirmStep = recordOnceDone();
        const saved = await saveDocument();
        if (saved) confirmStep({ kind: 'save' });
        return saved;
    }

    async function saveDocument(): Promise<boolean> {
        if (canvasApi && !(await canvasApi.settleEdits())) return false;
        if (!designerStore.state.hasUnsavedChanges || !canvasApi) {
            return true;
        }
        const path = designerStore.state.imagePath;
        if (!path || (downscaled && samePath(path, imagePath))) return handleSaveAs();
        return writeImage({ path, existing: designerStore.saveOver(path) }, 'saveChanged');
    }

    /** @returns whether the copy was saved; dismissing the dialog is not a save. */
    async function handleSaveAs(): Promise<boolean> {
        if (!canvasApi) return false;

        let destination: SaveTarget | null;
        try {
            destination = await chooseSaveTarget({
                defaultPath: suggestionBase().replace(/\.[^.]+$/, '_edited.png'),
                filters: await saveImageFilters($t('common.images'))
            });
        } catch (error) {
            logError('Save As failed', error);
            toast.error($t('toast.saveFailed'));
            return false;
        }
        return destination ? writeImage(destination) : false;
    }

    /** Writes the flattened document, asking about a taken name. `null` if the user declined. */
    async function writeDocument(
        png: PngBytes,
        destination: SaveTarget,
        write: DocumentWrite,
        quality: number | null,
        operation: ConflictOperation = 'save'
    ): Promise<{ path: string; file: FileRevision | null } | null> {
        const source = designerStore.documentSource;
        let file: FileRevision | null = null;
        const path = await writeResolvingConflict(
            source?.path ?? destination.path,
            destination,
            async (target, existing) => {
                const written = await writeDocumentImage(
                    { ...documentSavePayload(source, target, write, quality), existing },
                    (payload) => saveDesignerImage(png, payload)
                );
                file = written.file;
                if (written.metadataLost) toast.warning($t('designer.metadataNotCarried'));
            },
            operation
        );
        return path ? { path, file } : null;
    }

    /**
     * The revision read just before `getCanvasPng` is the one marked saved. RAW, HEIC, SVG, files
     * opened downscaled and files with several frames or pages fall back to Save As.
     */
    async function writeImage(
        destination: SaveTarget,
        operation: ConflictOperation = 'save'
    ): Promise<boolean> {
        const api = canvasApi;
        if (!api || !(await api.settleEdits())) return false;
        /** Whether it was written. A string says why the backend cannot write in place. */
        const outcome = await runExclusive(async (): Promise<boolean | string> => {
            try {
                const revision = designerStore.state.revision;
                const png = await api.getCanvasPng();
                const saved = await writeDocument(
                    png,
                    destination,
                    { kind: 'save' },
                    null,
                    operation
                );
                if (!saved) return false;

                designerStore.setImagePath(saved.path);
                designerStore.setFileRevision(saved.path, saved.file);
                designerStore.markSaved(revision);
                void dropRecovery(!designerStore.state.hasUnsavedChanges);
                toast.success($t('toast.imageSaved'));
                return true;
            } catch (error) {
                if (isUnsupportedFormat(error)) {
                    const format = error.params.format ?? '';
                    return $t('designer.saveFormatUnsupported', { values: { format } });
                }
                if (isContentWouldBeLost(error)) return errorText(error);
                logError('Save failed', error);
                toast.error(`${$t('toast.saveFailed')}: ${errorText(error)}`);
                return false;
            }
        });
        if (typeof outcome !== 'string') return outcome ?? false;

        toast.warning(outcome);
        return handleSaveAs();
    }

    /**
     * Export writes a copy and leaves the document path and saved mark unchanged.
     */
    async function exportImage(
        options: ExportOptions,
        size: { width: number; height: number },
        snapshot: CompositeSnapshot | null = null
    ): Promise<boolean> {
        const api = canvasApi;
        if (!api) return false;
        const confirmStep = recordOnceDone();
        let chosen: SaveTarget | null;
        try {
            chosen = await chooseSaveTarget({
                defaultPath: exportPath(suggestionBase(), options.format),
                filters: [
                    {
                        name: options.format.toUpperCase(),
                        extensions: options.format === 'jpg' ? ['jpg', 'jpeg'] : [options.format]
                    }
                ]
            });
        } catch (error) {
            logError('Export dialog failed', error);
            toast.error($t('toast.saveFailed'));
            return false;
        }
        if (!chosen || !(await api.settleEdits())) return false;
        const destination = chosen;
        const exported = await runExclusive(async () => {
            try {
                const png = await exportPng(snapshot, designerStore.state.revision, () =>
                    api.getCanvasPng(size)
                );
                const written = await writeDocument(
                    png,
                    destination,
                    exportWrite(),
                    exportQuality(options)
                );
                if (!written) return false;
                confirmStep({ kind: 'export', ...options });
                toast.success($t('designer.export.done'));
                return true;
            } catch (error) {
                logError('Export failed', error);
                toast.error(`${$t('toast.saveFailed')}: ${errorText(error)}`);
                return false;
            }
        });
        return exported ?? false;
    }

    function exportWrite(): DocumentWrite {
        const { keepGpsOnExport, keepPlaceNamesOnExport } = settingsStore.state.designer;
        return { kind: 'export', keepGps: keepGpsOnExport, keepPlaceNames: keepPlaceNamesOnExport };
    }

    /**
     * History is replayed on the document itself with the same transition as undo and redo;
     * the document is busy during recording and returns to its previous step.
     */
    async function recordTimelapse(options: TimelapseOptions) {
        const api = canvasApi;
        if (!api) return;
        timelapseOptions = options;
        const { history, historyIndex, canvasWidth, canvasHeight } = designerStore.state;
        const steps = timelapseSteps(history, historyIndex, options);
        if (steps.length < 2) return;
        const extension = timelapseExtension(options.format);
        let chosen: SaveTarget | null;
        try {
            chosen = await chooseSaveTarget({
                defaultPath: timelapsePath(suggestionBase(), options.format),
                filters: [{ name: options.format.toUpperCase(), extensions: [extension] }]
            });
        } catch (error) {
            logError('Timelapse dialog failed', error);
            toast.error($t('toast.saveFailed'));
            return;
        }
        if (!chosen) return;
        const destination = chosen.path;
        const existing = chosen.existing;
        const size = timelapseSize(canvasWidth, canvasHeight, options.longSide);
        const frame = new OffscreenCanvas(size.width, size.height);
        const frameCtx = frame.getContext('2d', { willReadFrequently: true });
        if (!frameCtx) return;
        const id = nextBatchId();

        await runExclusive(async () => {
            timelapseCancelled = false;
            timelapsePhase = 'recording';
            timelapseProgress = 0;
            try {
                await beginTimelapse({
                    id,
                    path: destination,
                    existing,
                    format: options.format,
                    width: size.width,
                    height: size.height,
                    frames: steps.length
                });
                const done = await playTimelapse(steps, timelapseDelays(steps.length, options), {
                    travel: (from, to) => api.applyHistoryTransition(from, to),
                    capture: () => {
                        const composite = api.compositeContext?.()?.canvas;
                        if (!composite) throw new Error('Designer canvas is not ready');
                        drawFitted(frameCtx, composite);
                        return frameCtx.getImageData(0, 0, size.width, size.height).data;
                    },
                    send: (pixels, delayMs) => addTimelapseFrame(id, delayMs, pixels),
                    progress: (done, total) => (timelapseProgress = done / total),
                    cancelled: () => timelapseCancelled
                });
                if (!done) {
                    await abortTimelapse(id);
                    toast.info($t('designer.timelapse.cancelled'));
                    return;
                }
                timelapsePhase = 'publishing';
                timelapseProgress = undefined;
                const published = await finishTimelapse(id);
                showTimelapse = false;
                const message = timelapseDoneMessage(
                    published,
                    formatFileSize(published.size, $locale ?? undefined)
                );
                toast.success($t(message.key, { values: message.values }));
            } catch (error) {
                logError('Timelapse failed', error);
                await abortTimelapse(id).catch((abortError: unknown) =>
                    logError('Timelapse abort failed', abortError)
                );
                toast.error(`${$t('designer.timelapse.failed')}: ${errorText(error)}`);
            } finally {
                timelapsePhase = null;
                timelapseProgress = undefined;
            }
        });
    }

    /** Export step without a dialog: options from the recording, path from a system dialog. */
    function exportRecorded(command: ExportCommand): Promise<boolean> {
        const { format, quality, lossless, scale } = command;
        const size = exportSize(
            designerStore.state.canvasWidth,
            designerStore.state.canvasHeight,
            command
        );
        if (!size) return Promise.resolve(false);
        return exportImage({ format, quality, lossless, scale }, size);
    }

    /** A step with a stop waits for its dialog; closing without applying aborts playback. */
    type StepDialog =
        'imageSize' | 'canvasSize' | 'rotate' | 'export' | 'pixels' | 'layer' | 'style';
    let pendingStep: {
        dialog: StepDialog;
        resolve: (applied: boolean) => void;
        /** Applying is asynchronous (export), so closing the dialog does not count as a cancel. */
        applying: boolean;
    } | null = null;
    let imageSizeInitial = $state<{ width: number; height: number; smooth: boolean } | null>(null);
    let canvasSizeInitial = $state<CanvasResizeOptions | null>(null);
    let rotateInitial = $state<{ angle: number; smooth: boolean } | null>(null);
    let exportInitial = $state<ExportOptions | null>(null);
    let pixelAdjustmentInitial = $state.raw<Correction | null>(null);

    function waitStep(dialog: StepDialog): Promise<boolean> {
        return new Promise((resolve) => {
            pendingStep = { dialog, resolve, applying: false };
        });
    }

    function finishStep(dialog: StepDialog, applied: boolean): void {
        if (pendingStep?.dialog !== dialog) return;
        const { resolve } = pendingStep;
        pendingStep = null;
        resolve(applied);
    }

    function stepDialogOpen(dialog: StepDialog): boolean {
        switch (dialog) {
            case 'imageSize':
                return showImageSize;
            case 'canvasSize':
                return showCanvasSize;
            case 'rotate':
                return showRotate;
            case 'export':
                return showExport;
            case 'pixels':
                return adjustmentKind !== null;
            case 'layer':
                return adjustmentLayerId !== null;
            case 'style':
                return styleLayerId !== null;
        }
    }

    $effect(() => {
        void [
            showImageSize,
            showCanvasSize,
            showRotate,
            showExport,
            adjustmentKind,
            adjustmentLayerId,
            styleLayerId
        ];
        untrack(() => {
            const step = pendingStep;
            if (step && !step.applying && !stepDialogOpen(step.dialog)) {
                finishStep(step.dialog, false);
            }
        });
    });

    $effect(() => {
        if (!showImageSize) imageSizeInitial = null;
        if (!showCanvasSize) canvasSizeInitial = null;
        if (!showRotate) rotateInitial = null;
        if (!showExport) exportInitial = null;
    });

    async function interactiveStep(command: StepCommand): Promise<boolean> {
        switch (command.kind) {
            case 'imageSize':
                imageSizeInitial = command;
                showImageSize = true;
                return waitStep('imageSize');
            case 'canvasSize':
                canvasSizeInitial = command;
                showCanvasSize = true;
                return waitStep('canvasSize');
            case 'rotate':
                rotateInitial = command;
                showRotate = true;
                return waitStep('rotate');
            case 'export': {
                const { format, quality, lossless, scale } = command;
                exportInitial = { format, quality, lossless, scale };
                showExport = true;
                return waitStep('export');
            }
            case 'correctPixels': {
                const layer = designerStore.getActiveLayer();
                if (layer?.kind === 'adjustment' || !canvasApi?.beginAdjustment()) return false;
                pixelAdjustmentInitial = command.correction;
                adjustmentKind = command.correction.kind;
                return waitStep('pixels');
            }
            case 'addCorrectionLayer':
                return addCorrectionLayerInDialog(command.correction) ? waitStep('layer') : false;
            case 'setLayerCorrection': {
                const layer = designerStore.getActiveLayer();
                if (layer?.kind !== 'adjustment') return false;
                openLayerAdjustment(layer.id);
                previewLayerAdjustment(command.correction);
                return waitStep('layer');
            }
            case 'layerStyle': {
                const layer = designerStore.getActiveLayer();
                if (!layer || layer.kind === 'adjustment') return false;
                openStyleDialog(layer.id);
                designerStore.setLayerStyle(layer.id, command.style);
                return waitStep('style');
            }
            default: {
                const host = playbackHost();
                return host ? executeStep(command, host) : false;
            }
        }
    }

    function playbackHost(): PlaybackHost | null {
        const api = canvasApi;
        if (!api) return null;
        return {
            ops: api,
            history: layerHistory,
            save: handleSave,
            exportImage: exportRecorded,
            interactive: interactiveStep
        };
    }

    let playing = false;

    async function playAction(steps: readonly ActionStep[]) {
        const host = playbackHost();
        if (!host || playing) return;
        playing = true;
        const settled = canvasApi?.settleEdits() ?? Promise.resolve(false);
        const outcome = await designerLibrary
            .load()
            .then(() => settled)
            .then((ready) => (ready ? playSteps(steps, host) : null))
            .finally(() => (playing = false));
        if (!outcome) return;
        if (outcome.status === 'failed' && outcome.step.command) {
            toast.error(
                $t('designer.actions.stepFailed', {
                    values: { step: describeStep(outcome.step.command, $t) }
                })
            );
        } else if (outcome.status === 'unreadable') {
            toast.error($t('designer.actions.stepUnreadable'));
        } else if (outcome.status === 'cancelled') {
            toast.info($t('designer.actions.playbackStopped'));
        }
    }

    /**
     * Steps are diffs, so the document is moved between them. A failed transition leaves it
     * between steps, marked unsaved.
     */
    function travelHistory(to: number, failure: string) {
        if (!canvasApi) return;
        const from = designerStore.state.historyIndex;
        if (to === from || !designerStore.state.history[to]) return;

        try {
            canvasApi.applyHistoryTransition(from, to);
            designerStore.goToHistory(to);
        } catch (error) {
            logError('History transition failed', error);
            designerStore.markUnsaved();
            toast.error($t(failure));
        }
    }

    /**
     * Lets the active tool finish an uncommitted edit. Called before the target step is
     * computed because finishing may itself record a step.
     */
    function settleToolBeforeTravel() {
        const tool = getTool(designerStore.state.currentTool);
        const toolCtx = getToolContext();
        if (tool && toolCtx) tool.beforeHistoryTravel(toolCtx);
        canvasApi?.settlePress();
    }

    /** The tool edit is finished first; a transform frame holds pixels lifted from the layer. */
    function arrange(request: ArrangeRequest) {
        settleToolBeforeTravel();
        const ctx = getToolContext();
        if (!ctx) return;
        arrangeLayers(request, {
            width: ctx.canvasWidth,
            height: ctx.canvasHeight,
            selection: designerStore.state.selection,
            composite: () => ctx.compositeToMain?.(),
            history: (action) => canvasApi?.saveHistoryState(action, { layerIds: [] })
        });
    }

    function handleUndo() {
        settleToolBeforeTravel();
        if (!designerStore.canUndo) return;
        travelHistory(designerStore.state.historyIndex - 1, 'toast.undoFailed');
    }

    function handleRedo() {
        settleToolBeforeTravel();
        if (!designerStore.canRedo) return;
        travelHistory(designerStore.state.historyIndex + 1, 'toast.redoFailed');
    }

    function handleHistoryJump(index: number) {
        settleToolBeforeTravel();
        travelHistory(index, 'toast.undoFailed');
    }

    let snapshotCounter = 0;

    function handleNewSnapshot() {
        settleToolBeforeTravel();
        snapshotCounter = Math.max(snapshotCounter, designerStore.state.historySnapshots.length);
        snapshotCounter += 1;
        const snapshot = canvasApi?.captureHistorySnapshot(
            $t('designer.history.snapshotName', { values: { n: snapshotCounter } })
        );
        if (snapshot) designerStore.addHistorySnapshot(snapshot);
    }

    function handleRestoreSnapshot(snapshot: HistorySnapshot) {
        settleToolBeforeTravel();
        canvasApi?.restoreHistorySnapshot(snapshot);
    }

    async function runFill(options: FillOptions) {
        let layer = designerStore.getActiveLayer();
        if (layer?.locked) {
            toast.error($t('designer.fill.layerLocked'));
            return;
        }
        if (!(await layerOps.ensureRasterLayer(layer, layerHistory))) return;
        layer = designerStore.getActiveLayer();
        if (!layer?.canvas) return;

        const sel = designerStore.state.selection;
        const width = designerStore.state.canvasWidth;
        const height = designerStore.state.canvasHeight;
        const color = fillColor(options);

        if (color === null && !sel) {
            toast.error($t('designer.fill.needsSelection'));
            return;
        }

        const canvas = layer.canvas;
        await runExclusive(async () => {
            try {
                canvasApi?.markDirty(fillDamage(sel, width, height, options));
                if (color === null && sel) {
                    await runContentAwareFill(canvas, sel, width, height, options);
                } else if (color !== null) {
                    fillLayerWithColor(canvas, sel, color, options);
                }

                getToolContext()?.compositeToMain?.();
                canvasApi?.saveHistoryState('fill');
                showFill = false;
            } catch (error) {
                // The layer is written only after the backend answers.
                canvasApi?.discardStep();
                if (isCancelled(error)) return;
                logError('Fill failed', error);
                toast.error(`${$t('designer.fill.failed')}: ${errorText(error)}`);
            } finally {
                await stopWatchingFill();
                fillBusy = false;
                fillProgress = undefined;
                fillRequestId = null;
            }
        });
    }

    async function runContentAwareFill(
        canvas: OffscreenCanvas,
        sel: SelectionData,
        width: number,
        height: number,
        options: FillOptions
    ) {
        const requestId = nextBatchId();
        fillRequestId = requestId;
        fillBusy = true;
        fillProgress = 0;

        fillProgressUnlisten = await watchContentFillProgress(requestId, (share) => {
            fillProgress = share;
        });

        const composite = options.sampleAllLayers
            ? snapshotComposite(canvasApi?.compositeContext?.() ?? null, width, height)
            : null;
        await fillLayerWithContent(canvas, sel, width, height, options, requestId, composite);
    }

    function cancelFill() {
        if (fillRequestId !== null) cancelBatch(fillRequestId);
    }

    async function stopWatchingFill() {
        const unlisten = fillProgressUnlisten;
        fillProgressUnlisten = null;
        await unlisten?.();
    }

    function isCancelled(error: unknown): boolean {
        return isBackendError(error) && error.code === 'cancelled';
    }

    function definitionName(kind: 'pattern' | 'brush'): string {
        const n =
            kind === 'pattern'
                ? designerLibrary.patterns.length + 1
                : settingsStore.state.designer.brushPresets.filter((preset) => preset.tip).length +
                  1;
        return $t(`designer.define.${kind}.name`, { values: { n } });
    }

    async function defineFromDocument(kind: 'pattern' | 'brush', name: string) {
        const { canvasWidth, canvasHeight, selection } = designerStore.state;
        const area = selectionBounds(selection, canvasWidth, canvasHeight);
        const snapshot = canvasApi?.snapshotDocument(area);
        const context = snapshot?.getContext('2d', { willReadFrequently: true });
        if (!snapshot || !context) return;
        const pixels = context.getImageData(0, 0, snapshot.width, snapshot.height);
        const whole = { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
        try {
            if (kind === 'pattern') {
                const tile = flattenRegion(pixels, whole);
                if (tile && (await designerLibrary.addPattern(name, tile))) {
                    toast.success($t('designer.define.pattern.done', { values: { name } }));
                }
                return;
            }
            const tip = tipFromPixels(pixels, whole);
            const id = tip ? await designerLibrary.addBrushTip(tip) : null;
            if (!tip || !id) return;
            const options = designerStore.state.toolOptions;
            const presets = settingsStore.state.designer.brushPresets;
            const preset = {
                name: uniquePresetName(presets, name, $t),
                size: Math.min(500, Math.max(tip.width, tip.height)),
                hardness: 100,
                opacity: options.opacity,
                flow: options.flow,
                angle: 0,
                roundness: 100,
                spacing: 25,
                scatter: 0,
                tip: id
            };
            settingsStore.updateDesigner({ brushPresets: [...presets, preset] });
            designerStore.setToolOptions({
                size: preset.size,
                hardness: preset.hardness,
                brushAngle: preset.angle,
                brushRoundness: preset.roundness,
                brushSpacing: preset.spacing,
                brushScatter: preset.scatter,
                brushTip: id
            });
            toast.success($t('designer.define.brush.done', { values: { name: preset.name } }));
        } catch (error) {
            logError('Define pattern or brush failed', error);
            toast.error($t('designer.define.failed'));
        }
    }

    async function referenceImage(source: ReferenceSource): Promise<OffscreenCanvas | null> {
        switch (source) {
            case 'document':
                return canvasApi?.snapshotDocument() ?? null;
            case 'clipboard': {
                const png = await readClipboardImage();
                if (png.length === 0) {
                    toast.info($t('designer.reference.clipboardEmpty'));
                    return null;
                }
                return pngToCanvas(png);
            }
            case 'file': {
                const selected = await open({
                    multiple: false,
                    filters: await placeFileFilters($t('common.images'))
                });
                if (typeof selected !== 'string') return null;
                const image = await decodeFileImage(selected);
                const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
                canvas.getContext('2d')?.drawImage(image, 0, 0);
                return canvas;
            }
        }
    }

    async function openReference(source: ReferenceSource) {
        try {
            const image = await referenceImage(source);
            if (image) referenceWindows.open(image);
        } catch (error) {
            logError('Reference image failed', error);
            toast.error($t('designer.reference.failed'));
        }
    }

    async function handlePlaceFile(linked: boolean) {
        let selected: string | string[] | null;
        try {
            selected = await open({
                multiple: false,
                filters: await placeFileFilters($t('common.images'))
            });
        } catch (error) {
            logError('Place file dialog failed', error);
            return;
        }
        if (typeof selected === 'string') await placeFile(selected, linked);
    }

    /** Update Linked Content: the file of the active layer and of all layers linked to it. */
    async function handleUpdateLinked() {
        const link = layerLink(designerStore.getActiveLayer());
        if (!link) return;
        const updated = await runExclusive(() => updateLinkedLayers([link.path], layerHistory));
        if (updated === false) toast.error($t('designer.smart.linkReadFailed'));
    }

    async function handleRelinkFile() {
        const layerId = designerStore.state.activeLayerId;
        if (!layerId || !layerLink(designerStore.getActiveLayer())) return;
        let selected: string | string[] | null;
        try {
            selected = await open({
                multiple: false,
                filters: await placeFileFilters($t('common.images'))
            });
        } catch (error) {
            logError('Relink dialog failed', error);
            return;
        }
        if (typeof selected !== 'string') return;
        const path = selected;
        const relinked = await runExclusive(() => relinkLayer(layerId, path, layerHistory));
        if (relinked === false) toast.error($t('designer.smart.linkReadFailed'));
    }

    /**
     * Changed linked-layer files wait until the document is free; a reload is a history step.
     */
    let changedLinks: string[] = [];
    let linkRetry: ReturnType<typeof setTimeout> | null = null;
    const LINK_RETRY_MS = 500;

    function updateChangedLinks() {
        linkRetry = null;
        if (changedLinks.length === 0) return;
        const { isDrawing, isProcessing } = designerStore.state;
        if (isDrawing || isProcessing || previewing || canvasApi?.editInProgress()) {
            linkRetry = setTimeout(updateChangedLinks, LINK_RETRY_MS);
            return;
        }
        const paths = changedLinks;
        changedLinks = [];
        void runExclusive(() => updateLinkedLayers(paths, layerHistory));
    }

    let watchedLinks = '';
    $effect(() => {
        const paths = linkedPaths(designerStore.state.layers);
        const key = paths.map(pathKey).sort().join('|');
        if (key === watchedLinks) return;
        watchedLinks = key;
        watchLinkedFiles(paths).catch((error) => logError('Linked files watch failed', error));
    });

    $effect(() => {
        const listeners = createListeners();
        void listeners.add(
            () =>
                listen<string[]>(LINKED_FILES_EVENT, (event) => {
                    changedLinks = [...changedLinks, ...event.payload];
                    if (linkRetry === null) updateChangedLinks();
                }),
            (error) => logError('Linked files listener failed', error)
        );
        return () => {
            listeners.dispose();
            if (linkRetry !== null) clearTimeout(linkRetry);
            linkRetry = null;
            if (watchedLinks) void watchLinkedFiles([]).catch(() => undefined);
            watchedLinks = '';
        };
    });

    async function handleReplaceContents() {
        const layerId = designerStore.state.activeLayerId;
        if (designerStore.getActiveLayer()?.kind !== 'smart' || !layerId) return;
        let selected: string | string[] | null;
        try {
            selected = await open({
                multiple: false,
                filters: await placeFileFilters($t('common.images'))
            });
        } catch (error) {
            logError('Replace contents dialog failed', error);
            return;
        }
        if (typeof selected !== 'string') return;
        const path = selected;
        const replaced = designerStore.state.layers.filter((layer) => layer.id === layerId);
        const image = await runExclusive(async () => {
            try {
                return await decodeFileImage(path, (await sourceBudget()).replacing(replaced));
            } catch (error) {
                logError('Replace contents failed', error);
                toast.error($t('designer.smart.replaceFailed'));
                return null;
            }
        });
        if (!image) return;
        smartObjectOps.replaceSmartContents(
            layerId,
            image,
            image.naturalWidth,
            image.naturalHeight,
            layerHistory
        );
    }

    /**
     * Applies an open transform to its own layer first and clears the selection. `linked` makes
     * the layer reload its file when it changes.
     */
    async function placeFile(path: string, linked = false) {
        if (!(await isPlaceableFile(path))) {
            toast.warning(
                $t('toast.unsupportedFormat', { values: { ext: path.split('.').pop() ?? '' } })
            );
            return;
        }
        const image = await runExclusive(async () => {
            try {
                // A smart object keeps the whole image, which the saved project must fit too.
                const admit = placesSmartObject(linked)
                    ? (await sourceBudget()).replacing([])
                    : undefined;
                return await decodeFileImage(path, admit);
            } catch (error) {
                logError('Place file failed', error);
                toast.error($t('designer.placeFile.failed'));
                return null;
            }
        });
        if (!image || !canvasApi) return;
        if (designerStore.state.currentTool === 'transform') {
            designerStore.setTool('move');
            flushSync();
        }
        designerStore.clearSelection();
        const placed = canvasApi.placeImage(
            image,
            image.naturalWidth,
            image.naturalHeight,
            splitExtension(path).stem,
            linked ? path : undefined
        );
        if (!placed) return;
        designerStore.setToolOption('transformMode', 'free');
        designerStore.setTool('transform');
    }

    /** Tauri reports the drop position in physical window pixels; layout uses CSS pixels. */
    function dropOnCanvas(position: { x: number; y: number }): boolean {
        const container = root?.querySelector('.designer-canvas-container');
        if (!container) return false;
        const ratio = window.devicePixelRatio || 1;
        const x = position.x / ratio;
        const y = position.y / ratio;
        const rect = container.getBoundingClientRect();
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false;
        const hit = document.elementFromPoint(x, y);
        return hit !== null && container.contains(hit);
    }

    $effect(() => registerDesignerLeave(askLeave));

    $effect(() => {
        const listeners = createListeners();
        void listeners.add(
            () =>
                listen<{ paths: string[]; position: { x: number; y: number } }>(
                    'tauri://drag-drop',
                    (event) => {
                        const [path] = event.payload.paths;
                        if (!path || !dropOnCanvas(event.payload.position)) return;
                        if (designerStore.state.isProcessing) return;
                        void placeFile(path);
                    }
                ),
            (error) => logError('Designer drop listener failed', error)
        );
        return () => listeners.dispose();
    });

    onMount(() => {
        window.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('keyup', handleKeyUp, true);
        window.addEventListener('blur', releaseHolds);
        getCurrentWindow()
            .isFullscreen()
            .then((fs) => (isFullscreen = fs));
        void pluginAvailable().then((available) => (onnxPluginLoaded = available));
        void designerLibrary.load();

        recoveryTimestamp()
            .then((stamp) => {
                recoverySavedAt = stamp;
                draftKeeper.checked(stamp !== null);
            })
            .catch((error) => {
                logError('Recovery check failed', error);
                return draftKeeper.checkFailed();
            });
    });

    /**
     * Separate values, since `updateDesigner` replaces the settings object wholesale.
     */
    const autosaveEnabled = $derived(settingsStore.state.designer.autosaveEnabled);
    const autosaveIntervalSec = $derived(settingsStore.state.designer.autosaveIntervalSec);

    $effect(() => {
        if (!autosaveEnabled) return;
        const interval = Math.max(10, autosaveIntervalSec) * 1000;
        autosaveTimer = setInterval(() => void autosave(), interval);
        return () => {
            if (autosaveTimer !== null) clearInterval(autosaveTimer);
            autosaveTimer = null;
        };
    });

    onDestroy(() => {
        window.removeEventListener('keydown', handleKeyDown, true);
        window.removeEventListener('keyup', handleKeyUp, true);
        window.removeEventListener('blur', releaseHolds);
        leftDock.dispose();
        rightDock.dispose();
        referenceWindows.clear();
        cancelFill();
        void stopWatchingFill();
        recorder.stop();
        if (pendingStep) finishStep(pendingStep.dialog, false);
    });
</script>

<svelte:window onmousemove={handleDesignerMouseMove} />

<div
    bind:this={root}
    class="designer-mode"
    style:--workspace-bg="color-mix(in srgb, {settingsStore.state.designer.workspaceColor}
    {settingsStore.state.designer.workspaceOpacity}%, transparent)"
    style:--designer-panel-alpha={settingsStore.state.designer.panelOpacity / 100}
    style:--designer-right-panel-width="{settingsStore.state.designer.rightPanelWidth}px"
    transition:fade={{ duration: motionDuration(200) }}
>
    <!-- The long-operation shield blocks only the mouse; without `inert` the panels could still
         change the document from the keyboard after its snapshot was sent to the backend. -->
    <div class="designer-main" inert={designerStore.state.isProcessing}>
        <DesignerCanvas
            {imageData}
            {imagePath}
            {imageRevision}
            {readOnly}
            {width}
            {height}
            bind:canvasApi
            {commands}
        />

        <div class="designer-top-row">
            <DesignerHeader bind:this={header} actions={commands} draggable={!isFullscreen} />
            {#if settingsStore.state.designer.showToolOptions}
                <FloatingPanel
                    panel="options"
                    orientation="horizontal"
                    label={$t('designer.panels.options')}
                    hidden={panelsHidden}
                >
                    <DesignerTopBar
                        onHistory={layerHistory}
                        onArrange={commands.onArrange}
                        onPickColor={(request) => (colorPicker = request)}
                    />
                </FloatingPanel>
            {/if}
        </div>

        <FloatingPanel
            panel="toolbar"
            orientation="vertical"
            label={$t('designer.toolbarLabel')}
            hidden={leftDock.hidden || panelsHidden}
        >
            <DesignerToolbar
                onPickColor={pickSwatchColor}
                onToggleQuickMask={commands.onToggleQuickMask}
            />
        </FloatingPanel>

        <div
            bind:this={rightPanelWrapper}
            class="right-panel-wrapper"
            class:hidden={rightDock.hidden || panelsHidden}
            inert={rightDock.hidden || panelsHidden}
        >
            <DesignerRightPanel
                preview={navigatorPreview}
                viewport={navigatorViewport}
                onCenter={(x, y) => canvasApi?.centerOn(x, y)}
                onPathOp={whenIdle((op, pathId) => {
                    if (op === 'selection') canvasApi?.selectionFromPath(pathId);
                    else if (op === 'stroke') canvasApi?.strokePath(pathId);
                    else if (op === 'fill') canvasApi?.fillPath(pathId);
                    else {
                        designerStore.removePath(pathId);
                        layerHistory('pathRemove', { layerIds: [] });
                    }
                })}
                onEffects={commands.onEffects}
                onMaskOp={whenIdle((op) => {
                    if (op === 'invert') commands.onInvertMask();
                    else if (op === 'apply') commands.onApplyMask();
                    else if (op === 'colorRange') colorRangeTarget = 'mask';
                    else canvasApi?.selectLayerMask(designerStore.state.toolOptions.selectionMode);
                })}
                onColorizeOp={whenIdle(runColorizeOp)}
                onEditStyle={whenIdle((layer) => openStyleDialog(layer.id))}
                onEditAdjustment={whenIdle((layer) => openLayerProperties(layer.id))}
                onEditCorrection={editLayerCorrection}
                onResetCorrection={resetLayerCorrection}
                correctionHistograms={(layerId) => canvasApi?.adjustmentHistograms(layerId) ?? null}
                onEditSmartFilter={whenIdle((layer, filterId, part) =>
                    part === 'blend'
                        ? openSmartFilterBlend(layer.id, filterId)
                        : openSmartFilter(layer.id, filterId)
                )}
                onNewLayerContent={commands}
                smartActions={commands}
                onHistoryJump={whenIdle(handleHistoryJump)}
                onNewSnapshot={whenIdle(handleNewSnapshot)}
                onRestoreSnapshot={whenIdle(handleRestoreSnapshot)}
                onHistory={(action, options) => canvasApi?.saveHistoryState(action, options)}
                onLoadChannel={whenIdle((id, mode) => canvasApi?.loadSelection(id, mode))}
                onSaveChannel={whenIdle(() => canvasApi?.saveSelection(nextSavedSelectionName()))}
                onSample={(point) => canvasApi?.samplePixel(point) ?? null}
                onPlayAction={(steps) => void playAction(steps)}
                bind:activateTab={rightPanelTab}
            />
        </div>

        {#each referenceWindows.windows as reference (reference.id)}
            <ReferenceWindow {reference} />
        {/each}

        <div class="status-bar-slot" class:hidden={panelsHidden} inert={panelsHidden}>
            <DesignerStatusBar
                onFit={commands.onFit}
                onClearGuides={whenIdle(() => {
                    designerStore.clearGuides();
                    layerHistory('guidesClear', { layerIds: [] });
                })}
            />
        </div>
    </div>

    {#if colorPicker}
        <ColorPickerPopup
            color={colorPicker.read()}
            title={colorPicker.title}
            anchor={colorPicker.anchor}
            onColorChange={(color) => colorPicker?.apply(color)}
            onClose={() => (colorPicker = null)}
        />
    {/if}

    {#if showCompare && canvasApi}
        <DesignerCompare
            loadCurrent={canvasApi.getCanvasBlobUrl}
            onClose={() => (showCompare = false)}
        />
    {/if}

    {#if designerStore.state.isProcessing}
        <div
            class="processing-overlay"
            role="status"
            aria-live="polite"
            transition:fade={{ duration: motionDuration(100) }}
        >
            <div class="processing-spinner"></div>
            <span>{$t('removeBg.processing')}</span>
            {#if designerStore.state.processingJob}
                {@const job = designerStore.state.processingJob}
                <div class="processing-track">
                    <ProgressBar value={job.progress * 100} max={100} onDark />
                </div>
                <Button onclick={() => cancelBatch(job.requestId)}>{$t('common.cancel')}</Button>
            {/if}
        </div>
    {/if}
</div>

<ExportDialog
    bind:open={showExport}
    width={designerStore.state.canvasWidth}
    height={designerStore.state.canvasHeight}
    getPng={(size) => canvasApi?.getCanvasPng(size) ?? Promise.reject(new Error('no canvas'))}
    revision={designerStore.state.revision}
    metadata={carriedMetadata(designerStore.documentSource, exportWrite())}
    initial={exportInitial}
    onexport={(options, size, snapshot) => {
        if (pendingStep?.dialog === 'export') pendingStep.applying = true;
        void exportImage(options, size, snapshot).then((exported) =>
            finishStep('export', exported)
        );
    }}
/>

{#if timelapseDialog.component}
    {@const TimelapseDialog = timelapseDialog.component}
    <TimelapseDialog
        bind:open={showTimelapse}
        options={timelapseOptions}
        phase={timelapsePhase}
        progress={timelapseProgress}
        onrecord={(options) => void recordTimelapse(options)}
        oncancel={() => (timelapseCancelled = true)}
    />
{/if}

<ImageSizeDialog
    bind:open={showImageSize}
    width={designerStore.state.canvasWidth}
    height={designerStore.state.canvasHeight}
    initial={imageSizeInitial}
    onapply={whenIdle((size) => {
        canvasApi?.resampleDocument(size);
        finishStep('imageSize', true);
    })}
/>

<CanvasSizeDialog
    bind:open={showCanvasSize}
    width={designerStore.state.canvasWidth}
    height={designerStore.state.canvasHeight}
    initial={canvasSizeInitial}
    onapply={whenIdle((options) => {
        canvasApi?.resizeCanvas(options);
        finishStep('canvasSize', true);
    })}
/>

<AdjustmentDialog
    kind={editedLayerAdjustment?.kind ?? null}
    initial={editedLayerAdjustment}
    onpreview={previewLayerAdjustment}
    oncommit={commitLayerAdjustment}
    oncancel={cancelLayerAdjustment}
    histograms={smartFilterEdit
        ? undefined
        : () =>
              adjustmentLayerId
                  ? (canvasApi?.adjustmentHistograms(adjustmentLayerId) ?? null)
                  : null}
    sampleAt={adjustmentLayerId
        ? (x, y) => canvasApi?.correctionSampleAt(adjustmentLayerId, x, y) ?? null
        : undefined}
/>

<SmartFilterBlendDialog
    filter={blendedSmartFilter}
    name={blendedSmartFilter ? $t(correctionLabelKey(blendedSmartFilter.correction.kind)) : ''}
    onchange={(patch) => {
        if (smartBlendEdit) {
            smartObjectOps.patchSmartFilter(smartBlendEdit.layerId, smartBlendEdit.filterId, patch);
        }
    }}
    onaccept={() => closeSmartFilterBlend(true)}
    oncancel={() => closeSmartFilterBlend(false)}
/>

<SelectionModifyDialog
    kind={modifyKind}
    onapply={whenIdle((kind, amount) => canvasApi?.modifySelection(kind, amount))}
    onclose={() => (modifyKind = null)}
/>

<ColorRangeDialog
    target={colorRangeTarget}
    pixels={(side) => canvasApi?.colorRangePixels(side) ?? null}
    sampleAt={(x, y) => canvasApi?.colorRangeSampleAt(x, y) ?? null}
    foreground={designerStore.state.foregroundColor}
    onapply={whenIdle((options, target) => canvasApi?.applyColorRange(options, target))}
    onclose={() => (colorRangeTarget = null)}
/>

{#if refineEdgeDialog.component}
    {@const RefineEdgeDialog = refineEdgeDialog.component}
    <RefineEdgeDialog
        targets={refineEdgeTargets}
        onpreview={(options) => canvasApi?.previewRefineEdge(options)}
        onapply={async (apply) => {
            await canvasApi?.applyRefineEdge(apply);
        }}
        onclose={closeRefineEdge}
    />
{/if}

<NameDialog
    open={showSaveSelection}
    title={$t('designer.selection.saveTitle')}
    icon="selection"
    label={$t('designer.selection.saveName')}
    hint={$t('designer.selection.saveHint')}
    suggestion={nextSavedSelectionName()}
    onsave={whenIdle((name) => canvasApi?.saveSelection(name))}
    onclose={() => (showSaveSelection = false)}
/>

<NameDialog
    open={defining !== null}
    title={$t(`designer.define.${defining ?? 'pattern'}.title`)}
    icon={defining === 'brush' ? 'toolBrush' : 'pattern'}
    label={$t('designer.define.name')}
    hint={$t(`designer.define.${defining ?? 'pattern'}.hint`)}
    suggestion={definitionName(defining ?? 'pattern')}
    onsave={whenIdle((name) => defineFromDocument(defining ?? 'pattern', name))}
    onclose={() => (defining = null)}
/>

{#if layerStyleDialog.component}
    {@const LayerStyleDialog = layerStyleDialog.component}
    <LayerStyleDialog
        layerId={styleLayerId}
        style={designerStore.state.layers.find((layer) => layer.id === styleLayerId)?.style ?? null}
        light={designerStore.state.globalLight}
        onchange={(style) => {
            if (styleLayerId) designerStore.setLayerStyle(styleLayerId, style);
        }}
        onlight={(light) => designerStore.setGlobalLight(light)}
        onreset={() => {
            if (!styleLayerId) return;
            designerStore.setLayerStyle(styleLayerId, styleBackup);
            designerStore.setGlobalLight(lightBackup);
        }}
        onaccept={() => closeStyleDialog(true)}
        oncancel={() => closeStyleDialog(false)}
    />
{/if}

<AdjustmentDialog
    kind={adjustmentKind}
    initial={pixelAdjustmentInitial}
    onpreview={(adjustment) => canvasApi?.previewAdjustment(adjustment)}
    oncommit={commitAdjustment}
    oncancel={cancelAdjustment}
    histograms={() => canvasApi?.adjustmentHistograms(null) ?? null}
    sampleAt={(x, y) => canvasApi?.correctionSampleAt(null, x, y) ?? null}
    editsLayerPixels
/>

<EffectsDialog
    open={showEffects}
    source={(size) => canvasApi?.squareThumbnail(size) ?? null}
    onapply={whenIdle((preset) => {
        showEffects = false;
        layerOps.addEffect(preset, layerHistory);
    })}
    onclose={() => (showEffects = false)}
/>

<RotateDialog
    bind:open={showRotate}
    width={designerStore.state.canvasWidth}
    height={designerStore.state.canvasHeight}
    initial={rotateInitial}
    onapply={whenIdle((options) => {
        finishStep('rotate', canvasApi?.rotateDocument(options) ?? false);
    })}
/>

<FillDialog
    bind:open={showFill}
    bind:options={fillOptions}
    busy={fillBusy}
    progress={fillProgress}
    onapply={whenIdle(runFill)}
    oncancel={cancelFill}
/>

<Modal
    open={layerOps.layerDeleteRequest.layers.length > 0}
    title={$t('layers.deleteLayer')}
    icon="delete"
    tone="danger"
    compact
    onclose={layerOps.cancelLayerDelete}
>
    <p class="confirm-message">
        {layerOps.layerDeleteRequest.layers.length === 1
            ? $t('dialogs.deleteLayerMessage', {
                  values: { name: layerOps.layerDeleteRequest.layers[0].name }
              })
            : $t('dialogs.deleteLayersMessage', {
                  values: { count: layerOps.layerDeleteRequest.layers.length }
              })}
    </p>
    {#snippet footer()}
        <Button onclick={layerOps.cancelLayerDelete}>{$t('common.cancel')}</Button>
        <Button
            variant="danger"
            autofocus
            onclick={whenIdle(() => layerOps.confirmLayerDelete(layerHistory))}
        >
            {$t('layers.deleteLayer')}
        </Button>
    {/snippet}
</Modal>

<!-- Closing with the cross sets the draft aside for the next entry. Only Discard deletes it. -->
<Modal
    open={recoverySavedAt !== null}
    title={$t('designer.recovery.title')}
    icon="restoreLast"
    compact
    onclose={closeRecoveryOffer}
>
    <p class="confirm-message">
        {$t('designer.recovery.message', {
            values: { time: new Date(recoverySavedAt ?? 0).toLocaleString($locale ?? undefined) }
        })}
    </p>
    {#snippet footer()}
        <Button variant="danger-ghost" class="footer-start" onclick={dismissRecovery}>
            <Icon name="delete" size={16} />
            {$t('designer.recovery.discard')}
        </Button>
        <Button variant="primary" autofocus onclick={whenIdle(restoreRecovery)}>
            <Icon name="restoreLast" size={16} />
            {$t('designer.recovery.restore')}
        </Button>
    {/snippet}
</Modal>

<Modal
    open={pendingProject !== null}
    title={$t('designer.project.replaceTitle')}
    icon="projectFile"
    tone="danger"
    compact
    onclose={() => (pendingProject = null)}
>
    <p class="confirm-message">{$t('designer.project.replaceMessage')}</p>
    {#snippet footer()}
        <Button onclick={() => (pendingProject = null)}>{$t('common.cancel')}</Button>
        <Button
            variant="danger"
            autofocus
            onclick={whenIdle(() => {
                const path = pendingProject;
                pendingProject = null;
                if (path) void openProject(path);
            })}
        >
            {$t('designer.project.open')}
        </Button>
    {/snippet}
</Modal>

<Modal
    bind:open={showExitConfirm}
    title={$t('dialogs.unsavedDesignerTitle')}
    icon="save"
    tone="contrast"
    compact
>
    <div class="confirm-body">
        <p class="confirm-message">{$t('designer.unsavedChanges')}</p>
        {#if hasStructure}
            <p class="confirm-note">{$t('designer.project.structureWarning')}</p>
        {/if}
    </div>
    {#snippet footer()}
        <Button
            variant="danger-ghost"
            class="footer-start"
            onclick={whenIdle(handleDiscardAndExit)}
        >
            <Icon name="reset" size={16} />
            {$t('designer.discardChanges')}
        </Button>
        {#if hasStructure}
            <Button onclick={whenIdle(handleSaveProjectAndExit)}>
                <Icon name="projectFile" size={16} />
                {$t('designer.project.save')}
            </Button>
        {/if}
        <Button variant="primary" autofocus onclick={whenIdle(handleSaveAndExit)}>
            <Icon name="save" size={16} />
            {$t('designer.save')}
        </Button>
    {/snippet}
</Modal>

<style>
    /* Only values missing from the shared --on-dark-* ladder are defined here. */
    .designer-mode {
        --designer-panel-bg: rgba(var(--on-dark-panel-rgb), var(--designer-panel-alpha, 0.92));
        --designer-popover-bg: rgba(var(--on-dark-panel-rgb), 0.97);
        --designer-group-bg: var(--on-dark-scrim-soft);
        --checkbox-accent: var(--on-dark-accent);
        --checkbox-mark: var(--on-dark-strong);
        --underline-focus: var(--on-dark-accent);
        /* Header button height with padding and border; the options bar matches the header. */
        --designer-bar-height: calc(28px + 2 * var(--space-3xs) + 2px);
        --designer-top-row-height: 52px;
        --designer-bottom-row-height: 46px;
        --designer-right-reserve: calc(var(--designer-right-panel-width, 270px) + 64px);
        --designer-chrome-bg: var(--on-dark-panel);
        /* Light blue, as in Photoshop. */
        --designer-guide: rgba(0, 200, 255, 0.8);
        /* Field backgrounds are opaque so the image does not show through. Here --bg-secondary
           is lighter than --bg-tertiary, the reverse of the theme. */
        --designer-field-bg: rgba(40, 40, 40, 0.8);
        --designer-field-bg-strong: rgba(55, 55, 55, 0.8);

        position: fixed;
        inset: 0;
        z-index: var(--z-modal);
        background: var(--workspace-bg, #000000);
        display: flex;
        flex-direction: column;
        --fullscreen-text: var(--on-dark-strong);
        --fullscreen-text-muted: var(--on-dark-secondary);
        --fullscreen-panel-bg: var(--designer-panel-bg);
        --fullscreen-panel-border: var(--on-dark-border);
        --bg-tertiary: var(--designer-field-bg);
        --bg-secondary: var(--designer-field-bg-strong);
        color-scheme: dark;
        -webkit-app-region: no-drag;
    }

    .designer-main {
        flex: 1;
        display: flex;
        position: relative;
        overflow: hidden;
    }

    .designer-top-row {
        position: absolute;
        top: var(--space-sm);
        left: var(--space-sm);
        right: calc(var(--window-controls-reserve) + var(--space-sm));
        z-index: 23;
        display: flex;
        align-items: flex-start;
        flex-wrap: wrap;
        gap: var(--space-xs);
        pointer-events: none;
    }

    .confirm-body {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
    }

    .confirm-body,
    .confirm-message {
        width: min(440px, 80vw);
    }

    .confirm-message {
        margin: 0;
        font-size: var(--font-lg);
        line-height: 1.5;
        color: var(--text-primary);
    }

    .confirm-note {
        margin: 0;
        font-size: var(--font-sm);
        line-height: 1.5;
        color: var(--text-secondary);
    }

    .processing-overlay {
        position: absolute;
        inset: 0;
        background: var(--on-dark-scrim);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--space-lg);
        z-index: 100;
    }

    .processing-spinner {
        width: 36px;
        height: 36px;
        border: 2.5px solid var(--on-dark-dim);
        border-top-color: var(--on-dark);
        border-radius: var(--radius-round);
        animation: rinva-spin 0.8s linear infinite;
    }

    .processing-overlay span {
        color: var(--on-dark-secondary);
        font-size: var(--font-md);
    }

    .processing-track {
        width: 60%;
        max-width: 320px;
    }

    .right-panel-wrapper {
        transition:
            opacity var(--duration-base),
            transform var(--duration-base);
    }

    .right-panel-wrapper.hidden {
        opacity: 0;
        transform: translateX(100%);
        pointer-events: none;
    }

    /* The wrapper exists only to carry `inert`. */
    .status-bar-slot {
        display: contents;
    }

    .status-bar-slot :global(.status-bar) {
        transition: opacity var(--duration-base);
    }

    .status-bar-slot.hidden :global(.status-bar) {
        opacity: 0;
        pointer-events: none;
    }
</style>
