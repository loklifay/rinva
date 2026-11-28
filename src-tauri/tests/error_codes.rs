//! Snapshot of the error code list on the Rust side. `src/lib/errors.test.ts` reads it and
//! checks that every code has a string in both dictionaries; otherwise a new code reaches the
//! user as a raw key such as `errors.file.notFound`.

use rinva_lib::error::ErrorCode;

#[test]
fn error_codes_snapshot() {
    let keys: Vec<&str> = ErrorCode::ALL.iter().map(|code| code.key()).collect();
    insta::assert_json_snapshot!("error_codes", keys);
}
