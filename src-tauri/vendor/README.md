# Dependency forks

This directory holds published versions of third-party crates with changes for
Rinva. Cargo substitutes them for crates.io through `[patch.crates-io]` in
`Cargo.toml`. A crate is forked when a needed change cannot wait for an
upstream release, and these crates are updated rarely.

The sources are taken from the `.crate` archives unchanged, except for the
changes listed below. Formatting is disabled here (`rustfmt.toml`): the upstream
style is preserved, so a diff against a new version shows only the fork's
changes.

## What is changed

| Crate | Version | Change | Why |
|---|---|---|---|
| `fast_image_resize` | 6.2.0 | `recip_alpha16()` built on first use (`src/alpha/common.rs`, `src/alpha/u16x2/native.rs`, `src/alpha/u16x4/native.rs`) | The `RECIP_ALPHA16` static put a 524,288-byte table of 16-bit alpha reciprocals into the EXE. Only the scalar alpha division reads it, the SSE4.1 and AVX2 paths divide without it, so on Windows 11 hardware it is never built. The values come from the same formula: the scalar division of the fork and of 6.2.0 match on every 16-bit alpha value. Without `std` the table stays static. The `[[test]]` and `[[bench]]` sections are removed because the fork has no `tests/` and `benches/` directories. |
| `jxl-oxide` | 0.12.6 | `brotli-decompressor` 5 → 6.2 | A single Brotli decoder in the process, shared with `tauri-utils`: two versions put two copies of the 122,784-byte dictionary into the EXE. The `DecompressorWriter` API is the same in 5 and 6. The `[[example]]` section is removed because the fork has no `examples/` directory. |
| `jxl-oxide` | 0.12.6 | `JxlDecoder::select_keyframe` (`src/integration/image.rs`) | The `image` integration renders only the first keyframe. Animation frames are paged through the same decoder, with its limits, bit depths and CMYK conversion. |
| `jxl-oxide` | 0.12.6 | `JxlDecoder::image` and `JxlDecoder::load_aux_boxes` (`src/integration/image.rs`) | The `image` integration keeps the `JxlImage` private. Export takes the frame and the `Exif`/`xml ` boxes from one read of the stream instead of opening the file a second time. `load_aux_boxes` stops once both boxes are known and otherwise reads to the end of the stream: `JxlImage::read` stops at the last frame and misses boxes after it. |
| `jxl-jbr` | 0.2.1 | `brotli-decompressor` 5 → 6.2 | Same as above. |
| `little_exif` | 0.6.23 | `brotli` 8 → `brotli-decompressor` 6.2 | Same as above. The crate only needs to decompress the `brob` box in JXL. |
| `little_exif` | 0.6.23 | `quick-xml` 0.37 → 0.42 (`src/xmp.rs`) | A single copy of the XML parser, shared with Rinva's own code and `plist`. This also resolves `RUSTSEC-2026-0194`/`0195`, which both concern 0.37. |
| `little_exif` | 0.6.23 | Depth counting in `remove_exif_from_xmp` | Removing an `exif:` field with a nested `rdf:Seq` (for example, `exif:ISOSpeedRatings`) left closing tags without opening ones in the packet. Test: `tests/exif_writes.rs`. |
| `little_exif` | 0.6.23 | Errors instead of a truncated packet and `assert_eq!` in `remove_exif_from_xmp` | An XMP parse error wrote a truncated packet into the file, and an unclosed `exif:` element crashed the process (`panic = "abort"`). |
| `little_exif` | 0.6.23 | `remove_exif_from_xmp` matches the EXIF namespace, not the `exif:` prefix, and fails on a malformed attribute (`src/xmp.rs`) | A prefix may be bound to any namespace: EXIF under another prefix stayed in the packet and foreign fields under `exif:` were lost, as was an attribute that did not parse. An attribute in single quotes with double ones inside made the packet malformed. Test: `tests/exif_writes.rs`. |
| `little_exif` | 0.6.23 | `miniz_oxide` 0.8 → 0.9 | A single DEFLATE implementation, shared with `flate2`. The zlib functions the crate calls have the same signatures in both versions. |
| `little_exif` | 0.6.23 | `crc` 3 → `crc32fast` (`src/png/mod.rs`) | PNG chunk CRCs use the CRC-32 that Rinva, `png` and `zip` already link, instead of a second implementation. The hasher reads the name and data in place, without copying them into one buffer. |
| `little_exif` | 0.6.23 | EXIF goes to PNG files as an `eXIf` chunk (`src/png/mod.rs`) | The crate removed `eXIf` and wrote a `zTXt` chunk "Raw profile type exif". Decoders take the orientation only from `eXIf`, so a rotated PNG lost its rotation after a date edit. Both chunks are still read. Test: `tests/exif_writes.rs`. |
| `little_exif` | 0.6.23 | Length checks in `src/jxl.rs` | An `Exif`/`brob` box shorter than four bytes, or decompressed EXIF shorter than its header, caused an overflow or a panic on a foreign file. |
| `little_exif` | 0.6.23 | `block::read` and `block::write` (`src/block.rs`, `src/metadata/mod.rs`, `src/metadata/metadata_io.rs`, `src/heif/container.rs`) | Encoding `Metadata` rebuilds the EXIF block and moves `MakerNote`, whose values Canon and Panasonic address from the start of the block. Rinva edits the block itself, and the crate only takes it from the container and puts it back. Test: `tests/exif_writes.rs`. |
| `little_exif` | 0.6.23 | Size check in `src/jpg.rs` | The 16-bit length of a JPEG segment overflowed on a block that does not fit, which damaged the file. |
| `little_exif` | 0.6.23 | Errors instead of panics on damaged PNG text chunks, and a 16 MiB limit on their decompressed text (`src/png/text.rs`, `src/png/read.rs`, `src/png/mod.rs`) | A chunk without a separator or an EXIF profile without a valid length crashed the process (`panic = "abort"`), a small deflate stream could expand without a bound, and the buffer of a chunk was allocated by its declared length. The rewritten head of a `zTXt` chunk also lost its compression method byte. Test: `tests/exif_writes.rs`. |
| `little_exif` | 0.6.23 | Files cut to the new length in `src/jpg.rs` and `src/jxl.rs` | A file that got shorter kept the end of the longer one. Test: `tests/exif_writes.rs`. |

## How to update

1. Unpack the new version from crates.io into a temporary directory alongside.
2. Diff it against the previous published version, not against the fork: this
   shows what upstream changed.
3. Port the changes from the table. If upstream has fixed something itself,
   drop the change and its table row.
4. When a fork has nothing left to carry, delete its directory and its line in
   `[patch.crates-io]`.
5. Run `cargo update -w`, then `cargo tree -d -e normal --target x86_64-pc-windows-msvc`:
   `brotli-decompressor` and `quick-xml` must each stay at a single version.
