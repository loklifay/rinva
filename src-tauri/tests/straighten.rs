//! Table of inscribed crops for horizon straightening. Both sides compute the scale: the
//! TypeScript preview (`inscribedScale`) and the final crop here ([`inscribed_scale`],
//! [`straightened_size`]). `straighten.test.ts` checks its own formula against the snapshot.

use rinva_lib::straighten::{inscribed_scale, straightened_size};
use serde_json::json;

#[test]
fn straighten_crop_table() {
    let mut cases = Vec::new();
    for (width, height) in [
        (6000, 4000),
        (4000, 6000),
        (1000, 1000),
        (5000, 1000),
        (101, 77),
    ] {
        for angle in [-45.0, -12.3, -0.1, 0.0, 0.1, 3.0, 17.5, 45.0] {
            let scale = inscribed_scale(f64::from(width), f64::from(height), angle);
            let (out_width, out_height) = straightened_size(width, height, angle);
            cases.push(json!({
                "width": width,
                "height": height,
                "angle": angle,
                "scale": scale,
                "outWidth": out_width,
                "outHeight": out_height,
            }));
        }
    }

    insta::assert_json_snapshot!("straighten_crop_table", json!({ "cases": cases }));
}
