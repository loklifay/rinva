import type { LayerStyle } from './designer.js';

export type Theme = 'light' | 'dark' | 'system';
/** Taskbar and tray icon tone; `auto` follows the Windows taskbar theme. */
export type AppIconStyle = 'auto' | 'light' | 'dark';
export type BackgroundType = 'transparent' | 'checkerboard' | 'color';
/** `date` is the modification date, `taken` the capture date from EXIF or XMP. */
export type SortBy = 'name' | 'date' | 'created' | 'taken' | 'type' | 'size' | 'rating';
export type SortOrder = 'asc' | 'desc';
export type GroupBy = 'none' | 'name' | 'date' | 'type' | 'size';
export type SlideshowTransition = 'fade' | 'slide' | 'none';
export type WheelMode = 'zoom' | 'navigate';
export type AutoOption = 'yes' | 'no' | 'auto';
export type ThumbnailInteractionMode = 'resize' | 'scroll' | 'navigate';
export type HideOnFocusLoss = 'yes' | 'no' | 'fullscreen';
/** View of the next frame on navigation: fit, keep zoom and pan, or actual pixels. */
export type ZoomOnNavigate = 'fit' | 'keep' | 'actual';
export type CopyFormat = 'original' | 'webp';
export type MagnifierActivation = 'hold' | 'toggle';
export type DetailsPanelPosition = 'top-left' | 'top-right' | 'bottom-left';
export type BreadcrumbsVisibility = 'hover' | 'always';

export interface BackgroundSettings {
    type: BackgroundType;
    color: string;
}

/** Accent preset; `mono` is maximum contrast to the background. */
export type AccentPreset =
    | 'mono'
    | 'blue'
    | 'indigo'
    | 'sky'
    | 'teal'
    | 'green'
    | 'lime'
    | 'amber'
    | 'orange'
    | 'red'
    | 'pink'
    | 'purple'
    | 'custom';

export interface AccentSettings {
    preset: AccentPreset;
    /** Kept while a preset is selected. */
    custom: string;
    /** Use the hue as is, without adjusting lightness to the theme. */
    exact: boolean;
}

export type SettingsScale = 75 | 100 | 125 | 150;

export type ScaleMode = 'viewer' | 'gallery' | 'designer';

/** Percent, on top of the global scale. */
export type ModeScaleSettings = Record<ScaleMode, number>;

export interface AppearanceSettings {
    theme: Theme;
    appIcon: AppIconStyle;
    language: string;
    windowedBackground: BackgroundSettings;
    fullscreenBackground: BackgroundSettings;
    thumbnailSize: number;
    showThumbnailsDefault: AutoOption;
    maxZoomPercent: number;
    windowOpacity: number;
    fullscreenOpacity: number;
    imageInfoOpacity: number;
    lastThumbnailsVisible: boolean;
    settingsNavCollapsed: boolean;
    detailsPanelPosition: DetailsPanelPosition;
    /** CSS pixels. */
    detailsPanelWidth: number;
    settingsScale: SettingsScale;
    /** Percent, on top of the Windows scale. */
    interfaceScale: number;
    modeScale: ModeScaleSettings;
    galleryPreviewBackground: BackgroundSettings;
    breadcrumbsVisibility: BreadcrumbsVisibility;
    accent: AccentSettings;
}

export interface WindowSettings {
    startMaximized: boolean;
    autoHidePanelInFullscreen: boolean;
    rememberSize: boolean;
    residentMode: boolean;
    svgExplorerThumbnails: boolean;
    lastWidth?: number;
    lastHeight?: number;
    lastX?: number;
    lastY?: number;
}

export interface BehaviorSettings {
    wheelMode: WheelMode;
    loopGallery: boolean;
    sortBy: SortBy;
    sortOrder: SortOrder;
    groupBy: GroupBy;
    groupOrder: SortOrder;
    ctrlWheelToggle: boolean;
    /** Navigate frames by dragging past the image. */
    swipeNavigation: boolean;
    /** Moving left opens the previous frame. */
    swipeNavigationInvert: boolean;
    zoomOnNavigate: ZoomOnNavigate;
    thumbnailInteraction: ThumbnailInteractionMode;
    hideOnFocusLoss: HideOnFocusLoss;
    anonymizeCopyName: boolean;
    copyFormat: CopyFormat;
    /** Lossy WebP quality; 100 means lossless. */
    copyWebpQuality: number;
    /** Lowercase extensions converted to WebP. */
    copyWebpFormats: string[];
    copyWebpOnlySmaller: boolean;
    /** Extensions are listed one by one instead of by group. */
    copyWebpAdvanced: boolean;
    /** A cut also hands Explorer the XMP sidecars, so they move with the image. */
    cutWithSidecars: boolean;
    /** Rating stars on tiles and above the name, sort key, filter. */
    showRatings: boolean;
    /** Color label dot on tiles, circles above the name, filter. */
    showLabels: boolean;
    checkUpdatesOnStartup: boolean;
}

export interface SlideshowSettings {
    interval: number;
    transition: SlideshowTransition;
    loopSlideshow: boolean;
    shuffle: boolean;
}

export interface MagnifierSettings {
    enabled: boolean;
    key: string;
    activation: MagnifierActivation;
    zoom: number;
    size: number;
}

export type ColorPickerPosition = 'top-left' | 'top-right' | 'bottom-left';
export type ColorPickerActivation = 'hold' | 'toggle';

export interface ColorPickerSettings {
    enabled: boolean;
    position: ColorPickerPosition;
    activation: ColorPickerActivation;
}

export type MiniMapPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export type MiniMapScale = 75 | 100 | 125 | 150 | 175 | 200;

export interface MiniMapSettings {
    enabled: boolean;
    position: MiniMapPosition;
    scale: MiniMapScale;
}

export type CropGridMode = 'fixed' | 'adaptive';

export interface CropSettings {
    gridColor: string;
    gridMode: CropGridMode;
    overwriteOriginal: boolean;
}

export type ViewMode = 'viewer' | 'gallery' | 'designer';

export interface TrashSettings {
    maxItems: number;
}

export type DuplicateHashMethod = 'exact' | 'perceptual' | 'both';

export interface DuplicateSettings {
    hashMethod: DuplicateHashMethod;
    similarityThreshold: number;
    includeSubfolders: boolean;
    minFileSize: number;
}

export type BackgroundRemovalProvider = 'local' | 'remove-bg' | 'carve-photos';
export type LocalModelType = 'rmbg-1.4' | 'birefnet' | 'u2net' | 'u2net-lite' | 'isnet' | 'custom';
export type InferenceDevice = 'auto' | 'gpu' | 'cpu';

export interface BackgroundRemovalSettings {
    enabled: boolean;
    provider: BackgroundRemovalProvider;
    localModel: LocalModelType;
    customModelPath: string | null;
    modelsDirectory: string | null;
    device: InferenceDevice;
    downloadedModels: string[];
    removeBgApiKey: string | null;
    carvePhotosApiKey: string | null;
}

export interface ConvertSettings {
    jpegQuality: number;
    webpQuality: number;
    pngCompression: number;
    defaultBackgroundColor: string;
    lastFormat: string;
    svgExportWidth: number;
    svgExportHeight: number;
    svgMaintainAspect: boolean;
}

export interface GallerySettings {
    scale: number;
    minColumnWidth: number;
    gap: number;
    backgroundOpacity: number;
    borderRadius: number;
    borderWidth: number;
    /** Header bars above groups; grouping itself lives in `behavior`. */
    showGroupHeaders: boolean;
}

export type ToolbarZone = 'left' | 'center' | 'right';
export type ToolbarPosition = 'bottom' | 'top';

export interface ToolbarItemConfig {
    /** Action id from TOOLBAR_ACTIONS or `separator:<n>`. */
    id: string;
    visible: boolean;
    /** Collapse weight in a narrow window, integer 0–100; unset uses the action default. */
    priority?: number;
}

export interface ToolbarSettings {
    left: ToolbarItemConfig[];
    center: ToolbarItemConfig[];
    right: ToolbarItemConfig[];
    iconSize: number;
    gap: number;
    hideDisabled: boolean;
    position: ToolbarPosition;
    autoHide: boolean;
}

export interface ShortcutSettings {
    next: string;
    prev: string;
    first: string;
    last: string;
    nextFrame: string;
    prevFrame: string;
    rating0: string;
    rating1: string;
    rating2: string;
    rating3: string;
    rating4: string;
    rating5: string;
    help: string;
    zoomIn: string;
    zoomOut: string;
    zoomReset: string;
    zoomActual: string;
    fitMode: string;
    rotateRight: string;
    rotateLeft: string;
    flipHorizontal: string;
    flipVertical: string;
    saveAs: string;
    copy: string;
    copyAsFile: string;
    cutFile: string;
    paste: string;
    duplicateFile: string;
    delete: string;
    openInExplorer: string;
    undo: string;
    redo: string;
    maximize: string;
    fullscreen: string;
    info: string;
    settings: string;
    openFile: string;
    toggleThumbnails: string;
    rename: string;
    copyPath: string;
    changeFolder: string;
    closeApp: string;
    magnifier: string;
    colorPicker: string;
    crop: string;
    miniMap: string;
    search: string;
    restoreLast: string;
    findDuplicates: string;
    removeBackground: string;
    designer: string;
    print: string;
    compare: string;
    slideshow: string;
}

export type DesignerCanvasBackgroundType = 'transparent' | 'checkerboard' | 'color';

export interface DesignerCanvasBackground {
    type: DesignerCanvasBackgroundType;
    color: string;
    checkerboardSize: number;
    checkerboardColor1: string;
    checkerboardColor2: string;
}

export interface DesignerShortcutSettings {
    toolMove: string;
    toolSelectRectangle: string;
    toolSelectEllipse: string;
    toolLasso: string;
    toolPolygonLasso: string;
    toolMagneticLasso: string;
    toolMagicWand: string;
    toolQuickSelect: string;
    toolCrop: string;
    toolEyedropper: string;
    toolBrush: string;
    toolPencil: string;
    toolStamp: string;
    toolHistoryBrush: string;
    toolHealingBrush: string;
    toolEraser: string;
    toolGradient: string;
    toolFill: string;
    toolBlur: string;
    toolSharpen: string;
    toolDodge: string;
    toolRedEye: string;
    toolText: string;
    toolShapeRectangle: string;
    toolHand: string;
    toolZoom: string;
    save: string;
    saveAs: string;
    undo: string;
    redo: string;
    selectAll: string;
    deselect: string;
    invertSelection: string;
    cut: string;
    copy: string;
    paste: string;
    pasteInPlace: string;
    pasteInto: string;
    copyToNewLayer: string;
    cutToNewLayer: string;
    copyMerged: string;
    deleteSelection: string;
    fill: string;
    fillForeground: string;
    fillBackground: string;
    newLayer: string;
    invertColors: string;
    transform: string;
    transformAgain: string;
    transformWarp: string;
    transformPuppet: string;
    contentAwareScale: string;
    swapColors: string;
    resetColors: string;
    brushSizeIncrease: string;
    brushSizeDecrease: string;
    brushHardnessIncrease: string;
    brushHardnessDecrease: string;
    togglePanels: string;
    toggleFullscreen: string;
    toggleGuides: string;
    toggleRulers: string;
    flipHorizontal: string;
    flipVertical: string;
    corrections: string;
    zoomIn: string;
    zoomOut: string;
    fitToWindow: string;
    zoomActual: string;
    /** Hold to rotate the view; a tap without dragging selects a tool sharing the key. */
    rotateView: string;
    mirrorView: string;
    wrapAround: string;
    imageSize: string;
    canvasSize: string;
    levels: string;
    curves: string;
    colorBalance: string;
    desaturate: string;
    blackWhite: string;
    groupLayers: string;
    ungroupLayers: string;
    mergeDown: string;
    mergeVisible: string;
    stampVisible: string;
    selectLayerAbove: string;
    selectLayerBelow: string;
    addLayerAboveToSelection: string;
    addLayerBelowToSelection: string;
    moveLayerUp: string;
    moveLayerDown: string;
    moveLayerToTop: string;
    moveLayerToBottom: string;
    quickMask: string;
    refineEdge: string;
}

/**
 * Floating panel position: fraction 0–1 of its travel along each axis (window size
 * minus panel size). Out-of-range values are ignored.
 */
export interface DesignerPanelPoint {
    x: number;
    y: number;
}

export interface DesignerPanelPositions {
    toolbar: DesignerPanelPoint | null;
    options: DesignerPanelPoint | null;
}

export interface DesignerPanelGroupLayout {
    tabs: string[];
    active: string;
    /** Height share relative to sibling groups. */
    flex: number;
}

/** Steps are validated by `readActionSets` on read. */
export interface DesignerAction {
    id: string;
    name: string;
    steps: unknown[];
}

export interface DesignerActionSet {
    id: string;
    name: string;
    actions: DesignerAction[];
}

export interface DesignerLibraryStyle {
    id: string;
    name: string;
    style: LayerStyle;
}

export interface BrushPreset {
    name: string;
    size: number;
    hardness: number;
    opacity: number;
    flow: number;
    angle: number;
    roundness: number;
    spacing: number;
    scatter: number;
    /** Stamp image from the designer library; absent means round. */
    tip?: string;
    /**
     * Brush dynamics bindings; absent leaves dynamics unchanged. Validated by
     * `readDynamics`; a newer Rinva may have written the file.
     */
    dynamics?: unknown;
}

export interface DesignerSettings {
    defaultBrushSize: number;
    defaultBrushHardness: number;
    defaultBrushOpacity: number;
    defaultBrushFlow: number;
    brushSizeStep: number;
    brushSmoothing: number;
    /** A brush, pencil or eraser stroke held in place snaps to a clean shape. */
    quickShape: boolean;
    showToolOptions: boolean;
    foregroundColor: string;
    backgroundColor: string;
    gridVisible: boolean;
    snapToGrid: boolean;
    /** Snap moved content to other layers, canvas and guides; Ctrl disables it while held. */
    smartGuides: boolean;
    /** Snap brush strokes to drawing assistants; Ctrl at press disables it for that stroke. */
    snapToAssistants: boolean;
    /** Isometric grid of triangles with side `gridSize`. */
    gridIsometric: boolean;
    /** Rays from the vanishing points of perspective assistants. */
    perspectiveGrid: boolean;
    gridSize: number;
    historyLimit: number;
    historyMemoryLimitMb: number;
    canvasBackground: DesignerCanvasBackground;
    canvasBackgroundOpacity: number;
    workspaceColor: string;
    /** Percent; below 100 the desktop shows through. */
    workspaceOpacity: number;
    panelOpacity: number;
    /** Where the user dragged floating panels; `null` is the default place. */
    panelPositions: DesignerPanelPositions;
    rightPanelWidth: number;
    /** Right-panel tab groups top to bottom; empty is the default layout. */
    rightPanelLayout: DesignerPanelGroupLayout[];
    /** GPU flatten for the screen; file, export and history always flatten on the CPU. */
    gpuAcceleration: boolean;
    /**
     * Video memory budget for GPU flatten, MB. WebGL cannot report VRAM size,
     * and overuse loses the context.
     */
    gpuMemoryLimitMb: number;
    autoHideLeftPanel: boolean;
    autoHideRightPanel: boolean;
    autoHideDelay: number;
    showRulersDefault: boolean;
    showGuidesDefault: boolean;
    zoomSpeed: number;
    /** Ctrl+wheel zooms around the cursor; when off it scrolls horizontally. */
    ctrlWheelZoom: boolean;
    /** "Place file" inserts a smart object, as in Photoshop. */
    placeAsSmartObject: boolean;
    /** "Export" keeps capture coordinates from the source. */
    keepGpsOnExport: boolean;
    /** "Export" keeps place names from the source. */
    keepPlaceNamesOnExport: boolean;
    snapToPixels: boolean;
    marchingAntsSpeed: number;
    autosaveEnabled: boolean;
    autosaveIntervalSec: number;
    brushPresets: BrushPreset[];
    /** `#rrggbb`, in user order. */
    swatches: string[];
    /** Validated by `readLibraryStyles` on read. */
    libraryStyles: DesignerLibraryStyle[];
    /** Validated by `readActionSets` on read. */
    actionSets: DesignerActionSet[];
    shortcuts: DesignerShortcutSettings;
}

/** Keyword the user saved in captions. */
export interface KeywordUse {
    word: string;
    /** Number of saves containing it. */
    uses: number;
    /** Last save, seconds since the epoch. */
    lastUsed: number;
}

export interface AppSettings {
    version: string;
    appearance: AppearanceSettings;
    window: WindowSettings;
    behavior: BehaviorSettings;
    slideshow: SlideshowSettings;
    shortcuts: ShortcutSettings;
    recentFolders: string[];
    keywordDictionary: KeywordUse[];
    /** Recent "Copy to…" and "Move to…" folders, newest first. */
    recentDestinations: string[];
    magnifier: MagnifierSettings;
    colorPicker: ColorPickerSettings;
    crop: CropSettings;
    gallery: GallerySettings;
    viewMode: ViewMode;
    miniMap: MiniMapSettings;
    trash: TrashSettings;
    duplicates: DuplicateSettings;
    convert: ConvertSettings;
    backgroundRemoval: BackgroundRemovalSettings;
    designer: DesignerSettings;
    toolbar: ToolbarSettings;
}

/** Sections made of named fields. The rest are lists and single values. */
type FieldSection = {
    [Section in keyof AppSettings]: AppSettings[Section] extends string | readonly unknown[]
        ? never
        : Section;
}[keyof AppSettings];

/** Fields of several sections, for example those one settings tab edits. */
export type SettingsFields = {
    readonly [Section in FieldSection]?: readonly (keyof AppSettings[Section])[];
};

const shown = (...ids: string[]): ToolbarItemConfig[] => ids.map((id) => ({ id, visible: true }));

/**
 * Settings schema revision, bumped only when a saved file must be rebuilt.
 * New fields get serde defaults and do not change it.
 */
export const SETTINGS_REVISION = 3;

export const defaultSettings: AppSettings = {
    version: String(SETTINGS_REVISION),
    appearance: {
        theme: 'system',
        appIcon: 'auto',
        language: 'system',
        windowedBackground: {
            type: 'checkerboard',
            color: '#808080'
        },
        fullscreenBackground: {
            type: 'checkerboard',
            color: '#808080'
        },
        thumbnailSize: 50,
        showThumbnailsDefault: 'auto',
        maxZoomPercent: 600,
        windowOpacity: 100,
        fullscreenOpacity: 40,
        imageInfoOpacity: 80,
        lastThumbnailsVisible: true,
        settingsNavCollapsed: true,
        detailsPanelPosition: 'top-right',
        detailsPanelWidth: 320,
        settingsScale: 100,
        interfaceScale: 100,
        modeScale: { viewer: 100, gallery: 100, designer: 100 },
        galleryPreviewBackground: {
            type: 'checkerboard',
            color: '#808080'
        },
        breadcrumbsVisibility: 'hover',
        accent: {
            preset: 'mono',
            custom: '#3b82f6',
            exact: false
        }
    },
    window: {
        startMaximized: false,
        autoHidePanelInFullscreen: true,
        rememberSize: true,
        residentMode: false,
        svgExplorerThumbnails: false
    },
    behavior: {
        wheelMode: 'zoom',
        loopGallery: true,
        sortBy: 'name',
        sortOrder: 'asc',
        groupBy: 'none',
        groupOrder: 'desc',
        ctrlWheelToggle: true,
        swipeNavigation: false,
        swipeNavigationInvert: false,
        zoomOnNavigate: 'fit',
        thumbnailInteraction: 'navigate',
        hideOnFocusLoss: 'yes',
        anonymizeCopyName: false,
        copyFormat: 'original',
        copyWebpQuality: 90,
        copyWebpFormats: [
            'png',
            'bmp',
            'gif',
            'tiff',
            'tif',
            'ico',
            'heic',
            'heif',
            'jxl',
            'cr2',
            'cr3',
            'nef',
            'arw',
            'dng',
            'orf',
            'raf',
            'pef',
            'srw',
            'rw2'
        ],
        copyWebpOnlySmaller: true,
        copyWebpAdvanced: false,
        cutWithSidecars: true,
        showRatings: true,
        showLabels: true,
        checkUpdatesOnStartup: true
    },
    slideshow: {
        interval: 5000,
        transition: 'fade',
        loopSlideshow: true,
        shuffle: false
    },
    shortcuts: {
        next: 'ArrowRight',
        prev: 'ArrowLeft',
        first: 'Home',
        last: 'End',
        zoomIn: 'Ctrl+Equal',
        zoomOut: 'Ctrl+Minus',
        zoomReset: 'Ctrl+0',
        zoomActual: 'Ctrl+1',
        fitMode: 'F',
        rotateRight: 'R',
        rotateLeft: 'Shift+R',
        flipHorizontal: 'H',
        flipVertical: 'Shift+V',
        saveAs: 'Ctrl+S',
        copy: 'Ctrl+C',
        copyAsFile: 'Ctrl+Alt+C',
        cutFile: 'Ctrl+X',
        paste: 'Ctrl+V',
        duplicateFile: 'Ctrl+Shift+D',
        delete: 'Delete',
        openInExplorer: 'Ctrl+Shift+E',
        undo: 'Ctrl+Z',
        redo: 'Ctrl+Shift+Z',
        maximize: 'F11',
        fullscreen: 'F12',
        info: 'I',
        settings: 'Ctrl+Comma',
        openFile: 'Ctrl+O',
        toggleThumbnails: 'T',
        rename: 'F2',
        copyPath: 'Ctrl+Shift+C',
        changeFolder: 'Ctrl+Shift+O',
        closeApp: 'Escape',
        magnifier: 'Z',
        colorPicker: 'C',
        crop: 'X',
        miniMap: '',
        search: 'Ctrl+F',
        restoreLast: 'Ctrl+Shift+T',
        findDuplicates: 'Ctrl+D',
        removeBackground: 'B',
        designer: 'D',
        print: 'Ctrl+P',
        compare: 'Ctrl+Shift+K',
        slideshow: 'F5',
        nextFrame: 'PageDown',
        prevFrame: 'PageUp',
        rating0: '0',
        rating1: '1',
        rating2: '2',
        rating3: '3',
        rating4: '4',
        rating5: '5',
        help: 'F1'
    },
    recentFolders: [],
    keywordDictionary: [],
    recentDestinations: [],
    magnifier: {
        enabled: true,
        key: 'Z',
        activation: 'hold',
        zoom: 2.0,
        size: 200
    },
    colorPicker: {
        enabled: true,
        position: 'top-left',
        activation: 'hold'
    },
    crop: {
        gridColor: '#ffffff',
        gridMode: 'adaptive',
        overwriteOriginal: false
    },
    gallery: {
        scale: 100,
        minColumnWidth: 200,
        gap: 8,
        backgroundOpacity: 85,
        borderRadius: -1,
        borderWidth: 2,
        showGroupHeaders: true
    },
    viewMode: 'viewer',
    miniMap: {
        enabled: false,
        position: 'bottom-right',
        scale: 100
    },
    trash: {
        maxItems: 3
    },
    duplicates: {
        hashMethod: 'both',
        similarityThreshold: 90,
        includeSubfolders: false,
        minFileSize: 1024
    },
    convert: {
        jpegQuality: 95,
        webpQuality: 80,
        pngCompression: 6,
        defaultBackgroundColor: '#FFFFFF',
        lastFormat: '',
        svgExportWidth: 1024,
        svgExportHeight: 1024,
        svgMaintainAspect: true
    },
    backgroundRemoval: {
        enabled: true,
        provider: 'local',
        localModel: 'rmbg-1.4',
        customModelPath: null,
        modelsDirectory: null,
        device: 'auto',
        downloadedModels: [],
        removeBgApiKey: null,
        carvePhotosApiKey: null
    },
    designer: {
        defaultBrushSize: 20,
        defaultBrushHardness: 100,
        defaultBrushOpacity: 100,
        defaultBrushFlow: 100,
        brushSizeStep: 1,
        brushSmoothing: 0,
        quickShape: false,
        showToolOptions: true,
        foregroundColor: '#000000',
        backgroundColor: '#FFFFFF',
        gridVisible: false,
        snapToGrid: false,
        smartGuides: true,
        snapToAssistants: true,
        gridIsometric: false,
        perspectiveGrid: false,
        gridSize: 16,
        historyLimit: 50,
        historyMemoryLimitMb: 500,
        canvasBackground: {
            type: 'checkerboard',
            color: '#808080',
            checkerboardSize: 16,
            checkerboardColor1: '#333333',
            checkerboardColor2: '#222222'
        },
        canvasBackgroundOpacity: 100,
        workspaceColor: '#000000',
        workspaceOpacity: 100,
        panelOpacity: 92,
        panelPositions: { toolbar: null, options: null },
        rightPanelWidth: 270,
        rightPanelLayout: [],
        gpuAcceleration: true,
        gpuMemoryLimitMb: 2048,
        autoHideLeftPanel: false,
        autoHideRightPanel: false,
        autoHideDelay: 300,
        showRulersDefault: false,
        showGuidesDefault: false,
        zoomSpeed: 1.0,
        ctrlWheelZoom: true,
        placeAsSmartObject: true,
        keepGpsOnExport: false,
        keepPlaceNamesOnExport: false,
        snapToPixels: false,
        marchingAntsSpeed: 1.0,
        autosaveEnabled: true,
        autosaveIntervalSec: 60,
        brushPresets: [
            {
                name: 'Soft round',
                size: 20,
                hardness: 0,
                opacity: 100,
                flow: 100,
                angle: 0,
                roundness: 100,
                spacing: 25,
                scatter: 0
            },
            {
                name: 'Hard round',
                size: 20,
                hardness: 100,
                opacity: 100,
                flow: 100,
                angle: 0,
                roundness: 100,
                spacing: 25,
                scatter: 0
            },
            {
                name: 'Flat',
                size: 40,
                hardness: 100,
                opacity: 100,
                flow: 100,
                angle: 45,
                roundness: 20,
                spacing: 10,
                scatter: 0
            },
            {
                name: 'Spatter',
                size: 30,
                hardness: 0,
                opacity: 100,
                flow: 60,
                angle: 0,
                roundness: 100,
                spacing: 60,
                scatter: 120
            }
        ],
        swatches: [],
        libraryStyles: [],
        actionSets: [],
        shortcuts: {
            toolMove: 'V',
            toolSelectRectangle: 'M',
            toolSelectEllipse: '',
            toolLasso: 'L',
            toolPolygonLasso: '',
            toolMagneticLasso: '',
            toolMagicWand: 'W',
            toolQuickSelect: '',
            toolCrop: 'C',
            toolEyedropper: 'I',
            toolBrush: 'B',
            toolPencil: 'P',
            toolStamp: 'S',
            toolHistoryBrush: 'Y',
            toolHealingBrush: 'J',
            toolEraser: 'E',
            toolGradient: 'G',
            toolFill: 'K',
            toolBlur: '',
            toolSharpen: 'N',
            toolDodge: 'O',
            toolRedEye: 'Shift+J',
            toolText: 'T',
            toolShapeRectangle: 'U',
            toolHand: 'H',
            toolZoom: 'Z',
            save: 'Ctrl+S',
            saveAs: 'Ctrl+Shift+S',
            undo: 'Ctrl+Z',
            redo: 'Ctrl+Shift+Z',
            selectAll: 'Ctrl+A',
            deselect: 'Ctrl+D',
            invertSelection: 'Ctrl+Shift+I',
            cut: 'Ctrl+X',
            copy: 'Ctrl+C',
            paste: 'Ctrl+V',
            pasteInPlace: 'Ctrl+Shift+V',
            pasteInto: 'Ctrl+Alt+Shift+V',
            copyToNewLayer: 'Ctrl+J',
            cutToNewLayer: 'Ctrl+Shift+J',
            copyMerged: 'Ctrl+Shift+C',
            deleteSelection: 'Delete',
            fill: 'Shift+F5',
            fillForeground: 'Alt+Backspace',
            fillBackground: 'Ctrl+Backspace',
            newLayer: 'Ctrl+Shift+N',
            invertColors: 'Ctrl+I',
            transform: 'Ctrl+T',
            transformAgain: 'Ctrl+Shift+T',
            transformWarp: '',
            transformPuppet: '',
            contentAwareScale: 'Ctrl+Alt+Shift+C',
            swapColors: 'X',
            resetColors: 'D',
            brushSizeIncrease: 'BracketRight',
            brushSizeDecrease: 'BracketLeft',
            brushHardnessIncrease: 'Shift+BracketRight',
            brushHardnessDecrease: 'Shift+BracketLeft',
            togglePanels: 'Tab',
            toggleFullscreen: 'F',
            toggleGuides: 'Ctrl+Semicolon',
            toggleRulers: 'Ctrl+Shift+Semicolon',
            flipHorizontal: 'Shift+H',
            flipVertical: 'Shift+V',
            corrections: 'Ctrl+U',
            zoomIn: 'Ctrl+Equal',
            zoomOut: 'Ctrl+Minus',
            fitToWindow: 'Ctrl+0',
            zoomActual: 'Ctrl+1',
            rotateView: 'R',
            mirrorView: 'Alt+M',
            wrapAround: 'Alt+W',
            imageSize: 'Ctrl+Alt+I',
            canvasSize: 'Ctrl+Alt+C',
            levels: 'Ctrl+L',
            curves: 'Ctrl+M',
            colorBalance: 'Ctrl+B',
            desaturate: 'Ctrl+Shift+U',
            blackWhite: 'Ctrl+Alt+Shift+B',
            groupLayers: 'Ctrl+G',
            ungroupLayers: 'Ctrl+Shift+G',
            mergeDown: 'Ctrl+E',
            mergeVisible: 'Ctrl+Shift+E',
            stampVisible: 'Ctrl+Alt+Shift+E',
            selectLayerAbove: 'Alt+BracketRight',
            selectLayerBelow: 'Alt+BracketLeft',
            addLayerAboveToSelection: 'Alt+Shift+BracketRight',
            addLayerBelowToSelection: 'Alt+Shift+BracketLeft',
            moveLayerUp: 'Ctrl+BracketRight',
            moveLayerDown: 'Ctrl+BracketLeft',
            moveLayerToTop: 'Ctrl+Shift+BracketRight',
            moveLayerToBottom: 'Ctrl+Shift+BracketLeft',
            quickMask: 'Q',
            refineEdge: 'Ctrl+Alt+R'
        }
    },
    toolbar: {
        left: shown(
            'settings',
            'changeFolder',
            'separator:1',
            'gallery',
            'sort',
            'separator:2',
            'toggleThumbnails',
            'info',
            'magnifier',
            'colorPicker'
        ),
        center: shown(
            'rotateLeft',
            'rotateRight',
            'separator:3',
            'flipHorizontal',
            'flipVertical',
            'separator:4',
            'crop',
            'separator:5',
            'convert',
            'resize',
            'print',
            'separator:6',
            'designer'
        ),
        right: shown('zoomValue', 'zoomOut', 'zoomSlider', 'zoomIn', 'zoomReset'),
        iconSize: 18,
        gap: 4,
        hideDisabled: false,
        position: 'bottom',
        autoHide: false
    }
};
