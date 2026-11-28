//! Default settings snapshot on the Rust side.
//!
//! The frontend test `src/lib/types/defaults.test.ts` checks the same snapshot against
//! `defaultSettings`: the defaults are duplicated in both languages because the frontend falls
//! back to its own when loading fails.

use rinva_lib::models::AppSettings;

#[test]
fn default_settings_snapshot() {
    // `shortcuts` is a `HashMap` and `serde_json` has `preserve_order`, so unsorted key order
    // varies between runs.
    let mut settings = insta::Settings::clone_current();
    settings.set_sort_maps(true);
    settings.bind(|| {
        insta::assert_json_snapshot!("default_settings", AppSettings::default());
    });
}
