import { describe, it, expect, vi } from 'vitest';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: unknown) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    }
}));

vi.mock('svelte/store', () => ({
    get: () => (key: string) => key
}));

vi.mock('#lib/services/file-actions.js', () => ({
    copyFilesWithToast: vi.fn(),
    copyImageWithToast: vi.fn(),
    copyPathWithToast: vi.fn(),
    cutFilesWithToast: vi.fn(),
    openWithChooserReporting: vi.fn(),
    revealInExplorerReporting: vi.fn()
}));

vi.mock('#lib/services/file-transfer.svelte.js', () => ({
    duplicateFiles: vi.fn(),
    transferFiles: vi.fn(),
    transferToChosenFolder: vi.fn()
}));

vi.mock('#lib/stores/settings.svelte.js', () => ({
    settingsStore: { state: { recentDestinations: ['D:\\backup'] } }
}));

import { buildGalleryFileMenu } from './galleryContextMenu';
import {
    buildViewerMenu,
    type ViewerMenuActions
} from '#lib/components/viewer/viewerContextMenu.js';
import type { ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
import { VIEWER_SHORTCUT_ICONS } from '#lib/services/keyboard/shortcutIcons.js';
import type { ShortcutSettings } from '#lib/types/index.js';

function ids(items: ContextMenuEntry[]): string[] {
    return items.flatMap((item) => ('id' in item && item.id ? [item.id] : []));
}

function viewerActions(readOnly: boolean): ViewerMenuActions {
    const noop = () => {};
    return {
        onOpenFile: noop,
        onOpenFolder: noop,
        onCopy: noop,
        onCopyAsFile: noop,
        onCutFile: noop,
        onTrashHistory: noop,
        onCopyPath: noop,
        onSave: noop,
        onSaveAs: noop,
        onResize: noop,
        onConvert: noop,
        onOpenWith: noop,
        onOpenInExplorer: noop,
        onDelete: noop,
        onInvertColors: noop,
        onToggleDetails: noop,
        onToggleThumbnails: noop,
        onSwitchToGallery: noop,
        showDetails: false,
        showThumbnails: false,
        readOnly
    };
}

/** An archive page lives in the extraction cache and the backend rejects any modification. */
describe('menu of a read-only file', () => {
    it('in the gallery delete, cut, duplicate, move and operation entries disappear while copying out remains', () => {
        const writes = ['delete', 'cutFile', 'duplicate', 'moveTo', 'applyAction'];
        const editable = ids(buildGalleryFileMenu({ path: 'C:\\p\\a.png', onDelete: () => {} }));
        const readOnly = ids(
            buildGalleryFileMenu({ path: 'C:\\p\\a.png', onDelete: () => {}, readOnly: true })
        );

        expect(editable).toEqual(expect.arrayContaining(writes));
        expect(readOnly).toContain('copyTo');
        expect(readOnly).toEqual(editable.filter((id) => !writes.includes(id)));
    });

    it('the "Copy to…" submenu starts with recent folders', () => {
        const copyTo = buildGalleryFileMenu({ path: 'C:\\p\\a.png', onDelete: () => {} }).find(
            (item) => 'id' in item && item.id === 'copyTo'
        );
        const submenu = copyTo && 'submenu' in copyTo ? (copyTo.submenu ?? []) : [];

        expect(submenu.map((item) => ('label' in item ? item.label : '—'))).toEqual([
            'D:\\backup',
            '—',
            'contextMenu.chooseFolder'
        ]);
    });

    it('in the viewer save-over, cut and delete entries disappear', () => {
        const writes = ['save', 'cutFile', 'delete'];
        const editable = ids(buildViewerMenu('image', viewerActions(false)));
        const readOnly = ids(buildViewerMenu('image', viewerActions(true)));

        expect(editable).toEqual(expect.arrayContaining(writes));
        expect(readOnly).toEqual(editable.filter((id) => !writes.includes(id)));
        // "Save as" writes to a user-chosen location, so it stays.
        expect(readOnly).toContain('saveAs');
    });
});

describe('file menu icons', () => {
    it('an item with a shortcut draws the same icon as the shortcut row in settings', () => {
        const menus = [
            buildGalleryFileMenu({ path: 'C:\\p\\a.png', onDelete: () => {} }),
            buildViewerMenu('image', viewerActions(false)),
            buildViewerMenu('empty', { ...viewerActions(false), onOpenFolder: () => {} })
        ];
        const differing = menus.flat().flatMap((item) => {
            if (!('shortcut' in item) || !item.icon || !item.shortcut) return [];
            const listed = VIEWER_SHORTCUT_ICONS[item.shortcut as keyof ShortcutSettings];
            return listed === item.icon ? [] : [`${item.shortcut}: ${item.icon} ≠ ${listed}`];
        });

        expect(differing).toEqual([]);
    });

    it('an icon is not repeated across different items of one menu', () => {
        const menus = [
            buildGalleryFileMenu({ path: 'C:\\p\\a.png', onDelete: () => {} }),
            buildViewerMenu('image', viewerActions(false)),
            buildViewerMenu('empty', { ...viewerActions(false), onOpenFolder: () => {} })
        ];
        for (const menu of menus) {
            const icons = menu.flatMap((item) => ('icon' in item && item.icon ? [item.icon] : []));
            expect(icons).toEqual([...new Set(icons)]);
        }
    });
});
