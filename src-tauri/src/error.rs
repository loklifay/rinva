use std::collections::BTreeMap;

use serde::Serialize;
use serde::ser::SerializeStruct;

/// Machine-readable error code; the frontend localizes it via [`ErrorCode::key`], an `errors.*`
/// dictionary key checked by `check-i18n.js`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    FileNotFound,
    FileAccessDenied,
    FileExists,
    FileNameInvalid,
    NotADirectory,
    /// The path leaves the directory the command may write in: `..` traversal, a symlink, a
    /// foreign model directory.
    PathNotAllowed,
    DiskFull,
    ReadOnly,
    /// No free name for a copy within the allowed number of attempts.
    NoFreeName,
    /// File larger than the command's limit (SVG for tracing, a model).
    FileTooLarge,
    /// The file changed between reading the source and writing the result over it.
    FileChanged,
    /// The file is no longer the version an undo or a duplicate scan saw: it was replaced or edited.
    FileOutdated,
    /// A `<stem>.xmp` sidecar would land next to another image with that stem.
    SidecarShared,

    UnsupportedFormat,
    DecodeFailed,
    EncodeFailed,
    ImageTooLarge,
    /// Decoding exceeded its time limit.
    ImageLoadTimeout,
    /// A crop, eyedropper or GIF frame lies outside the image.
    RegionOutOfBounds,
    /// The system RAW codec extension is not installed; the user can install it.
    RawCodecMissing,
    /// Writing one frame over a file with several pages or animation frames would drop the rest.
    FramesWouldBeLost,
    /// The file was shown downscaled, and a result made from that frame would replace it.
    DetailWouldBeLost,
    /// One crop box cannot fit every page: the pages of the file differ in size.
    PagesDifferInSize,
    /// A rewrite of every page would stop at [`crate::frames::MAX_FRAMES`].
    TooManyPages,

    ExifReadFailed,
    ExifWriteFailed,
    /// The file has no date taken; a batch shift skips it.
    DateTakenMissing,

    /// Not a ZIP, truncated, or a damaged central directory.
    ArchiveUnreadable,
    /// The entry is gone: the archive was replaced while open.
    ArchiveEntryLost,
    /// Archive entries are read-only; edits would hit the cache.
    ArchiveReadOnly,

    ApiKeyMissing,
    ApiRejected,
    ProcessingTimeout,
    ServerError,
    ModelNotFound,
    ModelInvalid,
    /// The downloaded model does not match its declared digest; a retry usually helps.
    ModelCorrupted,
    PluginUnavailable,
    UrlNotAllowed,
    /// Not enough space for a model; needed and available sizes are shown.
    NotEnoughSpace,
    /// The model download was cut off: less than the declared size was received.
    DownloadIncomplete,
    /// The cloud provider no longer holds the uploaded image.
    ImageExpired,

    NetworkFailed,
    NetworkTimeout,

    /// The update manifest URL is missing or not https.
    UpdateNotConfigured,
    /// The manifest does not describe this build: no platform, bad version, wrong response.
    UpdateManifestInvalid,
    /// The artifact signature does not match the embedded key; possible tampering.
    UpdateSignatureInvalid,
    /// The artifact was downloaded but could not be installed.
    UpdateInstallFailed,
    /// A check replaced the release the user confirmed before its installation started.
    UpdateOfferChanged,
    /// Files were still being written when the installer was about to end the process.
    UpdateFilesBusy,

    PrintFailed,
    MarginsTooLarge,

    ClipboardUnsupported,
    /// No image in the clipboard; nothing to paste.
    ClipboardEmpty,
    /// The clipboard snapshot is read-only; it lives in the app cache.
    ClipboardReadOnly,
    NothingToRestore,

    Cancelled,
    /// A failure with no dedicated message; shown with its technical detail.
    Internal,
}

impl ErrorCode {
    #[must_use]
    pub const fn key(self) -> &'static str {
        match self {
            Self::FileNotFound => "file.notFound",
            Self::FileAccessDenied => "file.accessDenied",
            Self::FileExists => "file.exists",
            Self::FileNameInvalid => "file.nameInvalid",
            Self::NotADirectory => "file.notADirectory",
            Self::PathNotAllowed => "file.pathNotAllowed",
            Self::DiskFull => "file.diskFull",
            Self::ReadOnly => "file.readOnly",
            Self::NoFreeName => "file.noFreeName",
            Self::FileTooLarge => "file.tooLarge",
            Self::FileChanged => "file.changed",
            Self::FileOutdated => "file.outdated",
            Self::SidecarShared => "file.sidecarShared",
            Self::UnsupportedFormat => "image.unsupportedFormat",
            Self::DecodeFailed => "image.decodeFailed",
            Self::EncodeFailed => "image.encodeFailed",
            Self::ImageTooLarge => "image.tooLarge",
            Self::ImageLoadTimeout => "image.loadTimeout",
            Self::RegionOutOfBounds => "image.regionOutOfBounds",
            Self::RawCodecMissing => "image.rawCodecMissing",
            Self::FramesWouldBeLost => "image.framesWouldBeLost",
            Self::DetailWouldBeLost => "image.detailWouldBeLost",
            Self::PagesDifferInSize => "image.pagesDifferInSize",
            Self::TooManyPages => "image.tooManyPages",
            Self::ExifReadFailed => "exif.readFailed",
            Self::ExifWriteFailed => "exif.writeFailed",
            Self::DateTakenMissing => "exif.dateTakenMissing",
            Self::ArchiveUnreadable => "archive.unreadable",
            Self::ArchiveEntryLost => "archive.entryLost",
            Self::ArchiveReadOnly => "archive.readOnly",
            Self::ApiKeyMissing => "background.apiKeyMissing",
            Self::ApiRejected => "background.apiRejected",
            Self::ProcessingTimeout => "background.timeout",
            Self::ServerError => "background.serverError",
            Self::ModelNotFound => "background.modelNotFound",
            Self::ModelInvalid => "background.modelInvalid",
            Self::ModelCorrupted => "background.modelCorrupted",
            Self::PluginUnavailable => "background.pluginUnavailable",
            Self::UrlNotAllowed => "background.urlNotAllowed",
            Self::NotEnoughSpace => "background.notEnoughSpace",
            Self::DownloadIncomplete => "background.downloadIncomplete",
            Self::ImageExpired => "background.imageExpired",
            Self::NetworkFailed => "network.failed",
            Self::NetworkTimeout => "network.timeout",
            Self::UpdateNotConfigured => "update.notConfigured",
            Self::UpdateManifestInvalid => "update.manifestInvalid",
            Self::UpdateSignatureInvalid => "update.signatureInvalid",
            Self::UpdateInstallFailed => "update.installFailed",
            Self::UpdateOfferChanged => "update.offerChanged",
            Self::UpdateFilesBusy => "update.filesBusy",
            Self::PrintFailed => "print.failed",
            Self::MarginsTooLarge => "print.marginsTooLarge",
            Self::ClipboardUnsupported => "clipboard.unsupported",
            Self::ClipboardEmpty => "clipboard.empty",
            Self::ClipboardReadOnly => "clipboard.readOnly",
            Self::NothingToRestore => "trash.nothingToRestore",
            Self::Cancelled => "cancelled",
            Self::Internal => "internal",
        }
    }

    /// All codes, for the test that checks them against the dictionary.
    pub const ALL: [Self; 58] = [
        Self::FileNotFound,
        Self::FileAccessDenied,
        Self::FileExists,
        Self::FileNameInvalid,
        Self::NotADirectory,
        Self::PathNotAllowed,
        Self::DiskFull,
        Self::ReadOnly,
        Self::NoFreeName,
        Self::FileTooLarge,
        Self::FileChanged,
        Self::FileOutdated,
        Self::SidecarShared,
        Self::UnsupportedFormat,
        Self::DecodeFailed,
        Self::EncodeFailed,
        Self::ImageTooLarge,
        Self::ImageLoadTimeout,
        Self::RegionOutOfBounds,
        Self::RawCodecMissing,
        Self::FramesWouldBeLost,
        Self::DetailWouldBeLost,
        Self::PagesDifferInSize,
        Self::TooManyPages,
        Self::ExifReadFailed,
        Self::ExifWriteFailed,
        Self::DateTakenMissing,
        Self::ArchiveUnreadable,
        Self::ArchiveEntryLost,
        Self::ArchiveReadOnly,
        Self::ApiKeyMissing,
        Self::ApiRejected,
        Self::ProcessingTimeout,
        Self::ServerError,
        Self::ModelNotFound,
        Self::ModelInvalid,
        Self::ModelCorrupted,
        Self::PluginUnavailable,
        Self::UrlNotAllowed,
        Self::NotEnoughSpace,
        Self::DownloadIncomplete,
        Self::ImageExpired,
        Self::NetworkFailed,
        Self::NetworkTimeout,
        Self::UpdateNotConfigured,
        Self::UpdateManifestInvalid,
        Self::UpdateSignatureInvalid,
        Self::UpdateInstallFailed,
        Self::UpdateOfferChanged,
        Self::UpdateFilesBusy,
        Self::PrintFailed,
        Self::MarginsTooLarge,
        Self::ClipboardUnsupported,
        Self::ClipboardEmpty,
        Self::ClipboardReadOnly,
        Self::NothingToRestore,
        Self::Cancelled,
        Self::Internal,
    ];
}

impl Serialize for ErrorCode {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.key())
    }
}

/// Command error as the frontend sees it. `detail` is an English technical reason, shown only
/// for [`ErrorCode::Internal`]; other messages come from `code` and `params`.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{detail}")]
pub struct CommandError {
    code: ErrorCode,
    params: BTreeMap<&'static str, String>,
    detail: String,
}

impl CommandError {
    pub fn new(code: ErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            params: BTreeMap::new(),
            detail: detail.into(),
        }
    }

    /// Value substituted for `{name}` in the dictionary string.
    #[must_use]
    pub fn with(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.params.insert(name, value.into());
        self
    }

    /// Prefixes the technical reason, keeping the code.
    #[must_use]
    pub fn context(mut self, prefix: impl std::fmt::Display) -> Self {
        self.detail = format!("{prefix}: {}", self.detail);
        self
    }

    #[must_use]
    pub const fn code(&self) -> ErrorCode {
        self.code
    }
}

impl Serialize for CommandError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let mut error = serializer.serialize_struct("CommandError", 3)?;
        error.serialize_field("code", &self.code)?;
        error.serialize_field("params", &self.params)?;
        error.serialize_field("detail", &self.detail)?;
        error.end()
    }
}

impl From<std::io::Error> for CommandError {
    fn from(error: std::io::Error) -> Self {
        Self::new(io_error_code(error.kind()), error.to_string())
    }
}

/// `ErrorKind` is `non_exhaustive`, so the default arm is required; new kinds map to `Internal`
/// and show up in the log by `detail`.
fn io_error_code(kind: std::io::ErrorKind) -> ErrorCode {
    use std::io::ErrorKind;

    match kind {
        ErrorKind::NotFound => ErrorCode::FileNotFound,
        ErrorKind::PermissionDenied => ErrorCode::FileAccessDenied,
        ErrorKind::AlreadyExists => ErrorCode::FileExists,
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => ErrorCode::DiskFull,
        ErrorKind::ReadOnlyFilesystem => ErrorCode::ReadOnly,
        ErrorKind::InvalidFilename => ErrorCode::FileNameInvalid,
        _ => ErrorCode::Internal,
    }
}

impl From<image::ImageError> for CommandError {
    fn from(error: image::ImageError) -> Self {
        use image::ImageError;

        let code = match &error {
            ImageError::Decoding(_) => ErrorCode::DecodeFailed,
            ImageError::Encoding(_) => ErrorCode::EncodeFailed,
            ImageError::Unsupported(_) => ErrorCode::UnsupportedFormat,
            ImageError::Limits(_) => ErrorCode::ImageTooLarge,
            // Keeps a missing file from being reported as a decode failure.
            ImageError::IoError(io) => return Self::from(io_error_clone(io, &error)),
            ImageError::Parameter(_) => ErrorCode::Internal,
        };
        Self::new(code, error.to_string())
    }
}

/// [`image::ImageError`] exposes its `io::Error` by reference only, so it is rebuilt from kind and
/// text.
fn io_error_clone(source: &std::io::Error, outer: &image::ImageError) -> std::io::Error {
    std::io::Error::new(source.kind(), outer.to_string())
}

impl From<reqwest::Error> for CommandError {
    fn from(error: reqwest::Error) -> Self {
        let code = if error.is_timeout() {
            ErrorCode::NetworkTimeout
        } else {
            ErrorCode::NetworkFailed
        };
        Self::new(code, error.to_string())
    }
}

impl CommandError {
    /// Classifies a network failure wrapped in `outer`, whose text names the failed step.
    fn from_reqwest_ref(inner: &reqwest::Error, outer: &impl std::fmt::Display) -> Self {
        let code = if inner.is_timeout() {
            ErrorCode::NetworkTimeout
        } else {
            ErrorCode::NetworkFailed
        };
        Self::new(code, outer.to_string())
    }
}

impl From<tokio::task::JoinError> for CommandError {
    fn from(error: tokio::task::JoinError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// Designer project container: the file is not a readable ZIP or is damaged.
impl From<zip::result::ZipError> for CommandError {
    fn from(error: zip::result::ZipError) -> Self {
        Self::new(ErrorCode::DecodeFailed, error.to_string())
    }
}

impl From<serde_json::Error> for CommandError {
    fn from(error: serde_json::Error) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<notify::Error> for CommandError {
    fn from(error: notify::Error) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// SVG parsing: the file is not readable as vector data.
impl From<resvg::usvg::Error> for CommandError {
    fn from(error: resvg::usvg::Error) -> Self {
        Self::new(ErrorCode::DecodeFailed, error.to_string())
    }
}

impl From<exif::Error> for CommandError {
    fn from(error: exif::Error) -> Self {
        Self::new(ErrorCode::ExifReadFailed, error.to_string())
    }
}

/// The Windows clipboard is held by another application or does not provide the format.
#[cfg(target_os = "windows")]
impl From<clipboard_win::ErrorCode> for CommandError {
    fn from(error: clipboard_win::ErrorCode) -> Self {
        Self::new(ErrorCode::ClipboardUnsupported, error.to_string())
    }
}

/// Windows recycle bin. A shell refusal for a file arrives as an HRESULT: some codes have their
/// own message, the rest map to `Internal` with the reason in `detail`.
impl From<trash::Error> for CommandError {
    fn from(error: trash::Error) -> Self {
        let code = match &error {
            #[cfg(windows)]
            trash::Error::Os { code, .. } => shell_error_code(windows::core::HRESULT(*code)),
            _ => ErrorCode::Internal,
        };
        Self::new(code, error.to_string())
    }
}

/// Maps shell copy-engine codes (`COPYENGINE_E_*`); a wrapped Win32 error is classified like
/// `std::io::Error`. "Cancelled" is not recognized: `FOF_NO_UI` allows no cancel.
#[cfg(windows)]
fn shell_error_code(code: windows::core::HRESULT) -> ErrorCode {
    use windows::Win32::UI::Shell::{
        COPYENGINE_E_ACCESS_DENIED_DEST, COPYENGINE_E_ACCESS_DENIED_SRC,
        COPYENGINE_E_ACCESSDENIED_READONLY, COPYENGINE_E_DISK_FULL, COPYENGINE_E_DISK_FULL_CLEAN,
        COPYENGINE_E_PATH_NOT_FOUND_SRC, COPYENGINE_E_REQUIRES_ELEVATION,
    };

    let win32 = code.0 & 0xFFFF;
    match code {
        COPYENGINE_E_ACCESS_DENIED_SRC
        | COPYENGINE_E_ACCESS_DENIED_DEST
        | COPYENGINE_E_ACCESSDENIED_READONLY
        | COPYENGINE_E_REQUIRES_ELEVATION => ErrorCode::FileAccessDenied,
        COPYENGINE_E_PATH_NOT_FOUND_SRC => ErrorCode::FileNotFound,
        COPYENGINE_E_DISK_FULL | COPYENGINE_E_DISK_FULL_CLEAN => ErrorCode::DiskFull,
        _ if win32 != 0 && windows::core::HRESULT::from_win32(win32.cast_unsigned()) == code => {
            io_error_code(std::io::Error::from_raw_os_error(win32).kind())
        }
        _ => ErrorCode::Internal,
    }
}

/// A Tauri failure, most often an event sent to a closed window.
impl From<tauri::Error> for CommandError {
    fn from(error: tauri::Error) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// The semaphore is closed: the application is shutting down mid-operation.
impl From<tokio::sync::AcquireError> for CommandError {
    fn from(error: tokio::sync::AcquireError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// The `opener` plugin failed to open a file or link with the system application.
impl From<tauri_plugin_opener::Error> for CommandError {
    fn from(error: tauri_plugin_opener::Error) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// Auto-update failures; only kinds needing different user actions are listed, the rest map to
/// [`ErrorCode::Internal`].
impl From<tauri_plugin_updater::Error> for CommandError {
    fn from(error: tauri_plugin_updater::Error) -> Self {
        use tauri_plugin_updater::Error as UpdateError;

        let code = match &error {
            UpdateError::Minisign(_) | UpdateError::Base64(_) | UpdateError::SignatureUtf8(_) => {
                ErrorCode::UpdateSignatureInvalid
            }
            UpdateError::ReleaseNotFound
            | UpdateError::Serialization(_)
            | UpdateError::Semver(_)
            | UpdateError::TargetNotFound(_)
            | UpdateError::TargetsNotFound(_)
            | UpdateError::UnsupportedArch
            | UpdateError::UnsupportedOs => ErrorCode::UpdateManifestInvalid,
            UpdateError::EmptyEndpoints
            | UpdateError::InsecureTransportProtocol
            | UpdateError::UrlParse(_) => ErrorCode::UpdateNotConfigured,
            UpdateError::Reqwest(inner) => return Self::from_reqwest_ref(inner, &error),
            UpdateError::Network(_) => ErrorCode::NetworkFailed,
            UpdateError::Io(_)
            | UpdateError::InvalidUpdaterFormat
            | UpdateError::TempDirNotFound
            | UpdateError::FailedToDetermineExtractPath
            | UpdateError::PackageInstallFailed
            | UpdateError::AuthenticationFailed => ErrorCode::UpdateInstallFailed,
            _ => ErrorCode::Internal,
        };
        Self::new(code, error.to_string())
    }
}

/// Loading the ONNX plugin: the library is missing or lacks a required symbol.
impl From<libloading::Error> for CommandError {
    fn from(error: libloading::Error) -> Self {
        Self::new(ErrorCode::PluginUnavailable, error.to_string())
    }
}

/// A Windows API failure; the HRESULT and description go to the log.
#[cfg(target_os = "windows")]
impl From<windows::core::Error> for CommandError {
    fn from(error: windows::core::Error) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// WebP encoding: thumbnails, conversion and animation from GIF.
impl From<webpx::At<webpx::Error>> for CommandError {
    fn from(error: webpx::At<webpx::Error>) -> Self {
        Self::new(ErrorCode::EncodeFailed, error.to_string())
    }
}

impl From<fast_image_resize::ImageBufferError> for CommandError {
    fn from(error: fast_image_resize::ImageBufferError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<fast_image_resize::ImageError> for CommandError {
    fn from(error: fast_image_resize::ImageError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<fast_image_resize::ResizeError> for CommandError {
    fn from(error: fast_image_resize::ResizeError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<base64::DecodeError> for CommandError {
    fn from(error: base64::DecodeError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<std::string::FromUtf8Error> for CommandError {
    fn from(error: std::string::FromUtf8Error) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<rayon::ThreadPoolBuildError> for CommandError {
    fn from(error: rayon::ThreadPoolBuildError) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

impl From<gif::EncodingError> for CommandError {
    fn from(error: gif::EncodingError) -> Self {
        match error {
            gif::EncodingError::Io(io) => Self::from(io),
            other => Self::new(ErrorCode::EncodeFailed, other.to_string()),
        }
    }
}

impl From<gif::DecodingError> for CommandError {
    fn from(error: gif::DecodingError) -> Self {
        match error {
            gif::DecodingError::Io(io) => Self::from(io),
            gif::DecodingError::MemoryLimit | gif::DecodingError::OutOfMemory => {
                Self::new(ErrorCode::ImageTooLarge, error.to_string())
            }
            other => Self::new(ErrorCode::DecodeFailed, other.to_string()),
        }
    }
}

impl From<png::DecodingError> for CommandError {
    fn from(error: png::DecodingError) -> Self {
        match error {
            png::DecodingError::IoError(io) => Self::from(io),
            png::DecodingError::LimitsExceeded => {
                Self::new(ErrorCode::ImageTooLarge, error.to_string())
            }
            other @ (png::DecodingError::Format(_) | png::DecodingError::Parameter(_)) => {
                Self::new(ErrorCode::DecodeFailed, other.to_string())
            }
        }
    }
}

/// Read side of `tiff`: the writer maps its own failures to [`ErrorCode::EncodeFailed`].
impl From<tiff::TiffError> for CommandError {
    fn from(error: tiff::TiffError) -> Self {
        match error {
            tiff::TiffError::IoError(io) => Self::from(io),
            tiff::TiffError::LimitsExceeded => {
                Self::new(ErrorCode::ImageTooLarge, error.to_string())
            }
            tiff::TiffError::UnsupportedError(_) => {
                Self::new(ErrorCode::UnsupportedFormat, error.to_string())
            }
            other => Self::new(ErrorCode::DecodeFailed, other.to_string()),
        }
    }
}

impl From<png::EncodingError> for CommandError {
    fn from(error: png::EncodingError) -> Self {
        match error {
            png::EncodingError::IoError(io) => Self::from(io),
            other @ (png::EncodingError::Format(_)
            | png::EncodingError::Parameter(_)
            | png::EncodingError::LimitsExceeded) => {
                Self::new(ErrorCode::EncodeFailed, other.to_string())
            }
        }
    }
}

/// Inner-layer failure described by a string only; shown as the generic message plus this text.
impl From<String> for CommandError {
    fn from(detail: String) -> Self {
        Self::new(ErrorCode::Internal, detail)
    }
}

impl From<&str> for CommandError {
    fn from(detail: &str) -> Self {
        Self::new(ErrorCode::Internal, detail)
    }
}

pub type CommandResult<T> = Result<T, CommandError>;

/// Attaches a technical reason to a result, keeping the code `From` picked. Types without `From`
/// are excluded on purpose: their code is chosen by hand.
pub trait ErrorContext<T> {
    fn context(self, prefix: impl std::fmt::Display) -> CommandResult<T>;
}

impl<T, E> ErrorContext<T> for Result<T, E>
where
    CommandError: From<E>,
{
    fn context(self, prefix: impl std::fmt::Display) -> CommandResult<T> {
        self.map_err(|error| CommandError::from(error).context(prefix))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_are_unique() {
        let mut keys: Vec<&str> = ErrorCode::ALL.iter().map(|code| code.key()).collect();
        keys.sort_unstable();
        let count = keys.len();
        keys.dedup();
        assert_eq!(keys.len(), count, "error codes repeat");
    }

    #[test]
    fn command_error_from_string_is_internal() {
        let err = CommandError::from("something went wrong".to_string());
        assert_eq!(err.code(), ErrorCode::Internal);
        assert_eq!(err.to_string(), "something went wrong");
    }

    #[test]
    fn command_error_from_str_is_internal() {
        let err = CommandError::from("oops");
        assert_eq!(err.code(), ErrorCode::Internal);
        assert_eq!(err.to_string(), "oops");
    }

    #[test]
    fn command_error_serializes_code_params_and_detail() {
        let err = CommandError::new(ErrorCode::FileExists, "AlreadyExists").with("name", "a.png");
        let json = serde_json::to_value(&err).expect("serialize CommandError");
        assert_eq!(json["code"], "file.exists");
        assert_eq!(json["params"]["name"], "a.png");
        assert_eq!(json["detail"], "AlreadyExists");
    }

    #[test]
    fn command_error_without_params_serializes_empty_map() {
        let err = CommandError::new(ErrorCode::Cancelled, "Cancelled by user");
        let json = serde_json::to_value(&err).expect("serialize CommandError");
        assert!(
            json["params"]
                .as_object()
                .is_some_and(serde_json::Map::is_empty),
            "params must be an object even when empty: the frontend reads it unchecked"
        );
    }

    #[test]
    fn context_keeps_the_classification() {
        let denied: Result<(), std::io::Error> = Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Access is denied",
        ));
        let error = denied
            .context("Failed to open file")
            .expect_err("a failure was expected");

        assert_eq!(error.code(), ErrorCode::FileAccessDenied);
        assert_eq!(error.to_string(), "Failed to open file: Access is denied");
    }

    #[test]
    fn context_on_a_plain_string_stays_internal() {
        let failed: Result<(), String> = Err("boom".to_string());
        let error = failed
            .context("Task failed")
            .expect_err("a failure was expected");

        assert_eq!(error.code(), ErrorCode::Internal);
        assert_eq!(error.to_string(), "Task failed: boom");
    }

    #[test]
    fn io_error_kind_picks_the_code() {
        let cases = [
            (std::io::ErrorKind::NotFound, ErrorCode::FileNotFound),
            (
                std::io::ErrorKind::PermissionDenied,
                ErrorCode::FileAccessDenied,
            ),
            (std::io::ErrorKind::AlreadyExists, ErrorCode::FileExists),
            (std::io::ErrorKind::StorageFull, ErrorCode::DiskFull),
            (std::io::ErrorKind::ReadOnlyFilesystem, ErrorCode::ReadOnly),
            (std::io::ErrorKind::QuotaExceeded, ErrorCode::DiskFull),
            (
                std::io::ErrorKind::InvalidFilename,
                ErrorCode::FileNameInvalid,
            ),
            (std::io::ErrorKind::WouldBlock, ErrorCode::Internal),
        ];
        for (kind, expected) in cases {
            let err = CommandError::from(std::io::Error::new(kind, "boom"));
            assert_eq!(err.code(), expected, "error kind {kind:?}");
            assert_eq!(err.to_string(), "boom");
        }
    }

    #[test]
    fn image_io_error_keeps_the_underlying_kind() {
        let io = std::io::Error::new(std::io::ErrorKind::NotFound, "no such file");
        let err = CommandError::from(image::ImageError::IoError(io));
        assert_eq!(err.code(), ErrorCode::FileNotFound);
    }

    #[test]
    fn image_decoding_error_maps_to_decode_failed() {
        let err = CommandError::from(image::ImageError::Decoding(
            image::error::DecodingError::from_format_hint(image::error::ImageFormatHint::Unknown),
        ));
        assert_eq!(err.code(), ErrorCode::DecodeFailed);
    }

    #[test]
    fn updater_error_picks_the_code() {
        use tauri_plugin_updater::Error as UpdateError;

        let cases = [
            (UpdateError::EmptyEndpoints, ErrorCode::UpdateNotConfigured),
            (
                UpdateError::InsecureTransportProtocol,
                ErrorCode::UpdateNotConfigured,
            ),
            (
                UpdateError::ReleaseNotFound,
                ErrorCode::UpdateManifestInvalid,
            ),
            (
                UpdateError::TargetNotFound("windows-x86_64".to_string()),
                ErrorCode::UpdateManifestInvalid,
            ),
            (
                UpdateError::UnsupportedArch,
                ErrorCode::UpdateManifestInvalid,
            ),
            (
                UpdateError::SignatureUtf8("not base64".to_string()),
                ErrorCode::UpdateSignatureInvalid,
            ),
            (
                UpdateError::InvalidUpdaterFormat,
                ErrorCode::UpdateInstallFailed,
            ),
            (UpdateError::TempDirNotFound, ErrorCode::UpdateInstallFailed),
            (
                UpdateError::Network("connection reset".to_string()),
                ErrorCode::NetworkFailed,
            ),
            // A kind with no message of its own must still carry its technical text.
            (UpdateError::FormatDate, ErrorCode::Internal),
        ];

        for (error, expected) in cases {
            let detail = error.to_string();
            let mapped = CommandError::from(error);
            assert_eq!(mapped.code(), expected, "update failure \"{detail}\"");
            assert_eq!(mapped.to_string(), detail);
        }
    }

    #[cfg(windows)]
    #[test]
    fn trash_shell_error_picks_the_code() {
        use windows::Win32::Foundation::{E_ACCESSDENIED, E_FAIL};
        use windows::Win32::UI::Shell::{
            COPYENGINE_E_ACCESSDENIED_READONLY, COPYENGINE_E_DISK_FULL,
            COPYENGINE_E_PATH_NOT_FOUND_SRC, COPYENGINE_E_RECYCLE_BIN_NOT_FOUND,
            COPYENGINE_E_SHARING_VIOLATION_SRC, COPYENGINE_E_USER_CANCELLED,
        };

        let cases = [
            (
                COPYENGINE_E_ACCESSDENIED_READONLY,
                ErrorCode::FileAccessDenied,
            ),
            (COPYENGINE_E_PATH_NOT_FOUND_SRC, ErrorCode::FileNotFound),
            (COPYENGINE_E_DISK_FULL, ErrorCode::DiskFull),
            (E_ACCESSDENIED, ErrorCode::FileAccessDenied),
            (
                windows::core::HRESULT::from_win32(2),
                ErrorCode::FileNotFound,
            ),
            // No message of its own: the text `trash` built from the path and reason must carry
            // through.
            (COPYENGINE_E_SHARING_VIOLATION_SRC, ErrorCode::Internal),
            (COPYENGINE_E_RECYCLE_BIN_NOT_FOUND, ErrorCode::Internal),
            (COPYENGINE_E_USER_CANCELLED, ErrorCode::Internal),
            (E_FAIL, ErrorCode::Internal),
        ];

        for (code, expected) in cases {
            let error = trash::Error::Os {
                code: code.0,
                description: format!("windows error: C:\\photo.jpg ({:#010x})", code.0),
            };
            let detail = error.to_string();
            let mapped = CommandError::from(error);
            assert_eq!(mapped.code(), expected, "trash failure \"{detail}\"");
            assert_eq!(mapped.to_string(), detail);
        }
    }

    #[test]
    fn updater_network_failure_is_classified_by_its_cause() {
        // A request-build error is the only `reqwest::Error` obtainable without a network.
        let inner = reqwest::Client::new()
            .get("http://[")
            .build()
            .expect_err("an invalid address must be rejected");
        let outer = tauri_plugin_updater::Error::Reqwest(inner);
        let detail = outer.to_string();

        let mapped = CommandError::from(outer);

        assert_eq!(mapped.code(), ErrorCode::NetworkFailed);
        // The wrapper's text names the update step; the inner cause only says "invalid URL".
        assert_eq!(mapped.to_string(), detail);
    }

    #[test]
    fn command_error_from_serde_json_is_internal() {
        let json_err = serde_json::from_str::<String>("not valid json").unwrap_err();
        let err = CommandError::from(json_err);
        assert_eq!(err.code(), ErrorCode::Internal);
        assert!(!err.to_string().is_empty());
    }
}
