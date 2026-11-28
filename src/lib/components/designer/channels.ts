import type { ChannelVisibility, SelectionMask } from '#lib/types/designer.js';

export type ColorChannel = keyof ChannelVisibility;

export const COLOR_CHANNELS: readonly ColorChannel[] = ['red', 'green', 'blue'];

export const ALL_CHANNELS_VISIBLE: ChannelVisibility = { red: true, green: true, blue: true };

const CHANNEL_INDEX: Record<ColorChannel, number> = { red: 0, green: 1, blue: 2 };

export function allChannelsVisible(visibility: ChannelVisibility): boolean {
    return COLOR_CHANNELS.every((channel) => visibility[channel]);
}

/**
 * Visibility after clicking a channel's eye. The last visible channel is never hidden: an
 * empty view shows nothing and only the RGB row could restore it.
 */
export function toggleChannel(
    visibility: ChannelVisibility,
    channel: ColorChannel
): ChannelVisibility {
    const next = { ...visibility, [channel]: !visibility[channel] };
    return COLOR_CHANNELS.some((item) => next[item]) ? next : visibility;
}

/** Only one channel visible, as clicking a channel row does in Photoshop. */
export function soloChannel(channel: ColorChannel): ChannelVisibility {
    return { red: channel === 'red', green: channel === 'green', blue: channel === 'blue' };
}

/**
 * `feColorMatrix` for the selected channels; `null` when no filter is needed. One channel
 * shows as gray, two stay coloured with the hidden one zeroed. Alpha is untouched.
 */
export function channelMatrix(visibility: ChannelVisibility): number[] | null {
    const visible = COLOR_CHANNELS.filter((channel) => visibility[channel]);
    if (visible.length === COLOR_CHANNELS.length || visible.length === 0) return null;
    const rows = COLOR_CHANNELS.map((output) => {
        const source = visible.length === 1 ? visible[0] : visibility[output] ? output : null;
        return COLOR_CHANNELS.map((input) => (input === source ? 1 : 0));
    });
    return [...rows.flatMap((row) => [...row, 0, 0]), 0, 0, 0, 1, 0];
}

/** Sides of a thumbnail fitted into a `side` square at the document's aspect ratio. */
export function thumbnailSize(
    width: number,
    height: number,
    side: number
): { width: number; height: number } {
    if (width <= 0 || height <= 0) return { width: side, height: side };
    const scale = side / Math.max(width, height);
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale))
    };
}

/** Turns RGBA pixels gray from one channel; the channel row thumbnail. */
export function channelToGray(data: Uint8ClampedArray, channel: ColorChannel): void {
    const offset = CHANNEL_INDEX[channel];
    for (let i = 0; i < data.length; i += 4) {
        const value = data[i + offset];
        data[i] = value;
        data[i + 1] = value;
        data[i + 2] = value;
    }
}

/**
 * RGBA thumbnail of an alpha channel mask: white is selected, black is not. Nearest-neighbour
 * sampling is enough for a few dozen pixels.
 */
export function maskThumbnail(
    mask: SelectionMask,
    width: number,
    height: number
): Uint8ClampedArray<ArrayBuffer> {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        const sourceY = Math.min(mask.height - 1, Math.floor(((y + 0.5) * mask.height) / height));
        for (let x = 0; x < width; x++) {
            const sourceX = Math.min(mask.width - 1, Math.floor(((x + 0.5) * mask.width) / width));
            const value = mask.data[sourceY * mask.width + sourceX] ?? 0;
            const at = (y * width + x) * 4;
            pixels[at] = value;
            pixels[at + 1] = value;
            pixels[at + 2] = value;
            pixels[at + 3] = 255;
        }
    }
    return pixels;
}
