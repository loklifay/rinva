//! EXIF writes over metadata the file already carries.

use rinva_lib::commands::exif::set_exif;
use rinva_lib::file_edit::FileEdit;
use rinva_lib::models::ExifWriteData;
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
            gps: None,
        },
    )
    .await
    .expect("write exif");

    insta::assert_snapshot!(xmp::read_packet(&path_text).expect("read packet"));
}
