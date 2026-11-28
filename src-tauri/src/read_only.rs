//! Files the app shows but does not let the user modify.
//!
//! These are cache copies: unpacked archive entries ([`crate::archive`]) and clipboard image
//! snapshots ([`crate::clipboard`]). An edit would hit the copy and be lost on cache cleanup.

use crate::error::{CommandError, CommandResult, ErrorCode};

/// Whether the file is an app cache copy that cache cleanup may remove.
#[must_use]
pub fn is_read_only(path: &str) -> bool {
    crate::archive::is_archive_entry(path) || crate::clipboard::is_snapshot(path)
}

/// Rejects writes to cache copies; the error code identifies the copy's origin.
pub fn deny_write(path: &str) -> CommandResult<()> {
    if crate::archive::is_archive_entry(path) {
        return Err(CommandError::new(
            ErrorCode::ArchiveReadOnly,
            format!("{path} is an unpacked archive entry"),
        ));
    }
    if crate::clipboard::is_snapshot(path) {
        return Err(CommandError::new(
            ErrorCode::ClipboardReadOnly,
            format!("{path} is a clipboard snapshot"),
        ));
    }
    Ok(())
}
