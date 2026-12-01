//! EXIF writes over metadata the file already carries.

use rinva_lib::commands::exif::{read_sync, set_exif};
use rinva_lib::file_edit::FileEdit;
use rinva_lib::models::{ExifWriteData, FieldEdit, GpsCoords};
use rinva_lib::xmp;

/// Camera packet: a caption and ISO duplicated from EXIF as an array.
const CAMERA_PACKET: &str = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:PixelXDimension="8">
<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Пристань</rdf:li></rdf:Alt></dc:title>
<exif:ISOSpeedRatings>
<rdf:Seq>
<rdf:li>100</rdf:li>
</rdf:Seq>
</exif:ISOSpeedRatings>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>"#;

/// Writing EXIF into a PNG strips the `exif:` fields from XMP. An array field nested in
/// `rdf:Seq` must go whole; leftover tags would make the packet unreadable and lose the caption.
#[tokio::test]
async fn exif_written_into_a_png_drops_an_array_field_from_its_xmp_whole() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("photo.png");
    image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    let path_text = path.to_string_lossy().to_string();
    xmp::write_packet(&FileEdit::begin(&path_text), Some(CAMERA_PACKET)).expect("write packet");

    set_exif(
        path_text.clone(),
        ExifWriteData {
            date_taken: Some("2024:01:15 10:30:00".to_string()),
            gps: FieldEdit::Keep,
        },
    )
    .await
    .expect("write exif");

    insta::assert_snapshot!(xmp::read_packet(&path_text).expect("read packet"));
}

fn located_jpeg(dir: &std::path::Path) -> String {
    let path = dir.join("photo.jpg");
    image::RgbImage::from_pixel(8, 8, image::Rgb([3, 4, 5]))
        .save(&path)
        .expect("write sample");
    path.to_string_lossy().to_string()
}

async fn set_gps(path: &str, gps: FieldEdit<GpsCoords>) {
    set_exif(
        path.to_string(),
        ExifWriteData {
            date_taken: None,
            gps,
        },
    )
    .await
    .expect("write exif");
}

fn coordinates(latitude: f64, altitude: Option<f64>) -> FieldEdit<GpsCoords> {
    FieldEdit::Set(GpsCoords {
        latitude,
        longitude: 20.0,
        altitude,
    })
}

#[tokio::test]
async fn removing_the_coordinates_clears_them_and_keeps_the_date() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = located_jpeg(dir.path());
    set_exif(
        path.clone(),
        ExifWriteData {
            date_taken: Some("2024:01:15 10:30:00".to_string()),
            gps: coordinates(10.0, Some(120.0)),
        },
    )
    .await
    .expect("write exif");

    set_gps(&path, FieldEdit::Remove).await;

    let exif = read_sync(&path).expect("exif stays readable");
    assert!(
        exif.gps.is_none(),
        "coordinates must be gone: {:?}",
        exif.gps
    );
    assert_eq!(exif.date_taken.as_deref(), Some("2024:01:15 10:30:00"));
}

#[tokio::test]
async fn coordinates_without_an_altitude_drop_the_stored_one() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = located_jpeg(dir.path());
    set_gps(&path, coordinates(10.0, Some(120.0))).await;

    set_gps(&path, coordinates(11.0, None)).await;

    let gps = read_sync(&path)
        .and_then(|exif| exif.gps)
        .expect("coordinates");
    assert!((gps.latitude - 11.0).abs() < 1e-6);
    assert_eq!(gps.altitude, None);
}
