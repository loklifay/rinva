<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/logo-white.png">
  <img src=".github/logo-black.png" width="104" height="104" align="left" alt="Rinva">
</picture>

# Rinva

**A fast photo viewer for Windows, with a layered editor built in.**<br>
No import, no library, no database: ratings, captions and edits live in the files themselves.

[![Latest release](https://img.shields.io/github/v/release/loklifay/rinva?style=flat-square&labelColor=2f2f2f&include_prereleases&label=release&color=8b5cf6)](https://github.com/loklifay/rinva/releases/latest)
[![License: EUPL-1.2](https://img.shields.io/badge/license-EUPL--1.2-f97316?style=flat-square&labelColor=2f2f2f)](LICENSE)
![Windows 10 | 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?style=flat-square&labelColor=2f2f2f&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0wIDMuNCA5LjggMnY5LjVIMHptMTAuOS0xLjZMMjQgMHYxMS40SDEwLjl6TTAgMTIuNWg5LjhWMjJMMCAyMC42em0xMC45IDBIMjRWMjRsLTEzLjEtMS44eiIvPjwvc3ZnPg%3D%3D&logoColor=white)
[![Rust](https://img.shields.io/badge/Rust-B7410E?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org)
[![Tauri](https://img.shields.io/badge/Tauri-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app)
[![Svelte](https://img.shields.io/badge/Svelte-FF3E00?style=flat-square&logo=svelte&logoColor=white)](https://svelte.dev)

[**Download**](#download) · [Features](#what-it-does) · [Formats](#formats) · [Русский](README.ru.md)

<br clear="left">

<img src=".github/screenshots/viewer-dark.webp" width="100%" alt="Rinva viewer: a photo with its star rating, color label and the folder's filmstrip">

---

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/sparkles.svg"><img src=".github/icons/light/sparkles.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;What it does

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/zap.svg"><img src=".github/icons/light/zap.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Opens instantly**<br>
A folder of thousands of photos opens at once, even from a hard drive, and the next photo is already loaded before you ask for it.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/layout-grid.svg"><img src=".github/icons/light/layout-grid.svg" width="18" height="18" align="absmiddle" alt=""></picture> **A gallery that keeps up**<br>
A grid or a masonry wall, sorted and grouped the way Explorer does it. Filter by type, rating, label, aspect ratio, size or date, search by name, and show the files from every subfolder in one list.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/image.svg"><img src=".github/icons/light/image.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Every photo you have**<br>
JPEG, PNG, WebP, HEIC, JPEG XL, AVIF, TIFF, SVG, animated GIF and WebP, and camera RAW from ten makers, all in true color thanks to the embedded color profile.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/presentation.svg"><img src=".github/icons/light/presentation.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Looks closely**<br>
Zoom to the pixel, a loupe, an eyedropper, a minimap and a histogram. Compare up to six photos side by side, straighten the horizon, crop, and run a slideshow that keeps the screen awake.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/layers.svg"><img src=".github/icons/light/layers.svg" width="18" height="18" align="absmiddle" alt=""></picture> **A real editor inside**<br>
45 tools, layers with masks and 16 blend modes, adjustment layers, filters, editable text and vector paths, and a layered project format.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/wand-sparkles.svg"><img src=".github/icons/light/wand-sparkles.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Fixes what shouldn't be there**<br>
Content-aware fill, move and scale, a remove brush, a healing brush and red-eye removal, all on your own computer.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/eraser.svg"><img src=".github/icons/light/eraser.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Removes backgrounds**<br>
Locally with an optional AI plugin that runs on your GPU, or through remove.bg and carve.photos if you prefer the cloud.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/star.svg"><img src=".github/icons/light/star.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Rates and labels**<br>
One to five stars and color labels, stored in XMP inside the file, so Lightroom, Bridge and digiKam see the same thing.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/tags.svg"><img src=".github/icons/light/tags.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Captions and dates**<br>
Titles, descriptions, keywords and the rest of IPTC Core, for one photo or a whole selection. Set or shift the capture date of a batch, and see where a photo was taken on a map.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/copy.svg"><img src=".github/icons/light/copy.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Finds duplicates**<br>
Identical files, the same picture in another format, and photos that only look alike. Review them full screen and keep the best one.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/files.svg"><img src=".github/icons/light/files.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Handles the files**<br>
Rename, copy, move and delete to the Recycle Bin, with the `.xmp` sidecar following along. Convert, resize, trace to SVG, print, set as wallpaper.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/folder-archive.svg"><img src=".github/icons/light/folder-archive.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Opens archives and the clipboard**<br>
ZIP and CBZ open like folders, instantly at any size. A picture on the clipboard opens with Ctrl+V.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/palette.svg"><img src=".github/icons/light/palette.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Looks the way you like**<br>
Dark and light themes, your own accent color, a see-through window, interface scaling and over a hundred shortcuts you can rebind.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/usb.svg"><img src=".github/icons/light/usb.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Goes with you**<br>
A portable mode that keeps everything next to the program, and updates that install themselves.

The interface is in English and Russian.

<table>
  <tr>
    <td width="33%"><img src=".github/screenshots/gallery-dark.webp" alt="Masonry gallery with color labels on the tiles"></td>
    <td width="33%"><img src=".github/screenshots/gallery-groups.webp" alt="Gallery grouped by file size"></td>
    <td width="33%"><img src=".github/screenshots/settings-light.webp" alt="Appearance settings in the light theme"></td>
  </tr>
  <tr>
    <td align="center"><sub>Masonry gallery</sub></td>
    <td align="center"><sub>Grouped like Explorer</sub></td>
    <td align="center"><sub>Light theme, your accent</sub></td>
  </tr>
</table>

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/keyboard.svg"><img src=".github/icons/light/keyboard.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Shortcuts

| Key | Action |
| --- | --- |
| <kbd>←</kbd> <kbd>→</kbd> | Previous / next photo |
| <kbd>Home</kbd> <kbd>End</kbd> | First / last photo |
| Mouse wheel, <kbd>Ctrl</kbd>+<kbd>=</kbd> <kbd>Ctrl</kbd>+<kbd>-</kbd> | Zoom |
| <kbd>Ctrl</kbd>+<kbd>1</kbd> | Actual size |
| <kbd>F</kbd> | Fit mode |
| <kbd>0</kbd> … <kbd>5</kbd> | Rating |
| <kbd>I</kbd> | Details |
| <kbd>X</kbd> | Crop |
| <kbd>D</kbd> | Layered editor |
| <kbd>F5</kbd> | Slideshow |
| <kbd>F12</kbd> | Fullscreen |
| <kbd>Ctrl</kbd>+<kbd>,</kbd> | Settings |
| <kbd>Esc</kbd> | Close |

Every shortcut can be changed under Settings → Hotkeys.

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/file-image.svg"><img src=".github/icons/light/file-image.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Formats

| Kind | Formats |
| --- | --- |
| Open | JPEG, PNG, GIF, BMP, WebP, TIFF, SVG, ICO, AVIF, HEIC / HEIF, JPEG XL |
| Camera RAW | CR2, CR3, NEF, ARW, DNG, ORF, RW2, PEF, SRW, RAF |
| Animation and pages | animated GIF, WebP and APNG, multi-page TIFF |
| Save and convert | JPEG, PNG, WebP, TIFF, BMP, GIF, ICO |
| Archives | ZIP, CBZ |
| Projects | `.rinva`, with layers |

HEIC and HEIF need the free *HEIF Image Extensions* from the Microsoft Store.
RAW files open from the full-size preview the camera embeds. For the rare one
without it, Windows needs the *Raw Image Extension*.

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/download.svg"><img src=".github/icons/light/download.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Download

Builds are on the [Releases](https://github.com/loklifay/rinva/releases/latest) page. Rinva
needs 64-bit Windows 10 or 11.

- [`rinva-setup.exe`](https://github.com/loklifay/rinva/releases/latest/download/rinva-setup.exe):
  the installer. It fetches WebView2 if the system does not have it, and the app updates
  itself.
- [`rinva-portable.exe`](https://github.com/loklifay/rinva/releases/latest/download/rinva-portable.exe):
  the program alone, no installation. Settings, caches and logs stay in a `data` folder next
  to it. It reports new versions and opens the release page for you to download them.

Two optional add-ons ship as separate downloads. Unpack either next to the program:

- [`rinva-onnx-plugin.zip`](https://github.com/loklifay/rinva/releases/latest/download/rinva-onnx-plugin.zip):
  background removal on your own computer, on the GPU where possible.
- [`rinva-svg-thumbnailer.zip`](https://github.com/loklifay/rinva/releases/latest/download/rinva-svg-thumbnailer.zip):
  `.svg` thumbnails in Explorer, switched on in Settings.

An installed copy turns portable too, with an empty `portable.txt` next to `rinva.exe`.

Windows builds are not code-signed yet, so SmartScreen may warn on first launch.

<details>
<summary><picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/hammer.svg"><img src=".github/icons/light/hammer.svg" width="18" height="18" align="absmiddle" alt=""></picture>&nbsp;<b>Building from source</b></summary>

<br>

You need Node.js 22.22.2+ (or 24.15+), pnpm 12.16+ and Rust. `rust-toolchain.toml`
pins the Rust version, and rustup installs it by itself. The Tauri CLI comes with
`pnpm install`.

```sh
git clone https://github.com/loklifay/rinva
cd rinva
pnpm install
pnpm tauri:dev
```

| Task | Command |
| --- | --- |
| Installer | `pnpm tauri:build` |
| Background removal plugin | `pnpm build:onnx` |
| Explorer SVG thumbnails | `pnpm build:svg-thumb` |
| Tests | `pnpm test` |

Every change has to pass `pnpm lint`, `pnpm check` and `pnpm test`, plus
`cargo clippy -- -D warnings` in `src-tauri`.

</details>

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/shield-check.svg"><img src=".github/icons/light/shield-check.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Privacy

Rinva has no telemetry and needs no account. Your photos stay on your computer
unless you send one somewhere yourself. The app goes online only to:

- check GitHub for updates at startup and then once a day (turn it off under
  Settings → Behavior)
- download the background removal model from Hugging Face when you ask for it
- send a photo to remove.bg or carve.photos, and only if you choose the cloud
  and enter your own key.

The map link in the photo details opens OpenStreetMap in your browser. Ratings,
labels and captions are written into the files themselves, and deleted files go
to the Recycle Bin.

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/activity.svg"><img src=".github/icons/light/activity.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Status

Rinva is developed by one person and has been tested on a limited set of
machines. Expect rough edges, and please
[report them](https://github.com/loklifay/rinva/issues/new/choose); the log the
form asks for is under Settings → Behavior → Diagnostics. Pull requests are
rarely accepted, so open an issue first, except for a typo or an obvious
two-line fix. Security issues go to [SECURITY.md](SECURITY.md), not the
tracker. What changed in each release is in its notes on the
[Releases](https://github.com/loklifay/rinva/releases) page.

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/scale.svg"><img src=".github/icons/light/scale.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;License

Copyright © 2026 loklifay. Rinva is free software under the
[European Union Public Licence 1.2](LICENSE). Third-party components and their
licenses are listed in [THIRD-PARTY.md](THIRD-PARTY.md).

---

<div align="center">
<sub>Built with Rust, Tauri and Svelte, for people who still keep their photos in folders.<br>
If Rinva opens your folders fast, a ⭐ helps others find it.</sub>
</div>
