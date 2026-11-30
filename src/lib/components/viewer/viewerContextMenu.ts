import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type { ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
import { wallpaperMenuItem } from '#lib/services/wallpaper.js';
import { requestActionBatch } from '#lib/services/action-batch.svelte.js';

/** Where in the viewer the click landed: the image or the empty background. */
export type ViewerMenuTarget = 'image' | 'empty';

/** Viewer actions that menu items invoke. */
export interface ViewerMenuActions {
    onOpenFile: () => void;
    onOpenFolder?: () => void;
    onCopy: () => void;
    onCopyAsFile: () => void;
    onCutFile: () => void;
    onTrashHistory: () => void;
    onCopyPath: () => void;
    /** Opens the clipboard image; without it the item is absent. */
    onPaste?: () => void;
    /** Whether the clipboard holds an image; without one the item is visible but disabled. */
    canPaste?: boolean;
    onSave: () => void;
    onSaveAs: () => void;
    onResize: () => void;
    onConvert: () => void;
    onOpenWith: () => void;
    onOpenInExplorer: () => void;
    onDelete: () => void;
    onInvertColors: () => void;
    onToggleDetails: () => void;
    onToggleThumbnails: () => void;
    onSwitchToGallery: () => void;
    showDetails: boolean;
    showThumbnails: boolean;
    /** The open file; without it, items that need the file itself (wallpaper) are omitted. */
    path?: string;
    /**
     * The file cannot be modified (an archive page or clipboard image): Save, Cut and Delete
     * would touch a copy in the app cache.
     */
    readOnly?: boolean;
}

/** Viewer context menu items; rendering is done by the shared `UnifiedContextMenu`. */
export function buildViewerMenu(
    target: ViewerMenuTarget,
    actions: ViewerMenuActions
): ContextMenuEntry[] {
    const translate = get(t);

    const onPaste = actions.onPaste;
    const paste: ContextMenuEntry[] = onPaste
        ? [
              {
                  id: 'paste',
                  label: translate('contextMenu.paste'),
                  icon: 'paste',
                  shortcut: 'paste',
                  disabled: !actions.canPaste,
                  action: onPaste
              }
          ]
        : [];

    if (target === 'image') {
        const editable = !actions.readOnly;
        const path = actions.path;

        return [
            {
                id: 'copy',
                label: translate('contextMenu.copy'),
                icon: 'copy',
                shortcut: 'copy',
                action: actions.onCopy
            },
            {
                id: 'copyAsFile',
                label: translate('contextMenu.copyAsFile'),
                icon: 'file',
                shortcut: 'copyAsFile',
                action: actions.onCopyAsFile
            },
            ...(editable
                ? ([
                      {
                          id: 'cutFile',
                          label: translate('contextMenu.cutFile'),
                          icon: 'cut',
                          shortcut: 'cutFile',
                          action: actions.onCutFile
                      }
                  ] as ContextMenuEntry[])
                : []),
            {
                id: 'trashHistory',
                label: translate('trash.restoreTitle'),
                icon: 'trashHistory',
                action: actions.onTrashHistory
            },
            {
                id: 'copyPath',
                label: translate('contextMenu.copyAsPath'),
                icon: 'copyPath',
                shortcut: 'copyPath',
                action: actions.onCopyPath
            },
            ...paste,
            { type: 'divider' },
            ...(editable
                ? ([
                      {
                          id: 'save',
                          label: translate('contextMenu.save'),
                          icon: 'save',
                          action: actions.onSave
                      }
                  ] as ContextMenuEntry[])
                : []),
            {
                id: 'saveAs',
                label: translate('contextMenu.saveAs'),
                icon: 'saveAs',
                shortcut: 'saveAs',
                action: actions.onSaveAs
            },
            { type: 'divider' },
            {
                id: 'resize',
                label: translate('contextMenu.resize'),
                icon: 'resize',
                action: actions.onResize
            },
            {
                id: 'convert',
                label: translate('contextMenu.convert'),
                icon: 'convert',
                action: actions.onConvert
            },
            ...(editable && path
                ? ([
                      {
                          id: 'applyAction',
                          label: translate('batchAction.menu'),
                          icon: 'actions',
                          action: () => requestActionBatch([path])
                      }
                  ] as ContextMenuEntry[])
                : []),
            {
                id: 'invertColors',
                label: translate('contextMenu.invertColors'),
                icon: 'invertColors',
                action: actions.onInvertColors
            },
            { type: 'divider' },
            {
                id: 'openWith',
                label: translate('contextMenu.openWith'),
                icon: 'externalLink',
                action: actions.onOpenWith
            },
            {
                id: 'openInExplorer',
                label: translate('contextMenu.openInExplorer'),
                icon: 'openInExplorer',
                shortcut: 'openInExplorer',
                action: actions.onOpenInExplorer
            },
            ...(actions.path ? [wallpaperMenuItem(actions.path)] : []),
            ...(editable
                ? ([
                      { type: 'divider' },
                      {
                          id: 'delete',
                          label: translate('contextMenu.delete'),
                          icon: 'delete',
                          shortcut: 'delete',
                          danger: true,
                          action: actions.onDelete
                      }
                  ] as ContextMenuEntry[])
                : [])
        ];
    }

    const items: ContextMenuEntry[] = [
        {
            id: 'openFile',
            label: translate('contextMenu.open'),
            icon: 'openFile',
            shortcut: 'openFile',
            action: actions.onOpenFile
        }
    ];

    const openFolder = actions.onOpenFolder;
    if (openFolder) {
        items.push({
            id: 'openFolder',
            label: translate('shortcuts.changeFolder'),
            icon: 'folder',
            shortcut: 'changeFolder',
            action: openFolder
        });
    }

    items.push(
        ...paste,
        { type: 'divider' },
        {
            id: 'toggleDetails',
            label: translate(
                actions.showDetails ? 'contextMenu.hideDetails' : 'contextMenu.showDetails'
            ),
            icon: 'info',
            shortcut: 'info',
            action: actions.onToggleDetails
        },
        {
            id: 'toggleThumbnails',
            label: translate(
                actions.showThumbnails ? 'contextMenu.hideThumbnails' : 'contextMenu.showThumbnails'
            ),
            icon: 'thumbnails',
            shortcut: 'toggleThumbnails',
            action: actions.onToggleThumbnails
        },
        { type: 'divider' },
        {
            id: 'switchToGallery',
            label: translate('contextMenu.switchToGallery'),
            icon: 'gallery',
            action: actions.onSwitchToGallery
        }
    );

    return items;
}
