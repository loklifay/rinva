<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/logo-white.png">
  <img src=".github/logo-black.png" width="104" height="104" align="left" alt="Rinva">
</picture>

# Rinva

**Быстрый просмотрщик фотографий для Windows со встроенным редактором со слоями.**<br>
Без импорта, без библиотеки и без базы данных: оценки, подписи и правки живут в самих файлах.

[![Последний выпуск](https://img.shields.io/github/v/release/loklifay/rinva?style=flat-square&labelColor=2f2f2f&include_prereleases&label=release&color=8b5cf6)](https://github.com/loklifay/rinva/releases/latest)
[![Лицензия: EUPL-1.2](https://img.shields.io/badge/license-EUPL--1.2-f97316?style=flat-square&labelColor=2f2f2f)](LICENSE)
![Windows 10 | 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?style=flat-square&labelColor=2f2f2f&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0wIDMuNCA5LjggMnY5LjVIMHptMTAuOS0xLjZMMjQgMHYxMS40SDEwLjl6TTAgMTIuNWg5LjhWMjJMMCAyMC42em0xMC45IDBIMjRWMjRsLTEzLjEtMS44eiIvPjwvc3ZnPg%3D%3D&logoColor=white)
[![Rust](https://img.shields.io/badge/Rust-B7410E?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org)
[![Tauri](https://img.shields.io/badge/Tauri-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app)
[![Svelte](https://img.shields.io/badge/Svelte-FF3E00?style=flat-square&logo=svelte&logoColor=white)](https://svelte.dev)

[**Скачать**](#скачать) · [Возможности](#что-умеет) · [Форматы](#форматы) · [English](README.md)

<br clear="left">

<img src=".github/screenshots/viewer-dark.webp" width="100%" alt="Просмотрщик Rinva: снимок с оценкой, цветной меткой и лентой миниатюр папки">

---

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/sparkles.svg"><img src=".github/icons/light/sparkles.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Что умеет

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/zap.svg"><img src=".github/icons/light/zap.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Открывает сразу**<br>
Папка на тысячи снимков открывается мгновенно даже с жёсткого диска, а следующий кадр загружен раньше, чем вы его попросите.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/layout-grid.svg"><img src=".github/icons/light/layout-grid.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Галерея, которая успевает**<br>
Сетка или мозаика, сортировка и группировка как в Проводнике. Отбор по типу, оценке, метке, пропорциям, размеру и дате, поиск по имени и файлы из всех подпапок одним списком.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/image.svg"><img src=".github/icons/light/image.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Все ваши снимки**<br>
JPEG, PNG, WebP, HEIC, JPEG XL, AVIF, TIFF, SVG, анимированные GIF и WebP, RAW десяти производителей — и всё в настоящих цветах благодаря встроенному цветовому профилю.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/presentation.svg"><img src=".github/icons/light/presentation.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Смотрит внимательно**<br>
Масштаб до пикселя, лупа, пипетка, миникарта и гистограмма. Сравнение до шести снимков рядом, выравнивание горизонта, обрезка и слайд-шоу, при котором экран не гаснет.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/layers.svg"><img src=".github/icons/light/layers.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Настоящий редактор внутри**<br>
45 инструментов, слои с масками и 16 режимами наложения, корректирующие слои, фильтры, редактируемый текст и векторные контуры, свой формат проекта со слоями.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/wand-sparkles.svg"><img src=".github/icons/light/wand-sparkles.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Убирает лишнее**<br>
Заливка, перемещение и масштаб с учётом содержимого, кисть удаления, восстанавливающая кисть и устранение красных глаз — всё на вашем компьютере.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/eraser.svg"><img src=".github/icons/light/eraser.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Удаляет фон**<br>
Локально — необязательным AI-плагином, который считает на видеокарте, или через remove.bg и carve.photos, если удобнее облако.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/star.svg"><img src=".github/icons/light/star.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Оценки и метки**<br>
От одной до пяти звёзд и цветные метки хранятся в XMP внутри файла, поэтому Lightroom, Bridge и digiKam видят то же самое.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/tags.svg"><img src=".github/icons/light/tags.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Подписи и даты**<br>
Заголовки, описания, ключевые слова и остальные поля IPTC Core — у одного снимка или у целого выделения. Дату съёмки пачки можно задать или сдвинуть, а место съёмки — открыть на карте.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/copy.svg"><img src=".github/icons/light/copy.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Находит дубликаты**<br>
Одинаковые файлы, ту же картинку в другом формате и просто похожие снимки. Их можно пролистать на весь экран и оставить лучший.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/files.svg"><img src=".github/icons/light/files.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Работает с файлами**<br>
Переименование, копирование, перенос и удаление в Корзину — спутник `.xmp` следует за картинкой. Конвертация, изменение размера, трассировка в SVG, печать, установка на рабочий стол.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/folder-archive.svg"><img src=".github/icons/light/folder-archive.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Открывает архивы и буфер обмена**<br>
ZIP и CBZ открываются как папки — мгновенно при любом размере. Картинка из буфера обмена открывается по Ctrl+V.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/palette.svg"><img src=".github/icons/light/palette.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Выглядит как вам нравится**<br>
Тёмная и светлая темы, свой акцентный цвет, полупрозрачное окно, масштаб интерфейса и больше сотни горячих клавиш, которые можно переназначить.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/usb.svg"><img src=".github/icons/light/usb.svg" width="18" height="18" align="absmiddle" alt=""></picture> **Едет с вами**<br>
Портативный режим, в котором всё хранится рядом с программой, и обновления, которые ставятся сами.

Интерфейс — на русском и английском.

<table>
  <tr>
    <td width="33%"><img src=".github/screenshots/gallery-dark.webp" alt="Галерея-мозаика с цветными метками на плитках"></td>
    <td width="33%"><img src=".github/screenshots/gallery-groups.webp" alt="Галерея, сгруппированная по размеру файла"></td>
    <td width="33%"><img src=".github/screenshots/settings-light.webp" alt="Настройки внешнего вида в светлой теме"></td>
  </tr>
  <tr>
    <td align="center"><sub>Галерея-мозаика</sub></td>
    <td align="center"><sub>Группы как в Проводнике</sub></td>
    <td align="center"><sub>Светлая тема, свой акцент</sub></td>
  </tr>
</table>

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/keyboard.svg"><img src=".github/icons/light/keyboard.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Клавиши

| Клавиша | Действие |
| --- | --- |
| <kbd>←</kbd> <kbd>→</kbd> | Предыдущий / следующий снимок |
| <kbd>Home</kbd> <kbd>End</kbd> | Первый / последний снимок |
| Колесо мыши, <kbd>Ctrl</kbd>+<kbd>=</kbd> <kbd>Ctrl</kbd>+<kbd>-</kbd> | Масштаб |
| <kbd>Ctrl</kbd>+<kbd>1</kbd> | Реальный размер |
| <kbd>F</kbd> | Режим вписывания |
| <kbd>0</kbd> … <kbd>5</kbd> | Оценка |
| <kbd>I</kbd> | Сведения |
| <kbd>X</kbd> | Обрезка |
| <kbd>D</kbd> | Редактор со слоями |
| <kbd>F5</kbd> | Слайд-шоу |
| <kbd>F12</kbd> | Полный экран |
| <kbd>Ctrl</kbd>+<kbd>,</kbd> | Настройки |
| <kbd>Esc</kbd> | Закрыть |

Любую клавишу можно переназначить в «Настройки → Горячие клавиши».

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/file-image.svg"><img src=".github/icons/light/file-image.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Форматы

| Что | Форматы |
| --- | --- |
| Открытие | JPEG, PNG, GIF, BMP, WebP, TIFF, SVG, ICO, AVIF, HEIC / HEIF, JPEG XL |
| RAW | CR2, CR3, NEF, ARW, DNG, ORF, RW2, PEF, SRW, RAF |
| Анимация и страницы | анимированные GIF, WebP и APNG, многостраничный TIFF |
| Сохранение и конвертация | JPEG, PNG, WebP, TIFF, BMP, GIF, ICO |
| Архивы | ZIP, CBZ |
| Проекты | `.rinva`, со слоями |

Для HEIC и HEIF нужно бесплатное расширение *HEIF Image Extensions* из
Microsoft Store. RAW открывается по полноразмерному превью, которое камера
встраивает в файл. Для редкого файла без него Windows нужно *Raw Image
Extension*.

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/download.svg"><img src=".github/icons/light/download.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Скачать

Сборки — на странице [Releases](https://github.com/loklifay/rinva/releases/latest). Нужна
64-битная Windows 10 или 11.

- [`rinva-setup.exe`](https://github.com/loklifay/rinva/releases/latest/download/rinva-setup.exe) —
  установщик. WebView2 он докачает сам, если его нет в системе, а приложение обновляется
  само.
- [`rinva-portable.exe`](https://github.com/loklifay/rinva/releases/latest/download/rinva-portable.exe) —
  программа без установки. Настройки, кэш и журнал лежат в папке `data` рядом с ней. О новой
  версии она сообщает и открывает страницу релиза, чтобы её скачать.

Два необязательных дополнения скачиваются отдельно. Распакуйте их рядом с программой:

- [`rinva-onnx-plugin.zip`](https://github.com/loklifay/rinva/releases/latest/download/rinva-onnx-plugin.zip) —
  удаление фона на вашем компьютере, по возможности на видеокарте.
- [`rinva-svg-thumbnailer.zip`](https://github.com/loklifay/rinva/releases/latest/download/rinva-svg-thumbnailer.zip) —
  миниатюры `.svg` в Проводнике, включаются в настройках.

Установленную копию тоже можно сделать портативной: пустой файл `portable.txt` рядом
с `rinva.exe`.

Сборки для Windows пока не подписаны, поэтому при первом запуске SmartScreen
может предупредить.

<details>
<summary><picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/hammer.svg"><img src=".github/icons/light/hammer.svg" width="18" height="18" align="absmiddle" alt=""></picture>&nbsp;<b>Сборка из исходников</b></summary>

<br>

Нужны Node.js 22.22.2+ (или 24.15+), pnpm 12.16+ и Rust. Версию Rust
закрепляет `rust-toolchain.toml`, rustup поставит её сам. Tauri CLI приходит с
`pnpm install`.

```sh
git clone https://github.com/loklifay/rinva
cd rinva
pnpm install
pnpm tauri:dev
```

| Задача | Команда |
| --- | --- |
| Установщик | `pnpm tauri:build` |
| Плагин удаления фона | `pnpm build:onnx` |
| Миниатюры SVG в Проводнике | `pnpm build:svg-thumb` |
| Тесты | `pnpm test` |

Каждая правка должна проходить `pnpm lint`, `pnpm check` и `pnpm test`, а
также `cargo clippy -- -D warnings` в `src-tauri`.

</details>

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/shield-check.svg"><img src=".github/icons/light/shield-check.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Приватность

У Rinva нет телеметрии и не нужна учётная запись. Снимки остаются на вашем
компьютере, пока вы сами их куда-нибудь не отправите. В сеть приложение
выходит только чтобы:

- проверить обновления на GitHub при запуске и затем раз в день (отключается в
  «Настройки → Поведение»)
- скачать модель удаления фона с Hugging Face, когда вы об этом попросите
- отправить снимок в remove.bg или carve.photos, и только если вы выбрали
  облако и ввели свой ключ.

Ссылка на карту в сведениях о снимке открывает OpenStreetMap в браузере.
Оценки, метки и подписи записываются в сами файлы, а удалённые файлы уходят в
Корзину.

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/activity.svg"><img src=".github/icons/light/activity.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Состояние

Rinva разрабатывает один человек, и проверена она на ограниченном наборе
машин. Шероховатости будут — пожалуйста,
[сообщайте о них](https://github.com/loklifay/rinva/issues/new/choose); журнал,
который просит форма, лежит в Настройки → Поведение → Диагностика. Pull request
принимаются редко, поэтому сначала откройте issue — кроме опечатки или
очевидной правки в пару строк. Уязвимости — через [SECURITY.md](SECURITY.md),
а не в трекер. Что вошло в каждый выпуск — в его описании на странице
[Releases](https://github.com/loklifay/rinva/releases).

## <picture><source media="(prefers-color-scheme: dark)" srcset=".github/icons/dark/scale.svg"><img src=".github/icons/light/scale.svg" width="24" height="24" align="absmiddle" alt=""></picture>&nbsp;Лицензия

Copyright © 2026 loklifay. Rinva — свободная программа под
[European Union Public Licence 1.2](LICENSE). Сторонние компоненты и их
лицензии перечислены в [THIRD-PARTY.md](THIRD-PARTY.md).

---

<div align="center">
<sub>Сделано на Rust, Tauri и Svelte — для тех, кто по-прежнему хранит фотографии в папках.<br>
Если Rinva быстро открывает ваши папки, ⭐ поможет найти её другим.</sub>
</div>
