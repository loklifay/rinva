import { defaultSettings, type SettingsFields } from '#lib/types/settings.js';

/** In the order the tabs appear on the left. */
export const SETTINGS_TABS = [
    'appearance',
    'behavior',
    'display',
    'toolbar',
    'tools',
    'bgRemoval',
    'designer',
    'hotkeys'
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

function fieldsOf<Section extends object>(section: Section): (keyof Section)[] {
    return Object.keys(section) as (keyof Section)[];
}

/**
 * Settings each tab's reset returns to the defaults. The other fields of a section belong to
 * another tab or are kept by the app itself.
 */
export const TAB_FIELDS: Record<SettingsTab, SettingsFields> = {
    appearance: {
        appearance: [
            'theme',
            'appIcon',
            'language',
            'accent',
            'windowOpacity',
            'fullscreenOpacity',
            'imageInfoOpacity',
            'windowedBackground',
            'fullscreenBackground',
            'galleryPreviewBackground',
            'interfaceScale',
            'modeScale',
            'settingsScale'
        ],
        gallery: ['backgroundOpacity']
    },
    behavior: {
        window: [
            'startMaximized',
            'autoHidePanelInFullscreen',
            'residentMode',
            'svgExplorerThumbnails'
        ],
        behavior: [
            'wheelMode',
            'loopGallery',
            'ctrlWheelToggle',
            'swipeNavigation',
            'swipeNavigationInvert',
            'zoomOnNavigate',
            'thumbnailInteraction',
            'hideOnFocusLoss',
            'anonymizeCopyName',
            'copyFormat',
            'copyWebpQuality',
            'copyWebpFormats',
            'copyWebpOnlySmaller',
            'copyWebpAdvanced',
            'cutWithSidecars',
            'showRatings',
            'showLabels',
            'checkUpdatesOnStartup'
        ]
    },
    display: {
        appearance: [
            'showThumbnailsDefault',
            'breadcrumbsVisibility',
            'maxZoomPercent',
            'thumbnailSize'
        ],
        gallery: ['borderRadius', 'borderWidth', 'showGroupHeaders']
    },
    toolbar: { toolbar: fieldsOf(defaultSettings.toolbar) },
    tools: {
        magnifier: fieldsOf(defaultSettings.magnifier),
        colorPicker: fieldsOf(defaultSettings.colorPicker),
        miniMap: fieldsOf(defaultSettings.miniMap),
        crop: fieldsOf(defaultSettings.crop)
    },
    bgRemoval: {
        backgroundRemoval: [
            'provider',
            'localModel',
            'customModelPath',
            'modelsDirectory',
            'device',
            'removeBgApiKey',
            'carvePhotosApiKey'
        ]
    },
    designer: {
        designer: [
            'canvasBackground',
            'canvasBackgroundOpacity',
            'workspaceColor',
            'workspaceOpacity',
            'panelOpacity',
            'autoHideLeftPanel',
            'autoHideRightPanel',
            'autoHideDelay',
            'defaultBrushFlow',
            'brushSizeStep',
            'brushSmoothing',
            'quickShape',
            'historyMemoryLimitMb',
            'autosaveEnabled',
            'autosaveIntervalSec',
            'showRulersDefault',
            'showGuidesDefault',
            'snapToPixels',
            'smartGuides',
            'zoomSpeed',
            'ctrlWheelZoom',
            'placeAsSmartObject',
            'gpuAcceleration',
            'gpuMemoryLimitMb',
            'marchingAntsSpeed',
            'keepGpsOnExport',
            'keepPlaceNamesOnExport'
        ]
    },
    hotkeys: {
        shortcuts: fieldsOf(defaultSettings.shortcuts),
        designer: ['shortcuts']
    }
};

export interface SettingsSection {
    tab: SettingsTab;
    /** Translation key of the group heading, also what search matches. */
    key: string;
    /** Row labels inside the group; search matches the group by them too. */
    keywords?: string[];
}

/**
 * Hand-written group index for search. Tabs cannot all stay mounted for it: the background
 * removal tab queries a plugin on mount. A test checks it against the markup.
 */
export const SETTINGS_SECTIONS: SettingsSection[] = [
    { tab: 'appearance', key: 'settings.theme' },
    { tab: 'appearance', key: 'settings.appIcon' },
    { tab: 'appearance', key: 'settings.language' },
    { tab: 'appearance', key: 'settings.accent' },
    {
        tab: 'appearance',
        key: 'settings.opacity',
        keywords: [
            'settings.windowOpacity',
            'settings.fullscreenOpacity',
            'settings.imageInfoOpacity',
            'settings.galleryOpacity'
        ]
    },
    {
        tab: 'appearance',
        key: 'settings.background',
        keywords: [
            'settings.backgroundWindowed',
            'settings.backgroundFullscreen',
            'settings.galleryPreviewBackground'
        ]
    },
    {
        tab: 'appearance',
        key: 'settings.scale',
        keywords: [
            'settings.interfaceScale',
            'settings.scaleViewer',
            'settings.scaleGallery',
            'settings.scaleDesigner',
            'settings.settingsScale'
        ]
    },
    {
        tab: 'appearance',
        key: 'settings.cache',
        keywords: ['settings.clearCache']
    },

    {
        tab: 'behavior',
        key: 'settings.controls',
        keywords: [
            'settings.wheelMode',
            'settings.ctrlWheelToggle',
            'settings.swipeNavigation',
            'settings.zoomOnNavigate',
            'settings.loopGallery',
            'settings.thumbnailInteraction',
            'settings.hideOnFocusLoss'
        ]
    },
    {
        tab: 'behavior',
        key: 'settings.copying',
        keywords: ['settings.anonymizeCopyName', 'settings.copyFormat', 'settings.cutWithSidecars']
    },
    {
        tab: 'behavior',
        key: 'settings.marks',
        keywords: ['settings.showRatings', 'settings.showLabels']
    },
    {
        tab: 'behavior',
        key: 'settings.window',
        keywords: [
            'settings.startMaximized',
            'settings.autoHidePanel',
            'settings.residentMode',
            'settings.svgExplorerThumbnails'
        ]
    },
    {
        tab: 'behavior',
        key: 'settings.updates',
        keywords: ['settings.checkUpdatesOnStartup', 'settings.checkUpdatesNow']
    },
    {
        tab: 'behavior',
        key: 'settings.diagnostics',
        keywords: ['settings.logs', 'settings.storage', 'settings.thumbCache']
    },

    {
        tab: 'display',
        key: 'settings.interface',
        keywords: [
            'settings.showThumbnailsDefault',
            'settings.breadcrumbsVisibility',
            'settings.maxZoom'
        ]
    },
    {
        tab: 'display',
        key: 'settings.galleryTiles',
        keywords: [
            'settings.thumbnailSize',
            'settings.galleryBorderRadius',
            'settings.galleryBorderWidth',
            'settings.galleryGroupHeadersLabel'
        ]
    },

    { tab: 'toolbar', key: 'toolbar.layout' },
    { tab: 'toolbar', key: 'toolbar.available' },
    {
        tab: 'toolbar',
        key: 'toolbar.appearance',
        keywords: [
            'toolbar.position',
            'toolbar.autoHide',
            'toolbar.iconSize',
            'toolbar.gap',
            'toolbar.hideDisabled'
        ]
    },

    { tab: 'tools', key: 'settings.magnifier' },
    { tab: 'tools', key: 'settings.colorPicker' },
    { tab: 'tools', key: 'settings.miniMap' },
    {
        tab: 'tools',
        key: 'settings.cropSection',
        keywords: ['settings.cropOverwrite', 'settings.cropGridMode', 'settings.cropGridColor']
    },

    { tab: 'bgRemoval', key: 'settings.bgRemovalProvider' },
    { tab: 'bgRemoval', key: 'settings.bgRemovalModel' },
    { tab: 'bgRemoval', key: 'settings.bgRemovalDownloadModels' },
    { tab: 'bgRemoval', key: 'settings.bgRemovalApiKey' },
    { tab: 'bgRemoval', key: 'settings.bgRemovalUsage' },

    {
        tab: 'designer',
        key: 'settings.designerCanvas',
        keywords: ['settings.designerCanvasBg', 'settings.designerWorkspaceColor']
    },
    { tab: 'designer', key: 'settings.opacity' },
    { tab: 'designer', key: 'settings.designerPanels' },
    {
        tab: 'designer',
        key: 'settings.designerBrush',
        keywords: [
            'settings.designerDefaultBrushFlow',
            'settings.designerBrushSizeStep',
            'settings.designerBrushSmoothing'
        ]
    },
    {
        tab: 'designer',
        key: 'settings.designerHistory',
        keywords: ['settings.designerHistoryMemoryLimit', 'settings.designerAutosaveEnabled']
    },
    {
        tab: 'designer',
        key: 'settings.designerDisplay',
        keywords: [
            'settings.designerShowRulersDefault',
            'settings.designerShowGuidesDefault',
            'settings.designerSnapToPixels',
            'settings.designerSmartGuides',
            'settings.designerZoomSpeed'
        ]
    },
    {
        tab: 'designer',
        key: 'settings.designerExport',
        keywords: ['settings.designerKeepGpsOnExport', 'settings.designerKeepPlaceNamesOnExport']
    },

    { tab: 'hotkeys', key: 'settings.hotkeysList' },
    { tab: 'hotkeys', key: 'designerShortcuts.title' }
];
