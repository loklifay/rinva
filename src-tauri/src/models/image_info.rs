use crate::file_edit::FileRevision;
use serde::{Deserialize, Serialize};

/// Directory listing entry; mirrors the type in `src/lib/types/image.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEntry {
    pub path: String,
    pub name: String,
    pub extension: String,
    pub size: u64,
    pub modified: u64,
    /// Creation time in Unix seconds, zero where the file system does not keep it.
    pub created: u64,
    pub is_raw: bool,
    /// ZIP or CBZ archive: the gallery opens it as a directory and viewer paging skips it.
    pub is_archive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageData {
    pub data: String,
    pub width: u32,
    pub height: u32,
    pub format: String,
    /// Vector (SVG): the frontend hands the original to the WebView, which re-rasterizes on zoom.
    #[serde(default)]
    pub vector: bool,
    #[serde(default)]
    pub revision: Option<FileRevision>,
    /// The file exceeds the side limit, so the frame holds less detail than the file.
    #[serde(default)]
    pub downscaled: bool,
}
