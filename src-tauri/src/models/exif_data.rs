use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExifData {
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub date_taken: Option<String>,
    pub exposure_time: Option<String>,
    pub f_number: Option<String>,
    pub iso: Option<u32>,
    pub focal_length: Option<String>,
    pub flash: Option<String>,
    pub orientation: Option<u32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub software: Option<String>,
    pub artist: Option<String>,
    pub copyright: Option<String>,
    pub description: Option<String>,
    pub gps: Option<GpsCoords>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpsCoords {
    pub latitude: f64,
    pub longitude: f64,
    pub altitude: Option<f64>,
}

/// Fields the EXIF editor can change. Description, author and copyright are absent: XMP is their
/// source ([`crate::metadata`]) and EXIF only mirrors them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExifWriteData {
    /// Date in EXIF notation. Removal takes every tag and XMP property the date is read from, so
    /// `DateTime` does not show through ([`crate::date_taken::remove_exif_tags`]).
    #[serde(default)]
    pub date_taken: FieldEdit<String>,
    /// Setting coordinates without an altitude removes the stored altitude.
    #[serde(default)]
    pub gps: FieldEdit<GpsCoords>,
}

/// Change to one field. A field missing from the message is kept.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", content = "value", rename_all = "camelCase")]
pub enum FieldEdit<T> {
    #[default]
    Keep,
    Set(T),
    Remove,
}

/// Width and height of the frame as displayed, after EXIF orientation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BasicExifInfo {
    pub camera: Option<String>,
    pub date: Option<String>,
    /// `None` when the size cannot be read without decoding the frame.
    pub dimensions: Option<FrameSize>,
    pub iso: Option<u32>,
    pub exposure: Option<String>,
    pub aperture: Option<String>,
    pub focal_length: Option<String>,
    pub gps: Option<GpsCoords>,
}
