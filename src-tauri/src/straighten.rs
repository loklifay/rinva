//! Horizon straightening: rotation by an arbitrary angle with an inscribed crop.
//!
//! The result is cropped to the largest rectangle with the frame's aspect ratio that lies inside
//! the rotated frame. The formula must match the preview in
//! `src/lib/components/viewer/straighten.ts`, whose crop box uses this rectangle's coordinates.

use image::{DynamicImage, ImageBuffer, Rgba};
use rayon::prelude::*;

/// Largest straightening angle in degrees; quarter turns are done separately and losslessly.
pub const MAX_ANGLE_DEGREES: f64 = 45.0;

/// Side ratio `k` of the largest centered `k·W × k·H` rectangle fitting the frame rotated by `θ`:
/// the smaller of `W / (W·|cos θ| + H·|sin θ|)` and `H / (W·|sin θ| + H·|cos θ|)`.
#[must_use]
pub fn inscribed_scale(width: f64, height: f64, angle_degrees: f64) -> f64 {
    if width <= 0.0 || height <= 0.0 {
        return 1.0;
    }
    let radians = angle_degrees.to_radians();
    let (sin, cos) = (radians.sin().abs(), radians.cos().abs());
    let by_width = width / (width * cos + height * sin);
    let by_height = height / (width * sin + height * cos);
    by_width.min(by_height).min(1.0)
}

/// Result size: the inscribed rectangle rounded down so no pixel lands in an empty corner.
#[must_use]
pub fn straightened_size(width: u32, height: u32, angle_degrees: f64) -> (u32, u32) {
    let scale = inscribed_scale(f64::from(width), f64::from(height), angle_degrees);
    let side = |length: u32| ((f64::from(length) * scale).floor() as u32).clamp(1, length.max(1));
    (side(width), side(height))
}

/// Pixel channel convertible to and from `f32` for interpolation.
trait Channel: Copy + Send + Sync {
    const OPAQUE: f32;
    fn to_f32(self) -> f32;
    fn from_f32(value: f32) -> Self;
}

impl Channel for u8 {
    const OPAQUE: f32 = 255.0;
    fn to_f32(self) -> f32 {
        f32::from(self)
    }
    fn from_f32(value: f32) -> Self {
        value.round().clamp(0.0, 255.0) as u8
    }
}

impl Channel for u16 {
    const OPAQUE: f32 = 65535.0;
    fn to_f32(self) -> f32 {
        f32::from(self)
    }
    fn from_f32(value: f32) -> Self {
        value.round().clamp(0.0, 65535.0) as u16
    }
}

/// Catmull-Rom weights for four neighbours; unlike a B-spline it does not blur small rotations.
fn catmull_rom(t: f32) -> [f32; 4] {
    let t2 = t * t;
    let t3 = t2 * t;
    [
        0.5 * (-t3 + 2.0 * t2 - t),
        0.5 * (3.0 * t3 - 5.0 * t2 + 2.0),
        0.5 * (-3.0 * t3 + 4.0 * t2 + t),
        0.5 * (t3 - t2),
    ]
}

/// Rotates an RGBA buffer clockwise, cropping to `out_width × out_height` around the center.
/// Neighbours beyond the edge are clamped to the nearest pixel. With `HAS_ALPHA` a color counts in
/// proportion to its opacity, so the color hidden in transparent pixels does not bleed out.
fn rotate_rgba<C: Channel, const HAS_ALPHA: bool>(
    source: &[C],
    width: u32,
    height: u32,
    angle_degrees: f64,
    out_width: u32,
    out_height: u32,
) -> Vec<C> {
    let radians = angle_degrees.to_radians();
    let (sin, cos) = (radians.sin() as f32, radians.cos() as f32);
    let (width_f, height_f) = (width as f32, height as f32);
    let (out_width_f, out_height_f) = (out_width as f32, out_height as f32);
    let max_x = width as i64 - 1;
    let max_y = height as i64 - 1;
    let row_length = out_width as usize * 4;

    let mut output = vec![C::from_f32(0.0); row_length * out_height as usize];
    output
        .par_chunks_mut(row_length)
        .enumerate()
        .for_each(|(row, line)| {
            let y = row as f32 + 0.5 - out_height_f / 2.0;
            for (column, pixel) in line.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let x = column as f32 + 0.5 - out_width_f / 2.0;
                let source_x = cos * x + sin * y + width_f / 2.0 - 0.5;
                let source_y = -sin * x + cos * y + height_f / 2.0 - 0.5;

                let base_x = source_x.floor();
                let base_y = source_y.floor();
                let weights_x = catmull_rom(source_x - base_x);
                let weights_y = catmull_rom(source_y - base_y);

                let mut sum = [0.0f32; 4];
                for (tap_y, weight_y) in weights_y.iter().enumerate() {
                    let sample_y = (base_y as i64 + tap_y as i64 - 1).clamp(0, max_y) as usize;
                    for (tap_x, weight_x) in weights_x.iter().enumerate() {
                        let sample_x = (base_x as i64 + tap_x as i64 - 1).clamp(0, max_x) as usize;
                        let weight = weight_x * weight_y;
                        let at = (sample_y * width as usize + sample_x) * 4;
                        let alpha = source[at + 3].to_f32();
                        let color_weight = if HAS_ALPHA {
                            weight * (alpha / C::OPAQUE)
                        } else {
                            weight
                        };
                        for (channel, total) in sum[..3].iter_mut().enumerate() {
                            *total += source[at + channel].to_f32() * color_weight;
                        }
                        sum[3] += alpha * weight;
                    }
                }
                if HAS_ALPHA {
                    // Below half a step the alpha rounds to zero and the color is noise.
                    let opacity = if sum[3] < 0.5 {
                        f32::INFINITY
                    } else {
                        sum[3] / C::OPAQUE
                    };
                    for total in &mut sum[..3] {
                        *total /= opacity;
                    }
                }
                for (target, value) in pixel.iter_mut().zip(sum) {
                    *target = C::from_f32(value);
                }
            }
        });
    output
}

/// Rotates the frame clockwise with an inscribed crop. 16-bit frames stay 16-bit, others use
/// 8 bits. A frame without alpha is returned without it, because the JPEG encoder rejects RGBA.
#[must_use]
pub fn straighten(img: &DynamicImage, angle_degrees: f64) -> DynamicImage {
    let (width, height) = (img.width(), img.height());
    let (out_width, out_height) = straightened_size(width, height, angle_degrees);
    let has_alpha = img.color().has_alpha();
    let deep = matches!(
        img,
        DynamicImage::ImageLuma16(_)
            | DynamicImage::ImageLumaA16(_)
            | DynamicImage::ImageRgb16(_)
            | DynamicImage::ImageRgba16(_)
            | DynamicImage::ImageRgb32F(_)
            | DynamicImage::ImageRgba32F(_)
    );

    let rotated = if deep {
        let source = img.to_rgba16();
        let rotate = if has_alpha {
            rotate_rgba::<_, true>
        } else {
            rotate_rgba::<_, false>
        };
        let pixels = rotate(
            source.as_raw(),
            width,
            height,
            angle_degrees,
            out_width,
            out_height,
        );
        ImageBuffer::<Rgba<u16>, _>::from_raw(out_width, out_height, pixels)
            .map(DynamicImage::ImageRgba16)
    } else {
        let source = img.to_rgba8();
        let rotate = if has_alpha {
            rotate_rgba::<_, true>
        } else {
            rotate_rgba::<_, false>
        };
        let pixels = rotate(
            source.as_raw(),
            width,
            height,
            angle_degrees,
            out_width,
            out_height,
        );
        ImageBuffer::<Rgba<u8>, _>::from_raw(out_width, out_height, pixels)
            .map(DynamicImage::ImageRgba8)
    };

    let Some(rotated) = rotated else {
        return img.clone();
    };
    match (has_alpha, deep) {
        (true, _) => rotated,
        (false, true) => DynamicImage::ImageRgb16(rotated.to_rgb16()),
        (false, false) => DynamicImage::ImageRgb8(rotated.to_rgb8()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GenericImageView, Rgb, RgbImage};

    /// Checks the formula by rotating the rectangle's four corners back.
    fn fits(width: f64, height: f64, angle: f64, scale: f64) -> bool {
        let radians = angle.to_radians();
        let (half_w, half_h) = (scale * width / 2.0, scale * height / 2.0);
        [(1.0, 1.0), (1.0, -1.0), (-1.0, 1.0), (-1.0, -1.0)]
            .iter()
            .all(|(sx, sy)| {
                let (x, y) = (sx * half_w, sy * half_h);
                let back_x = radians.cos() * x + radians.sin() * y;
                let back_y = -radians.sin() * x + radians.cos() * y;
                back_x.abs() <= width / 2.0 + 1e-9 && back_y.abs() <= height / 2.0 + 1e-9
            })
    }

    #[test]
    fn without_rotation_the_frame_is_kept_whole() {
        assert_eq!(inscribed_scale(4000.0, 3000.0, 0.0), 1.0);
        assert_eq!(straightened_size(4000, 3000, 0.0), (4000, 3000));
    }

    #[test]
    fn a_square_turned_by_45_degrees_keeps_a_square_of_half_the_area() {
        let scale = inscribed_scale(100.0, 100.0, 45.0);
        assert!((scale - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12);
    }

    #[test]
    fn the_inscribed_rectangle_is_the_largest_that_fits() {
        for (width, height) in [
            (6000.0, 4000.0),
            (4000.0, 6000.0),
            (1000.0, 1000.0),
            (5000.0, 1000.0),
        ] {
            for angle in [-45.0, -12.3, -0.1, 0.1, 3.0, 17.5, 45.0] {
                let scale = inscribed_scale(width, height, angle);
                assert!(
                    fits(width, height, angle, scale),
                    "{width}x{height} at {angle}"
                );
                assert!(
                    !fits(width, height, angle, scale * 1.001),
                    "{width}x{height} at {angle} could be larger"
                );
            }
        }
    }

    #[test]
    fn the_sign_of_the_angle_does_not_change_the_size() {
        assert_eq!(
            straightened_size(6000, 4000, 7.5),
            straightened_size(6000, 4000, -7.5)
        );
    }

    /// A spot right of center moves down under clockwise rotation.
    #[test]
    fn a_positive_angle_turns_the_frame_clockwise() {
        let mut source = RgbImage::from_pixel(200, 200, Rgb([0, 0, 0]));
        for y in 90..110 {
            for x in 140..160 {
                source.put_pixel(x, y, Rgb([255, 255, 255]));
            }
        }
        let rotated = straighten(&DynamicImage::ImageRgb8(source), 30.0);

        assert_eq!(rotated.dimensions(), (146, 146));
        assert!(rotated.get_pixel(116, 98)[0] > 200);
        assert!(rotated.get_pixel(116, 47)[0] < 50);
    }

    #[test]
    fn the_color_of_transparent_pixels_does_not_bleed_into_the_edge() {
        let half = |x: u32, visible: [u8; 4], hidden: [u8; 4]| if x < 2 { visible } else { hidden };
        let source =
            image::RgbaImage::from_fn(4, 4, |x, _| Rgba(half(x, [0, 0, 255, 255], [255, 0, 0, 0])));

        for source in [
            DynamicImage::ImageRgba8(source.clone()),
            DynamicImage::ImageRgba16(DynamicImage::ImageRgba8(source).into_rgba16()),
        ] {
            let rotated = straighten(&source, 5.0).into_rgba8();

            assert_eq!(rotated.dimensions(), (3, 3));
            assert_eq!(rotated.get_pixel(1, 1).0, [0, 0, 255, 128]);
        }
    }

    #[test]
    fn color_layout_and_depth_survive_the_rotation() {
        let opaque = DynamicImage::ImageRgb8(RgbImage::from_pixel(64, 48, Rgb([10, 20, 30])));
        let rotated = straighten(&opaque, 5.0);
        assert!(matches!(rotated, DynamicImage::ImageRgb8(_)));
        assert_eq!(rotated.get_pixel(20, 20), image::Rgba([10, 20, 30, 255]));

        let deep = DynamicImage::ImageRgba16(ImageBuffer::from_pixel(
            64,
            48,
            Rgba([1000u16, 2000, 3000, 65535]),
        ));
        assert!(matches!(
            straighten(&deep, -5.0),
            DynamicImage::ImageRgba16(_)
        ));
    }
}
