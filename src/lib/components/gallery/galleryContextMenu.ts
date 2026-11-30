import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type { ContextMenuEntry, ContextMenuItem } from '#lib/stores/contextMenu.svelte.js';
import {
    copyFileWithToast,
    copyImageWithToast,
    copyPathWithToast,
    cutFilesWithToast,
    openWithChooserReporting,
    revealInExplorerReporting
} from '#lib/services/file-actions.js';
import {
    duplicateFiles,
    transferFiles,
    transferToChosenFolder,
    type TransferMode
} from '#lib/services/file-transfer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { wallpaperMenuItem } from '#lib/services/wallpaper.js';
import { requestActionBatch } from '#lib/services/action-batch.svelte.js';

/** File context menu shared by the grid and the preview. */
export interface GalleryMenuActions {
    path: string;
    /** Omitted in the preview, where the file is already open and "Open" is hidden. */
    onOpen?: () => void;
    onDelete: () => void;
    /**
     * Page of an opened archive. Changes would hit the extracted copy, not the archive, so no
     * modifying items are shown.
     */
    readOnly?: boolean;
    /**
     * Files for "Cut", "Duplicate", "Copy to..." and "Move to...": the selection when the clicked
     * file is part of it. Defaults to `path` alone.
     */
    targets?: readonly string[];
}

/** Destination submenu: recent folders, then a system dialog to pick another. */
function destinationMenu(
    id: string,
    label: string,
    mode: TransferMode,
    targets: readonly string[]
): ContextMenuItem {
    const translate = get(t);
    const recent: ContextMenuEntry[] = settingsStore.state.recentDestinations.map(
        (folder, index) => ({
            id: `${id}Recent${index}`,
            label: folder,
            icon: 'folder',
            action: () => void transferFiles(targets, folder, mode)
        })
    );
    return {
        id,
        label,
        icon: mode === 'copy' ? 'copyTo' : 'moveTo',
        submenu: [
            ...recent,
            ...(recent.length > 0 ? [{ type: 'divider' } as const] : []),
            {
                id: `${id}Choose`,
                label: translate('contextMenu.chooseFolder'),
                icon: 'openFile',
                action: () => void transferToChosenFolder(targets, mode)
            }
        ]
    };
}

export function buildGalleryFileMenu(actions: GalleryMenuActions): ContextMenuEntry[] {
    const translate = get(t);
    const { path } = actions;
    const targets = actions.targets ?? [path];

    const items: ContextMenuEntry[] = [];

    if (actions.onOpen) {
        items.push(
            {
                id: 'open',
                label: translate('contextMenu.open'),
                icon: 'openFile',
                action: actions.onOpen
            },
            { type: 'divider' }
        );
    }

    items.push(
        {
            id: 'copy',
            label: translate('contextMenu.copy'),
            icon: 'copy',
            shortcut: 'copy',
            action: () => copyImageWithToast(path)
        },
        {
            id: 'copyAsFile',
            label: translate('contextMenu.copyAsFile'),
            icon: 'file',
            shortcut: 'copyAsFile',
            action: () => copyFileWithToast(path)
        },
        ...(actions.readOnly
            ? []
            : ([
                  {
                      id: 'cutFile',
                      label: translate('contextMenu.cutFile'),
                      icon: 'cut',
                      shortcut: 'cutFile',
                      action: () => void cutFilesWithToast(targets)
                  }
              ] as ContextMenuEntry[])),
        {
            id: 'copyPath',
            label: translate('contextMenu.copyAsPath'),
            icon: 'copyPath',
            shortcut: 'copyPath',
            action: () => copyPathWithToast(path)
        },
        { type: 'divider' }
    );

    if (!actions.readOnly) {
        items.push({
            id: 'duplicate',
            label: translate('contextMenu.duplicate'),
            icon: 'duplicate',
            shortcut: 'duplicateFile',
            action: () => void duplicateFiles(targets)
        });
    }
    items.push(destinationMenu('copyTo', translate('contextMenu.copyTo'), 'copy', targets));
    if (!actions.readOnly) {
        items.push(destinationMenu('moveTo', translate('contextMenu.moveTo'), 'move', targets), {
            id: 'applyAction',
            label: translate('batchAction.menu'),
            icon: 'actions',
            action: () => requestActionBatch(targets)
        });
    }

    items.push(
        { type: 'divider' },
        {
            id: 'openWith',
            label: translate('contextMenu.openWith'),
            icon: 'externalLink',
            action: () => openWithChooserReporting(path)
        },
        {
            id: 'openInExplorer',
            label: translate('contextMenu.openInExplorer'),
            icon: 'openInExplorer',
            shortcut: 'openInExplorer',
            action: () => revealInExplorerReporting(path)
        },
        wallpaperMenuItem(path)
    );

    if (!actions.readOnly) {
        items.push(
            { type: 'divider' },
            {
                id: 'delete',
                label: translate('contextMenu.delete'),
                icon: 'delete',
                shortcut: 'delete',
                danger: true,
                action: actions.onDelete
            }
        );
    }

    return items;
}
