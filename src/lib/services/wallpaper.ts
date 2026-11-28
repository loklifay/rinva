import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { errorText } from '#lib/errors.js';
import { restoreWallpaper, setWallpaper, type WallpaperFit } from '#lib/services/tauri/index.js';
import type { ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';

const FIT_LABELS: Record<WallpaperFit, string> = {
    fill: 'wallpaper.fill',
    fit: 'wallpaper.fit',
    stretch: 'wallpaper.stretch',
    center: 'wallpaper.center',
    tile: 'wallpaper.tile'
};

export async function setWallpaperWithToast(path: string, fit?: WallpaperFit): Promise<void> {
    const translate = get(t);
    try {
        await setWallpaper(path, fit);
        toast.success(translate('wallpaper.set'), {
            action: {
                icon: 'undo',
                label: translate('actions.undo'),
                run: async () => {
                    try {
                        await restoreWallpaper();
                    } catch (e) {
                        toast.error(`${translate('wallpaper.restoreFailed')}: ${errorText(e)}`);
                    }
                }
            }
        });
    } catch (e) {
        toast.error(`${translate('wallpaper.failed')}: ${errorText(e)}`);
    }
}

/** The first submenu item keeps the fit mode already set in the system. */
export function wallpaperMenuItem(path: string): ContextMenuEntry {
    const translate = get(t);
    const fits = Object.keys(FIT_LABELS) as WallpaperFit[];
    return {
        id: 'setWallpaper',
        label: translate('wallpaper.menu'),
        icon: 'wallpaper',
        submenu: [
            {
                id: 'wallpaperKeep',
                label: translate('wallpaper.keepFit'),
                action: () => setWallpaperWithToast(path)
            },
            { type: 'divider' },
            ...fits.map((fit): ContextMenuEntry => ({
                id: `wallpaper-${fit}`,
                label: translate(FIT_LABELS[fit]),
                action: () => setWallpaperWithToast(path, fit)
            }))
        ]
    };
}
