//! Properties of parsing untrusted data: file names, colors, orientation.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use proptest::prelude::*;
use rinva_lib::utils::{Orientation, parse_hex_color, validate_file_name};

/// DOS device names; Windows refuses such a file name in any case and with any extension.
fn is_reserved(name: &str) -> bool {
    const DEVICES: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let stem = name.split('.').next().unwrap_or(name);
    DEVICES
        .iter()
        .any(|device| stem.eq_ignore_ascii_case(device))
}

/// A failing example is not persisted: a test in `tests/` has no `lib.rs` for proptest to put
/// the file beside, and the repository must not collect run artifacts.
fn config() -> ProptestConfig {
    ProptestConfig {
        failure_persistence: None,
        ..ProptestConfig::default()
    }
}

proptest! {
    #![proptest_config(config())]

    /// A slice like `&name[0..2]` on a multibyte boundary would panic.
    #[test]
    fn file_name_validation_never_panics(name in ".*") {
        let _ = validate_file_name(&name);
    }

    /// Checked both ways, since a function that rejects everything satisfies "accepted is safe".
    /// The alphabet is narrow so valid names occur often.
    #[test]
    fn validation_accepts_exactly_the_safe_names(
        name in r#"[a-zA-Z0-9 ._<>:"|?*\\/-]{0,12}"#
    ) {
        let safe = !name.is_empty()
            && !name.contains('/')
            && !name.contains('\\')
            && !name.contains('\0')
            && !name.chars().any(|c| "<>:\"|?*".contains(c) || c.is_control())
            && !name.ends_with(' ')
            && !name.ends_with('.')
            && name != "."
            && name != ".."
            && !is_reserved(&name);

        prop_assert_eq!(validate_file_name(&name).is_ok(), safe, "name {:?}", name);
    }

    #[test]
    fn hex_colour_parsing_never_panics(input in ".*") {
        let _ = parse_hex_color(&input);
    }

    #[test]
    fn hex_colour_round_trips(rgba in prop::array::uniform4(any::<u8>())) {
        let [r, g, b, a] = rgba;

        let with_alpha = format!("#{r:02x}{g:02x}{b:02x}{a:02x}");
        prop_assert_eq!(parse_hex_color(&with_alpha).unwrap(), rgba);

        let without_alpha = format!("#{r:02x}{g:02x}{b:02x}");
        prop_assert_eq!(parse_hex_color(&without_alpha).unwrap(), [r, g, b, 255]);

        prop_assert_eq!(
            parse_hex_color(&with_alpha.to_uppercase().replace('#', "")).unwrap(),
            rgba
        );
    }

    /// Lossless JPEG rotation relies on this: orientations compose without re-encoding pixels.
    #[test]
    fn orientation_composition_forms_a_group(
        tag in 1u8..=8,
        rotation in prop::sample::select(vec![0i32, 90, 180, 270]),
        flip_horizontal in any::<bool>(),
        flip_vertical in any::<bool>(),
    ) {
        let base = Orientation::from_exif(tag);
        let step = Orientation::from_view(rotation, flip_horizontal, flip_vertical);

        prop_assert_eq!(Orientation::IDENTITY.after(base), base);
        prop_assert_eq!(step.after(Orientation::IDENTITY), step);

        // Four steps are a full turn for a rotation and two periods for a flip (order 2).
        let mut current = base;
        for _ in 0..4 {
            current = step.after(current);
        }
        prop_assert_eq!(current, base);

        let combined = step.after(base);
        prop_assert!((1..=8).contains(&combined.to_exif()));
        prop_assert_eq!(Orientation::from_exif(combined.to_exif()), combined);
    }
}
