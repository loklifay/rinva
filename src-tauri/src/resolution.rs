//! Pixel density carried through rewrites and conversions: TIFF and EXIF fractions, whole JFIF
//! values per inch or centimeter, whole PNG `pHYs` values per meter. WebP keeps it in EXIF.

use crate::utils::Orientation;
use image::codecs::jpeg::{PixelDensity, PixelDensityUnit};
use std::fs::File;
use std::io::{BufReader, Read, Seek};
use tiff::tags::Tag;

/// `ResolutionUnit` of values that give only the pixel aspect.
pub(crate) const UNIT_NONE: u16 = 1;
/// `ResolutionUnit` when the tag is absent, per the TIFF and EXIF specifications.
pub(crate) const UNIT_INCH: u16 = 2;
pub(crate) const UNIT_CENTIMETER: u16 = 3;

/// Pixels per unit along each axis of the frame, kept as fractions so a TIFF or EXIF rewrite does
/// not round them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Resolution {
    x: (u32, u32),
    y: (u32, u32),
    /// [`UNIT_NONE`], [`UNIT_INCH`] or [`UNIT_CENTIMETER`].
    unit: u16,
}

impl Resolution {
    /// Written into a TIFF without its own: the density Photoshop and libtiff assume. The `tiff`
    /// crate's default of 1/1 without a unit reads as 1 dpi in the Windows codec.
    pub(crate) const UNKNOWN: Self = Self {
        x: (72, 1),
        y: (72, 1),
        unit: UNIT_INCH,
    };

    /// `None` for a zero fraction, an unknown unit, or square pixels without a unit, which say
    /// nothing a file without the fields does not.
    pub(crate) fn new(x: (u32, u32), y: (u32, u32), unit: u16) -> Option<Self> {
        if [x.0, x.1, y.0, y.1].contains(&0) || !(UNIT_NONE..=UNIT_CENTIMETER).contains(&unit) {
            return None;
        }
        let square = u64::from(x.0) * u64::from(y.1) == u64::from(y.0) * u64::from(x.1);
        (unit != UNIT_NONE || !square).then_some(Self { x, y, unit })
    }

    pub(crate) fn x(self) -> (u32, u32) {
        self.x
    }

    pub(crate) fn y(self) -> (u32, u32) {
        self.y
    }

    pub(crate) fn unit(self) -> u16 {
        self.unit
    }

    /// The density after `orientation` turns the frame: a quarter turn swaps the axes, which
    /// matters for a standard fax, scanned at 204 by 98 dots per inch.
    pub(crate) fn turned(self, orientation: Orientation) -> Self {
        if !orientation.swaps_axes() {
            return self;
        }
        Self {
            x: self.y,
            y: self.x,
            ..self
        }
    }

    /// Density of the decoder's current TIFF page.
    pub(crate) fn of_tiff_page<R: Read + Seek>(
        decoder: &mut tiff::decoder::Decoder<R>,
    ) -> Option<Self> {
        let mut axis = |tag| match decoder.find_tag(tag).ok()?? {
            tiff::decoder::ifd::Value::Rational(numerator, denominator) => {
                Some((numerator, denominator))
            }
            _ => None,
        };
        let x = axis(Tag::XResolution)?;
        let y = axis(Tag::YResolution)?;
        let unit = decoder
            .find_tag_unsigned::<u16>(Tag::ResolutionUnit)
            .ok()
            .flatten()
            .unwrap_or(UNIT_INCH);
        Self::new(x, y, unit)
    }

    /// Density of the first page of the TIFF at `path`.
    pub(crate) fn of_first_tiff_page(path: &str) -> Option<Self> {
        let file = File::open(path).ok()?;
        Self::of_tiff_page(&mut tiff::decoder::Decoder::new(BufReader::new(file)).ok()?)
    }

    /// Density in the JFIF header of the JPEG at `path`. A JFIF header without a unit is the
    /// common 1:1 placeholder and gives `None`, so the EXIF fields can answer.
    pub(crate) fn of_jfif(path: &str) -> Option<Self> {
        let mut reader = crate::jpeg_segments::open(path)?;
        while let Some((marker, length)) = crate::jpeg_segments::next_segment(&mut reader) {
            if marker != 0xE0 || length < 12 {
                reader.seek_relative(i64::try_from(length).ok()?).ok()?;
                continue;
            }
            let mut header = [0u8; 12];
            reader.read_exact(&mut header).ok()?;
            let [b'J', b'F', b'I', b'F', 0, _, _, unit, x1, x2, y1, y2] = header else {
                reader
                    .seek_relative(i64::try_from(length - header.len()).ok()?)
                    .ok()?;
                continue;
            };
            let x = u32::from(u16::from_be_bytes([x1, x2]));
            let y = u32::from(u16::from_be_bytes([y1, y2]));
            let unit = match unit {
                1 => UNIT_INCH,
                2 => UNIT_CENTIMETER,
                _ => return None,
            };
            return Self::new((x, 1), (y, 1), unit);
        }
        None
    }

    /// Density in the `pHYs` chunk of the PNG at `path`, as a fraction per inch: 2835 per
    /// meter is 72.009, which JFIF rounds back to 72.
    pub(crate) fn of_png(path: &str) -> Option<Self> {
        let mut reader = BufReader::new(File::open(path).ok()?);
        if !crate::png_chunks::read_signature(&mut reader) {
            return None;
        }
        loop {
            let chunk = crate::png_chunks::next_header(&mut reader)?;
            if &chunk.kind == b"IDAT" {
                return None;
            }
            if &chunk.kind != b"pHYs" || chunk.length != 9 {
                crate::png_chunks::skip_rest(&mut reader, chunk.length).ok()?;
                continue;
            }
            let mut payload = [0u8; 9];
            reader.read_exact(&mut payload).ok()?;
            let [x1, x2, x3, x4, y1, y2, y3, y4, unit] = payload;
            let x = u32::from_be_bytes([x1, x2, x3, x4]);
            let y = u32::from_be_bytes([y1, y2, y3, y4]);
            return match unit {
                // An inch is 127/5000 of a meter.
                1 => Self::new(
                    (x.checked_mul(127)?, 5000),
                    (y.checked_mul(127)?, 5000),
                    UNIT_INCH,
                ),
                _ => Self::new((x, 1), (y, 1), UNIT_NONE),
            };
        }
    }

    /// The JFIF header fields, rounded to whole numbers.
    pub(crate) fn jfif(self) -> PixelDensity {
        let whole = |(numerator, denominator): (u32, u32)| {
            let rounded =
                (u64::from(numerator) + u64::from(denominator) / 2) / u64::from(denominator);
            u16::try_from(rounded.max(1)).unwrap_or(u16::MAX)
        };
        PixelDensity {
            density: (whole(self.x), whole(self.y)),
            unit: match self.unit {
                UNIT_INCH => PixelDensityUnit::Inches,
                UNIT_CENTIMETER => PixelDensityUnit::Centimeters,
                _ => PixelDensityUnit::PixelAspectRatio,
            },
        }
    }

    /// A `pHYs` chunk, length and CRC included. A density without a unit keeps only the aspect.
    pub(crate) fn png_chunk(self) -> Vec<u8> {
        // Pixels per meter: an inch is 0.0254 m, a centimeter 0.01 m.
        let (scale, divisor, unit) = match self.unit {
            UNIT_INCH => (5000, 127, 1),
            UNIT_CENTIMETER => (100, 1, 1),
            _ => (1, 1, 0),
        };
        let per_meter = |(numerator, denominator): (u32, u32)| {
            let denominator = u64::from(denominator) * divisor;
            let value = (u64::from(numerator) * scale + denominator / 2) / denominator;
            u32::try_from(value.max(1)).unwrap_or(u32::MAX)
        };
        let mut payload = Vec::with_capacity(9);
        payload.extend_from_slice(&per_meter(self.x).to_be_bytes());
        payload.extend_from_slice(&per_meter(self.y).to_be_bytes());
        payload.push(unit);

        let mut chunk = Vec::with_capacity(21);
        chunk.extend_from_slice(&9u32.to_be_bytes());
        chunk.extend_from_slice(b"pHYs");
        chunk.extend_from_slice(&payload);
        let mut crc = crc32fast::Hasher::new();
        crc.update(b"pHYs");
        crc.update(&payload);
        chunk.extend_from_slice(&crc.finalize().to_be_bytes());
        chunk
    }

    /// `png` with a `pHYs` chunk right after `IHDR`, which every encoder writes first. Anything
    /// else comes back unchanged.
    pub(crate) fn into_png(self, mut png: Vec<u8>) -> Vec<u8> {
        // Signature, then `IHDR`: length, type, 13 bytes of payload and the CRC.
        const AFTER_IHDR: usize = 8 + 4 + 4 + 13 + 4;
        if png.get(12..16) != Some(b"IHDR".as_slice()) || png.len() < AFTER_IHDR {
            return png;
        }
        png.splice(AFTER_IHDR..AFTER_IHDR, self.png_chunk());
        png
    }

    /// A little-endian EXIF block of only the three fields, for a container that has no density
    /// field of its own and no EXIF to put it in.
    pub(crate) fn exif_block(self) -> Vec<u8> {
        const TYPE_SHORT: u16 = 3;
        const TYPE_RATIONAL: u16 = 5;
        // Header, then the directory at 8: a count, three entries and the link to the next one.
        // The two fractions follow it at 50 and 58.
        let mut exif = vec![0x49, 0x49, 42, 0, 8, 0, 0, 0];
        exif.extend_from_slice(&3u16.to_le_bytes());
        for (tag, offset) in [(0x011Au16, 50u32), (0x011B, 58)] {
            exif.extend_from_slice(&tag.to_le_bytes());
            exif.extend_from_slice(&TYPE_RATIONAL.to_le_bytes());
            exif.extend_from_slice(&1u32.to_le_bytes());
            exif.extend_from_slice(&offset.to_le_bytes());
        }
        exif.extend_from_slice(&0x0128u16.to_le_bytes());
        exif.extend_from_slice(&TYPE_SHORT.to_le_bytes());
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&self.unit.to_le_bytes());
        exif.extend_from_slice(&[0, 0]);
        exif.extend_from_slice(&0u32.to_le_bytes());
        for (numerator, denominator) in [self.x, self.y] {
            exif.extend_from_slice(&numerator.to_le_bytes());
            exif.extend_from_slice(&denominator.to_le_bytes());
        }
        exif
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_png_chunk_round_trips_a_whole_density_per_inch() {
        let resolution = Resolution::new((300, 1), (150, 1), UNIT_INCH).expect("resolution");
        let chunk = resolution.png_chunk();
        assert_eq!(&chunk[4..8], b"pHYs");
        let x = u32::from_be_bytes([chunk[8], chunk[9], chunk[10], chunk[11]]);
        let y = u32::from_be_bytes([chunk[12], chunk[13], chunk[14], chunk[15]]);
        assert_eq!((x, y, chunk[16]), (11811, 5906, 1));
        let back = Resolution::new((x * 127, 5000), (y * 127, 5000), UNIT_INCH).expect("back");
        assert_eq!(
            back.jfif(),
            PixelDensity {
                density: (300, 150),
                unit: PixelDensityUnit::Inches
            }
        );
    }

    #[test]
    fn square_pixels_without_a_unit_say_nothing() {
        assert_eq!(Resolution::new((1, 1), (1, 1), UNIT_NONE), None);
        assert_eq!(Resolution::new((72, 1), (0, 1), UNIT_INCH), None);
        assert!(Resolution::new((2, 1), (1, 1), UNIT_NONE).is_some());
    }
}
