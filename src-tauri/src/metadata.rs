//! Descriptive metadata: title, description, author, keywords and everything else used to caption
//! a photo for a catalog.
//!
//! One field lives in three places in a file: EXIF, IPTC IIM and XMP. Reading takes the first
//! found in the order XMP, IIM, EXIF. Writing goes to XMP, as in Lightroom, Bridge and digiKam;
//! the other places only mirror it:
//!
//! - Description, author and copyright are mirrored to EXIF, since Windows Explorer columns read
//!   tags, not XMP.
//! - An existing IIM is reconciled with XMP per MWG: both get all visible captions, and the MD5 of
//!   the new block goes into resource `0x0425` and `photoshop:LegacyIPTCDigest`. While the digest
//!   matches the block, IIM is ignored on read; on a mismatch another program edited the block and
//!   it becomes a fallback source again. A file without IIM does not get one.
//!
//! Only fields that differ from what was read are written, so editing the title does not rewrite
//! an EXIF description and a batch edit does not spread one value over files that differ.

use crate::commands::exif::StagedExif;
use crate::error::CommandResult;
use crate::file_edit::FileEdit;
use crate::iptc::{self, field};
use crate::utils::ext_of;
use crate::xmp::{self, Property, Value};
use serde::{Deserialize, Serialize};

const DC: &str = "http://purl.org/dc/elements/1.1/";
const PHOTOSHOP: &str = "http://ns.adobe.com/photoshop/1.0/";

const TITLE: Property = Property {
    qname: "dc:title",
    namespace: DC,
};
const DESCRIPTION: Property = Property {
    qname: "dc:description",
    namespace: DC,
};
const CREATOR: Property = Property {
    qname: "dc:creator",
    namespace: DC,
};
const SUBJECT: Property = Property {
    qname: "dc:subject",
    namespace: DC,
};
const RIGHTS: Property = Property {
    qname: "dc:rights",
    namespace: DC,
};
const HEADLINE: Property = Property {
    qname: "photoshop:Headline",
    namespace: PHOTOSHOP,
};
const CITY: Property = Property {
    qname: "photoshop:City",
    namespace: PHOTOSHOP,
};
const STATE: Property = Property {
    qname: "photoshop:State",
    namespace: PHOTOSHOP,
};
const COUNTRY: Property = Property {
    qname: "photoshop:Country",
    namespace: PHOTOSHOP,
};
const CREDIT: Property = Property {
    qname: "photoshop:Credit",
    namespace: PHOTOSHOP,
};
const SOURCE: Property = Property {
    qname: "photoshop:Source",
    namespace: PHOTOSHOP,
};
const INSTRUCTIONS: Property = Property {
    qname: "photoshop:Instructions",
    namespace: PHOTOSHOP,
};

/// Photo captions. An empty string and an empty list both mean "no field"; the file cannot tell
/// "unset" from "set empty".
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    /// Title (`dc:title`, IIM 2:05).
    pub title: String,
    /// Description (`dc:description`, IIM 2:120, EXIF `ImageDescription`).
    pub description: String,
    /// Authors in order (`dc:creator`, IIM 2:80, EXIF `Artist`).
    pub creators: Vec<String>,
    /// Keywords (`dc:subject`, IIM 2:25).
    pub keywords: Vec<String>,
    /// Usage terms (`dc:rights`, IIM 2:116, EXIF `Copyright`).
    pub copyright: String,
    /// Headline (`photoshop:Headline`, IIM 2:105).
    pub headline: String,
    /// Editorial instructions (`photoshop:Instructions`, IIM 2:40).
    pub instructions: String,
    /// City (`photoshop:City`, IIM 2:90).
    pub city: String,
    /// Province or state (`photoshop:State`, IIM 2:95).
    pub state: String,
    /// Country (`photoshop:Country`, IIM 2:101).
    pub country: String,
    /// Credit line (`photoshop:Credit`, IIM 2:110).
    pub credit: String,
    /// Original source (`photoshop:Source`, IIM 2:115).
    pub source: String,
}

impl Metadata {
    /// Normalizes frontend input to what goes into the file: trims whitespace and drops empty list
    /// items.
    fn sanitized(&self) -> Metadata {
        let text = |value: &str| value.trim().to_string();
        let list = |values: &[String]| {
            values
                .iter()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .collect()
        };
        Metadata {
            title: text(&self.title),
            description: text(&self.description),
            creators: list(&self.creators),
            keywords: list(&self.keywords),
            copyright: text(&self.copyright),
            headline: text(&self.headline),
            instructions: text(&self.instructions),
            city: text(&self.city),
            state: text(&self.state),
            country: text(&self.country),
            credit: text(&self.credit),
            source: text(&self.source),
        }
    }

    /// Property values to write; `None` removes the property from the packet.
    fn edits(&self) -> Vec<(Property, Option<Value>)> {
        let lang_alt = |value: &str| (!value.is_empty()).then(|| Value::LangAlt(value.to_string()));
        let simple = |value: &str| (!value.is_empty()).then(|| Value::Simple(value.to_string()));

        vec![
            (TITLE, lang_alt(&self.title)),
            (DESCRIPTION, lang_alt(&self.description)),
            (RIGHTS, lang_alt(&self.copyright)),
            (
                CREATOR,
                (!self.creators.is_empty()).then(|| Value::Seq(self.creators.clone())),
            ),
            (
                SUBJECT,
                (!self.keywords.is_empty()).then(|| Value::Bag(self.keywords.clone())),
            ),
            (HEADLINE, simple(&self.headline)),
            (INSTRUCTIONS, simple(&self.instructions)),
            (CITY, simple(&self.city)),
            (STATE, simple(&self.state)),
            (COUNTRY, simple(&self.country)),
            (CREDIT, simple(&self.credit)),
            (SOURCE, simple(&self.source)),
        ]
    }

    /// Values of the IIM fields the application manages; an empty list removes the field.
    fn iim_values(&self) -> Vec<(u8, Vec<String>)> {
        let one = |value: &str| {
            if value.is_empty() {
                Vec::new()
            } else {
                vec![value.to_string()]
            }
        };
        vec![
            (field::TITLE, one(&self.title)),
            (field::DESCRIPTION, one(&self.description)),
            (field::COPYRIGHT, one(&self.copyright)),
            (field::CREATOR, self.creators.clone()),
            (field::KEYWORDS, self.keywords.clone()),
            (field::HEADLINE, one(&self.headline)),
            (field::INSTRUCTIONS, one(&self.instructions)),
            (field::CITY, one(&self.city)),
            (field::STATE, one(&self.state)),
            (field::COUNTRY, one(&self.country)),
            (field::CREDIT, one(&self.credit)),
            (field::SOURCE, one(&self.source)),
        ]
    }
}

/// Captions cameras put into every frame's description. Compared as the whole string,
/// case-insensitively and ignoring surrounding spaces.
const CAMERA_PLACEHOLDERS: [&str; 9] = [
    "OLYMPUS DIGITAL CAMERA",
    "SONY DSC",
    "KONICA MINOLTA DIGITAL CAMERA",
    "MINOLTA DIGITAL CAMERA",
    "SAMSUNG DIGITAL CAMERA",
    "KODAK DIGITAL STILL CAMERA",
    "DIGITAL CAMERA",
    "EXIF_JPEG_PICTURE",
    "BINARY COMMENT",
];

/// A description that describes nothing: empty or a camera placeholder. It reads as no
/// description but stays in the file until the user saves their own.
fn is_placeholder_caption(text: &str) -> bool {
    let text = text.trim();
    text.is_empty()
        || CAMERA_PLACEHOLDERS
            .iter()
            .any(|placeholder| text.eq_ignore_ascii_case(placeholder))
}

/// The description if it is not a placeholder.
fn caption(text: Option<&str>) -> Option<&str> {
    text.filter(|text| !is_placeholder_caption(text))
}

/// Captions of a file from all three sources.
pub fn read(path: &str) -> Metadata {
    Sources::read(path).metadata(path)
}

/// `packet` of the file at `path` with the captions only its IIM holds, for a pixel rewrite that
/// writes no IIM. EXIF fallbacks are left out: the rewrite carries EXIF itself.
pub(crate) fn with_iim_captions(path: &str, packet: Option<String>) -> Option<String> {
    let sources = Sources {
        packet: packet.as_deref().map(xmp::parse),
        iim: iptc::read(path),
    };
    if sources.iim.is_empty() || sources.reconciled() {
        return packet;
    }
    let shown = resolve(sources.packet.as_ref(), &sources.iim, &ExifFallback(None));
    let edits: Vec<(Property, Option<Value>)> = sources
        .packet_view()
        .edits()
        .into_iter()
        .zip(shown.edits())
        .filter(|((_, before), (_, after))| before != after)
        .map(|(_, after)| after)
        .collect();
    if edits.is_empty() {
        return packet;
    }
    match xmp::patched_packet(packet.as_deref(), &edits) {
        Ok(patched) => patched,
        Err(error) => {
            tracing::warn!("IIM captions of {path} not carried: {error}");
            packet
        }
    }
}

/// XMP packet and IIM records of a file, not yet merged into captions.
struct Sources {
    packet: Option<xmp::Properties>,
    iim: iptc::Iptc,
}

impl Sources {
    fn read(path: &str) -> Self {
        Self {
            packet: xmp::read_packet(path).map(|packet| xmp::parse(&packet)),
            iim: iptc::read(path),
        }
    }

    /// Captions as the user sees them. If the packet's digest matches the IIM block, the packet
    /// absorbed that IIM, so a field missing from it was cleared and must not return from IIM.
    fn metadata(&self, path: &str) -> Metadata {
        if self.reconciled() {
            self.xmp_view(path)
        } else {
            self.resolved(path, &self.iim)
        }
    }

    fn reconciled(&self) -> bool {
        self.iim.digest().is_some_and(|digest| {
            self.packet
                .as_ref()
                .and_then(|packet| packet.text(LEGACY_IPTC_DIGEST))
                .is_some_and(|stored| stored.eq_ignore_ascii_case(&hex(&digest)))
        })
    }

    /// Captions without IIM, which is what the packet says once IIM stops contributing.
    fn xmp_view(&self, path: &str) -> Metadata {
        self.resolved(path, &iptc::Iptc::default())
    }

    /// Captions from the packet alone, without IIM and EXIF.
    fn packet_view(&self) -> Metadata {
        resolve(
            self.packet.as_ref(),
            &iptc::Iptc::default(),
            &ExifFallback(None),
        )
    }

    fn resolved(&self, path: &str, iim: &iptc::Iptc) -> Metadata {
        let exif = ExifFallback::new(path, self.packet.as_ref(), iim);
        resolve(self.packet.as_ref(), iim, &exif)
    }
}

/// `photoshop:LegacyIPTCDigest`: MD5 of the IIM block the packet is reconciled with.
const LEGACY_IPTC_DIGEST: Property = Property {
    qname: "photoshop:LegacyIPTCDigest",
    namespace: PHOTOSHOP,
};

/// Digest in uppercase hexadecimal, as Photoshop writes it.
fn hex(digest: &[u8; 16]) -> String {
    digest.iter().map(|byte| format!("{byte:02X}")).collect()
}

fn resolve(packet: Option<&xmp::Properties>, iim: &iptc::Iptc, exif: &ExifFallback) -> Metadata {
    // Trimmed because IIM pads values to even length and some programs append a newline.
    let text = |property: Property, iim_field: u8, from_exif: Option<&str>| {
        packet
            .as_ref()
            .and_then(|packet| packet.text(property))
            .or_else(|| iim.text(iim_field))
            .or(from_exif)
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let list = |property: Property, iim_field: u8| {
        let from_xmp = packet.as_ref().map(|packet| packet.list(property));
        let values = match from_xmp {
            Some(values) if !values.is_empty() => values,
            _ => iim.list(iim_field),
        };
        values
            .iter()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
    };

    let description = caption(packet.as_ref().and_then(|packet| packet.text(DESCRIPTION)))
        .or_else(|| caption(iim.text(field::DESCRIPTION)))
        .or(caption(exif.description()))
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut creators = list(CREATOR, field::CREATOR);
    if creators.is_empty()
        && let Some(artist) = exif.artist()
    {
        creators.push(artist.to_string());
    }

    Metadata {
        title: text(TITLE, field::TITLE, None),
        description,
        creators,
        keywords: list(SUBJECT, field::KEYWORDS),
        copyright: text(RIGHTS, field::COPYRIGHT, exif.copyright()),
        headline: text(HEADLINE, field::HEADLINE, None),
        instructions: text(INSTRUCTIONS, field::INSTRUCTIONS, None),
        city: text(CITY, field::CITY, None),
        state: text(STATE, field::STATE, None),
        country: text(COUNTRY, field::COUNTRY, None),
        credit: text(CREDIT, field::CREDIT, None),
        source: text(SOURCE, field::SOURCE, None),
    }
}

/// Description, author and copyright from EXIF, the last caption source. EXIF is parsed once and
/// only if XMP and IIM leave one of these fields uncovered, since parsing costs a file open.
struct ExifFallback(Option<crate::models::ExifData>);

impl ExifFallback {
    fn new(path: &str, packet: Option<&xmp::Properties>, iim: &iptc::Iptc) -> Self {
        let covered = |property: Property, iim_field: u8| {
            packet.is_some_and(|packet| packet.text(property).is_some())
                || iim.text(iim_field).is_some()
        };
        let description_covered = caption(packet.and_then(|packet| packet.text(DESCRIPTION)))
            .is_some()
            || caption(iim.text(field::DESCRIPTION)).is_some();
        let needed = !description_covered
            || !covered(CREATOR, field::CREATOR)
            || !covered(RIGHTS, field::COPYRIGHT);

        Self(
            needed
                .then(|| crate::commands::exif::read_sync(path))
                .flatten(),
        )
    }

    fn description(&self) -> Option<&str> {
        self.0.as_ref()?.description.as_deref()
    }

    fn artist(&self) -> Option<&str> {
        self.0.as_ref()?.artist.as_deref()
    }

    fn copyright(&self) -> Option<&str> {
        self.0.as_ref()?.copyright.as_deref()
    }
}

/// Writes the captions. Empty fields remove the entry. The EXIF mirror is staged before the packet
/// because `little_exif` expects EXIF in the first `APP1` segment, and both land in one publish.
pub fn write(path: &str, metadata: &Metadata) -> CommandResult<()> {
    rewrite(path, |_| metadata.clone())
}

/// Applies a patch to a file's captions; fields it does not touch stay as they were.
pub fn update(path: &str, patch: &MetadataPatch) -> CommandResult<()> {
    rewrite(path, |current| patch.apply(current))
}

/// Recomputes the captions with `next`. The file edit spans read to write, and normalization runs
/// here after `next` so full replacement and patch cannot diverge.
fn rewrite(path: &str, next: impl FnOnce(&Metadata) -> Metadata) -> CommandResult<()> {
    let edit = FileEdit::begin(path);
    let sources = Sources::read(path);
    let current = sources.metadata(path);
    write_changes(&edit, &sources, &current, &next(&current).sanitized())
}

/// Leaves the file untouched when nothing changed. With IIM present, XMP and IIM both get all the
/// values, so a matching digest cannot hide IIM-only fields. A block that cannot be rebuilt (see
/// [`iptc::Iptc::rewrite`]) stays and the packet gets its digest.
fn write_changes(
    edit: &FileEdit,
    sources: &Sources,
    current: &Metadata,
    next: &Metadata,
) -> CommandResult<()> {
    if current == next {
        return Ok(());
    }
    let path = edit.path();
    let baseline = match sources.iim.digest() {
        Some(_) => sources.xmp_view(path),
        None => current.clone(),
    };
    let rewrite = sources
        .iim
        .rewrite(&packet_after(&baseline, next, &sources.packet_view()).iim_values());
    if rewrite.is_none() && sources.iim.digest().is_some() {
        tracing::warn!("IIM {path} cannot be rebuilt: captions were written to XMP only");
    }
    let digest = rewrite
        .as_ref()
        .map(iptc::Rewrite::digest)
        .or(sources.iim.digest());

    let mut edits: Vec<(Property, Option<Value>)> = baseline
        .edits()
        .into_iter()
        .zip(next.edits())
        .filter(|((_, before), (_, after))| before != after)
        .map(|(_, after)| after)
        .collect();
    if let Some(digest) = digest {
        edits.push((LEGACY_IPTC_DIGEST, Some(Value::Simple(hex(&digest)))));
    }
    match (exif_mirror(edit, current, next), rewrite) {
        (Some(mirror), rewrite) => mirror.publish_with_xmp(edit, move |_| edits, rewrite.as_ref()),
        (None, Some(rewrite)) => {
            xmp::update_jpeg_with(edit, &edits, |jpeg, out| rewrite.write(jpeg, out))
        }
        (None, None) => xmp::update(edit, &edits),
    }
}

/// Captions the packet will hold after the write: changed fields from `next`, the rest from the
/// packet itself, so the EXIF fallback for description, author and copyright does not leak in.
fn packet_after(baseline: &Metadata, next: &Metadata, packet: &Metadata) -> Metadata {
    let mut after = next.clone();
    if baseline.description == next.description {
        after.description = packet.description.clone();
    }
    if baseline.creators == next.creators {
        after.creators = packet.creators.clone();
    }
    if baseline.copyright == next.copyright {
        after.copyright = packet.copyright.clone();
    }
    after
}

/// Caption patch for one file or a batch, `None` leaves a field untouched.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetadataPatch {
    pub title: Option<String>,
    pub description: Option<String>,
    pub creators: Option<ListEdit>,
    pub keywords: Option<ListEdit>,
    pub copyright: Option<String>,
    pub headline: Option<String>,
    pub instructions: Option<String>,
    pub city: Option<String>,
    pub state: Option<String>,
    pub country: Option<String>,
    pub credit: Option<String>,
    pub source: Option<String>,
}

/// Edit of a list that may differ between the files of a batch. Values named in neither `add` nor
/// `remove` stay in each file as they were.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListEdit {
    /// Must be in every file; missing ones are appended.
    pub add: Vec<String>,
    /// Must be in no file.
    pub remove: Vec<String>,
}

impl ListEdit {
    fn apply(&self, current: &[String]) -> Vec<String> {
        let mut next: Vec<String> = current
            .iter()
            .filter(|value| !self.remove.contains(value))
            .cloned()
            .collect();
        for value in &self.add {
            if !next.contains(value) {
                next.push(value.clone());
            }
        }
        next
    }
}

impl MetadataPatch {
    pub fn apply(&self, current: &Metadata) -> Metadata {
        let text = |patch: &Option<String>, current: &str| {
            patch.clone().unwrap_or_else(|| current.to_string())
        };
        let list = |patch: &Option<ListEdit>, current: &[String]| {
            patch
                .as_ref()
                .map_or_else(|| current.to_vec(), |edit| edit.apply(current))
        };
        Metadata {
            title: text(&self.title, &current.title),
            description: text(&self.description, &current.description),
            creators: list(&self.creators, &current.creators),
            keywords: list(&self.keywords, &current.keywords),
            copyright: text(&self.copyright, &current.copyright),
            headline: text(&self.headline, &current.headline),
            instructions: text(&self.instructions, &current.instructions),
            city: text(&self.city, &current.city),
            state: text(&self.state, &current.state),
            country: text(&self.country, &current.country),
            credit: text(&self.credit, &current.credit),
            source: text(&self.source, &current.source),
        }
    }
}

/// A JPEG copy with the captions in the tags Explorer reads. Without it only the Explorer
/// columns lag, and the captions go to XMP alone.
fn exif_mirror(edit: &FileEdit, current: &Metadata, metadata: &Metadata) -> Option<StagedExif> {
    use little_exif::exif_tag::ExifTag;

    let path = edit.path();
    let mut tags = Vec::new();
    if current.description != metadata.description {
        tags.push(ExifTag::ImageDescription(metadata.description.clone()));
    }
    if current.creators != metadata.creators {
        tags.push(ExifTag::Artist(metadata.creators.join("; ")));
    }
    if current.copyright != metadata.copyright {
        tags.push(ExifTag::Copyright(metadata.copyright.clone()));
    }
    // Explorer does not index these columns for other containers.
    if tags.is_empty() || !matches!(ext_of(path).as_str(), "jpg" | "jpeg") {
        return None;
    }

    let file_path = std::path::Path::new(path);

    // Creating EXIF for three empty tags is pointless.
    let nothing_to_mirror = metadata.description.is_empty()
        && metadata.creators.is_empty()
        && metadata.copyright.is_empty();
    if nothing_to_mirror && crate::commands::exif::read_sync(path).is_none() {
        return None;
    }
    let Ok(mut exif) = crate::commands::exif::open_for_write(file_path) else {
        // Writing from scratch would erase tags that failed to parse.
        tracing::warn!("captions not mirrored into EXIF {path}: metadata is unreadable");
        return None;
    };

    // A removed caption is written as an empty string because `little_exif` cannot remove a tag.
    for tag in tags {
        exif.set_tag(tag);
    }

    StagedExif::new(&mut exif, edit)
        .inspect_err(|error| tracing::warn!("captions not mirrored into EXIF {path}: {error}"))
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageBuffer, Rgba};
    use std::path::Path;

    fn sample(dir: &Path, name: &str) -> String {
        let path = dir.join(name);
        DynamicImage::ImageRgba8(ImageBuffer::from_pixel(8, 8, Rgba([10u8, 20, 30, 255])))
            .save(&path)
            .expect("write sample");
        path.to_string_lossy().to_string()
    }

    /// Sets tags bypassing the application, as another program would.
    fn set_exif_tags(path: &str, tags: &[little_exif::exif_tag::ExifTag]) {
        let file_path = Path::new(path);
        let mut exif =
            crate::commands::exif::open_for_write(file_path).expect("open exif for write");
        for tag in tags {
            exif.set_tag(tag.clone());
        }
        exif.write_to_file(file_path).expect("write exif");
    }

    fn filled() -> Metadata {
        Metadata {
            title: "Закат над морем".into(),
            description: "Тот самый вечер".into(),
            creators: vec!["Иванова".into(), "Петров".into()],
            keywords: vec!["море".into(), "закат".into()],
            copyright: "© 2026".into(),
            headline: "Рубрика".into(),
            instructions: "Не кадрировать".into(),
            city: "Сочи".into(),
            state: "Краснодарский край".into(),
            country: "Россия".into(),
            credit: "Фотохроника".into(),
            source: "Архив".into(),
        }
    }

    #[test]
    fn jpeg_keeps_metadata_in_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &filled()).expect("write metadata");

        assert_eq!(read(&path), filled());
        let decoded = image::open(&path).expect("decode after write");
        assert_eq!(decoded.to_rgba8().get_pixel(0, 0).0[3], 255);
    }

    #[test]
    fn png_keeps_metadata_in_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "shot.png");

        write(&path, &filled()).expect("write metadata");

        assert_eq!(read(&path), filled());
        let decoded = image::open(&path).expect("decode after write");
        assert_eq!(decoded.to_rgba8().get_pixel(0, 0).0, [10, 20, 30, 255]);
    }

    #[test]
    fn other_formats_get_a_sidecar_and_keep_the_original() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("capture.nef");
        std::fs::write(&path, b"raw bytes as they are").expect("write raw");
        let path = path.to_string_lossy().to_string();

        write(&path, &filled()).expect("write metadata");

        assert_eq!(read(&path), filled());
        assert_eq!(
            std::fs::read(&path).expect("read raw"),
            b"raw bytes as they are",
            "the original must stay byte for byte identical"
        );
    }

    #[test]
    fn clearing_metadata_does_not_create_exif_out_of_nothing() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let before = std::fs::read(&path).expect("read sample");

        write(&path, &Metadata::default()).expect("clear metadata");

        assert_eq!(
            std::fs::read(&path).expect("read after"),
            before,
            "removing nonexistent captions must not touch the file"
        );
    }

    #[test]
    fn clearing_metadata_removes_the_packet() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &filled()).expect("write metadata");
        write(&path, &Metadata::default()).expect("clear metadata");

        assert_eq!(read(&path), Metadata::default());
    }

    #[test]
    fn metadata_and_marks_share_a_packet_without_erasing_each_other() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let marks = crate::marks::Marks {
            rating: 4,
            label: Some("Green".into()),
        };

        crate::marks::write(&path, &marks).expect("write marks");
        write(&path, &filled()).expect("write metadata");

        assert_eq!(crate::marks::read(&path), marks);
        assert_eq!(read(&path), filled());
    }

    #[test]
    fn clearing_metadata_keeps_the_rating_in_the_same_packet() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let marks = crate::marks::Marks {
            rating: 3,
            label: None,
        };
        crate::marks::write(&path, &marks).expect("write marks");
        write(&path, &filled()).expect("write metadata");

        write(&path, &Metadata::default()).expect("clear metadata");

        assert_eq!(read(&path), Metadata::default());
        assert_eq!(crate::marks::read(&path), marks);
    }

    #[test]
    fn clearing_the_rating_keeps_the_captions() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        crate::marks::write(
            &path,
            &crate::marks::Marks {
                rating: 3,
                label: None,
            },
        )
        .expect("write marks");
        write(&path, &filled()).expect("write metadata");

        crate::marks::write(&path, &crate::marks::Marks::default()).expect("clear marks");

        assert_eq!(crate::marks::read(&path), crate::marks::Marks::default());
        assert_eq!(read(&path), filled());
    }

    #[test]
    fn surrounding_whitespace_is_trimmed_on_write() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(
            &path,
            &Metadata {
                title: "  Заголовок \n".into(),
                keywords: vec!["  море  ".into(), "   ".into()],
                ..Metadata::default()
            },
        )
        .expect("write metadata");

        let stored = read(&path);
        assert_eq!(stored.title, "Заголовок");
        assert_eq!(stored.keywords, ["море"]);
    }

    #[test]
    fn xmp_wins_over_iptc_and_exif() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        // The description goes to XMP and the EXIF mirror; EXIF is then edited bypassing XMP.
        write(
            &path,
            &Metadata {
                description: "Из XMP".into(),
                ..Metadata::default()
            },
        )
        .expect("write metadata");
        set_exif_tags(
            &path,
            &[little_exif::exif_tag::ExifTag::ImageDescription(
                "Из EXIF".into(),
            )],
        );

        assert_eq!(read(&path).description, "Из XMP");
    }

    #[test]
    fn exif_is_used_when_xmp_says_nothing() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        set_exif_tags(
            &path,
            &[
                little_exif::exif_tag::ExifTag::ImageDescription("Подпись камеры".into()),
                little_exif::exif_tag::ExifTag::Artist("Фотограф".into()),
                little_exif::exif_tag::ExifTag::Copyright("© Архив".into()),
            ],
        );

        let stored = read(&path);

        assert_eq!(stored.description, "Подпись камеры");
        assert_eq!(stored.creators, ["Фотограф"]);
        assert_eq!(stored.copyright, "© Архив");
    }

    #[test]
    fn captions_are_mirrored_into_the_tags_explorer_reads() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(
            &path,
            &Metadata {
                description: "Тот самый вечер".into(),
                creators: vec!["Иванова".into(), "Петров".into()],
                copyright: "© 2026".into(),
                ..Metadata::default()
            },
        )
        .expect("write metadata");

        let exif = crate::commands::exif::read_sync(&path).expect("EXIF must appear");
        assert_eq!(exif.description.as_deref(), Some("Тот самый вечер"));
        // The tag holds one string, so authors are joined with a semicolon.
        assert_eq!(exif.artist.as_deref(), Some("Иванова; Петров"));
        assert_eq!(exif.copyright.as_deref(), Some("© 2026"));
    }

    /// A standard XMP segment that is not UTF-8 makes the packet unsafe to edit, so the XMP half
    /// of the write fails after the EXIF mirror is staged.
    #[test]
    fn a_failed_xmp_caption_write_leaves_the_exif_mirror_unchanged() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        set_exif_tags(
            &path,
            &[little_exif::exif_tag::ExifTag::ImageDescription(
                "Пристань".into(),
            )],
        );
        let bytes = std::fs::read(&path).expect("read jpeg");
        let exif_end = crate::jpeg_segments::in_memory(&bytes)
            .find(|(marker, _)| *marker == 0xE1)
            .map(|(_, segment)| segment.end)
            .expect("EXIF segment");
        let payload = b"http://ns.adobe.com/xap/1.0/\0\xFF\xFE";
        let mut segment = vec![0xFF, 0xE1];
        segment.extend_from_slice(&(payload.len() as u16 + 2).to_be_bytes());
        segment.extend_from_slice(payload);
        let mut unreadable = bytes.clone();
        unreadable.splice(exif_end..exif_end, segment);
        std::fs::write(&path, &unreadable).expect("write unreadable packet");

        let written = write(
            &path,
            &Metadata {
                description: "Закат".into(),
                ..Metadata::default()
            },
        );

        assert!(written.is_err(), "the packet cannot be edited");
        assert!(
            std::fs::read(&path).expect("read jpeg") == unreadable,
            "the file must stay byte for byte as it was"
        );
        assert_eq!(
            std::fs::read_dir(dir.path()).expect("list dir").count(),
            1,
            "the staged copy must be removed"
        );
        let exif = crate::commands::exif::read_sync(&path).expect("EXIF is present");
        assert_eq!(exif.description.as_deref(), Some("Пристань"));
    }

    #[test]
    fn clearing_captions_clears_the_mirrored_tags() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        write(
            &path,
            &Metadata {
                description: "Было".into(),
                ..Metadata::default()
            },
        )
        .expect("write metadata");

        write(&path, &Metadata::default()).expect("clear metadata");

        let exif = crate::commands::exif::read_sync(&path).expect("EXIF is present");
        assert_eq!(
            exif.description, None,
            "the caption must disappear from the tag"
        );
    }

    /// Another program cleared the keywords in XMP and left IIM untouched.
    #[test]
    fn an_empty_xmp_list_falls_back_to_the_other_sources() {
        use crate::iptc::fixtures::{app13, iim, jpeg_with_segment, resource};

        let dir = tempfile::tempdir().expect("create tempdir");
        // Latin letters only: IIM without a declared encoding reads as Latin-1.
        let block = iim(&[
            (2, crate::iptc::field::KEYWORDS, b"sea"),
            (2, crate::iptc::field::KEYWORDS, b"sunset"),
        ]);
        let path = jpeg_with_segment(dir.path(), "legacy.jpg", &app13(&resource(0x0404, &block)));

        let packet = "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Заголовок</rdf:li></rdf:Alt></dc:title>\
<dc:subject><rdf:Bag/></dc:subject>\
</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>";
        crate::xmp::write_packet(&FileEdit::begin(&path), Some(packet)).expect("write packet");

        let stored = read(&path);

        assert_eq!(stored.title, "Заголовок");
        assert_eq!(
            stored.keywords,
            ["sea", "sunset"],
            "an empty list in XMP must not shadow IIM records"
        );
    }

    #[test]
    fn the_first_edit_over_a_sidecar_keeps_its_other_captions() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        let sidecar = dir.path().join("photo.xmp");
        std::fs::write(
            &sidecar,
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\
<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">Закат</rdf:li></rdf:Alt></dc:title>\
<dc:subject><rdf:Bag><rdf:li>море</rdf:li><rdf:li>вечер</rdf:li></rdf:Bag></dc:subject>\
</rdf:Description></rdf:RDF></x:xmpmeta>",
        )
        .expect("write sidecar");
        let sidecar_before = std::fs::read(&sidecar).expect("read sidecar");

        update(
            &path,
            &MetadataPatch {
                city: Some("Сочи".into()),
                ..MetadataPatch::default()
            },
        )
        .expect("update city");

        let stored = read(&path);
        assert_eq!(stored.title, "Закат");
        assert_eq!(stored.keywords, ["море", "вечер"]);
        assert_eq!(stored.city, "Сочи");
        assert_eq!(
            std::fs::read(&sidecar).expect("read sidecar"),
            sidecar_before
        );
    }

    /// JPEG with captions in IIM only.
    fn jpeg_with_iim(dir: &Path, name: &str, title: &[u8]) -> String {
        use crate::iptc::fixtures::{app13, iim, jpeg_with_segment, resource};

        let block = iim(&[
            (2, crate::iptc::field::TITLE, title),
            (2, crate::iptc::field::KEYWORDS, b"sea"),
            (2, crate::iptc::field::KEYWORDS, b"sunset"),
        ]);
        jpeg_with_segment(dir, name, &app13(&resource(0x0404, &block)))
    }

    #[test]
    fn a_caption_cleared_over_iim_stays_cleared() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = jpeg_with_iim(dir.path(), "stock.jpg", b"Sunset");
        assert_eq!(read(&path).title, "Sunset");

        update(
            &path,
            &MetadataPatch {
                title: Some(String::new()),
                ..MetadataPatch::default()
            },
        )
        .expect("clear title");

        let stored = read(&path);
        assert_eq!(
            stored.title, "",
            "a cleared title must not come back from IIM"
        );
        assert_eq!(stored.keywords, ["sea", "sunset"]);
    }

    #[test]
    fn a_caption_cleared_over_iim_is_removed_from_iim_too() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = jpeg_with_iim(dir.path(), "stock.jpg", b"Sunset");

        update(
            &path,
            &MetadataPatch {
                title: Some(String::new()),
                ..MetadataPatch::default()
            },
        )
        .expect("clear title");

        let iim = iptc::read(&path);
        assert_eq!(iim.text(field::TITLE), None);
        assert_eq!(iim.list(field::KEYWORDS), ["sea", "sunset"]);
        let packet = xmp::parse(&xmp::read_packet(&path).expect("packet after the write"));
        assert_eq!(
            packet.text(LEGACY_IPTC_DIGEST),
            iim.digest().map(|digest| hex(&digest)).as_deref()
        );
    }

    #[test]
    fn a_caption_written_into_iim_keeps_the_compressed_data_intact() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = jpeg_with_iim(dir.path(), "stock.jpg", b"Sunset");
        let scan = |bytes: &[u8]| {
            let start = bytes
                .windows(2)
                .position(|pair| pair == [0xFF, 0xDA])
                .expect("start of scan");
            bytes[start..].to_vec()
        };
        let before = scan(&std::fs::read(&path).expect("read jpeg"));

        update(
            &path,
            &MetadataPatch {
                title: Some("Harbour".into()),
                ..MetadataPatch::default()
            },
        )
        .expect("update title");

        assert_eq!(iptc::read(&path).text(field::TITLE), Some("Harbour"));
        assert_eq!(scan(&std::fs::read(&path).expect("read jpeg")), before);
    }

    #[test]
    fn edited_captions_reach_iim_one_record_per_keyword() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = jpeg_with_iim(dir.path(), "stock.jpg", b"Sunset");

        update(
            &path,
            &MetadataPatch {
                description: Some("Тот самый вечер".into()),
                keywords: Some(ListEdit {
                    add: vec!["вечер".into()],
                    remove: vec!["sea".into()],
                }),
                ..MetadataPatch::default()
            },
        )
        .expect("update captions");

        let iim = iptc::read(&path);
        assert_eq!(iim.list(field::KEYWORDS), ["sunset", "вечер"]);
        assert_eq!(iim.text(field::DESCRIPTION), Some("Тот самый вечер"));
        assert_eq!(iim.text(field::TITLE), Some("Sunset"));
        assert_eq!(read(&path).keywords, ["sunset", "вечер"]);
    }

    #[test]
    fn captions_do_not_create_iim_in_a_file_without_it() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");

        write(&path, &filled()).expect("write metadata");

        let bytes = std::fs::read(&path).expect("read after");
        assert!(!bytes.windows(14).any(|window| window == b"Photoshop 3.0\0"));
    }

    #[test]
    fn iim_changed_after_our_write_shows_through_again() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let ours = jpeg_with_iim(dir.path(), "ours.jpg", b"Sunset");
        update(
            &ours,
            &MetadataPatch {
                title: Some(String::new()),
                ..MetadataPatch::default()
            },
        )
        .expect("clear title");
        let packet = xmp::read_packet(&ours).expect("packet after the write");

        // The same packet over a different IIM block: another program edited only IIM.
        let foreign = jpeg_with_iim(dir.path(), "foreign.jpg", b"Harbour");
        xmp::write_packet(&FileEdit::begin(&foreign), Some(&packet)).expect("write packet");

        assert_eq!(read(&foreign).title, "Harbour");
    }

    #[test]
    fn camera_placeholder_captions_read_as_empty() {
        let dir = tempfile::tempdir().expect("create tempdir");
        for placeholder in ["OLYMPUS DIGITAL CAMERA", "  sony dsc  ", "   "] {
            let path = sample(dir.path(), "photo.jpg");
            set_exif_tags(
                &path,
                &[little_exif::exif_tag::ExifTag::ImageDescription(
                    placeholder.into(),
                )],
            );

            assert_eq!(read(&path).description, "", "{placeholder:?}");
        }
    }

    #[test]
    fn a_placeholder_in_xmp_falls_back_to_a_real_caption() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        set_exif_tags(
            &path,
            &[little_exif::exif_tag::ExifTag::ImageDescription(
                "Тот самый вечер".into(),
            )],
        );
        xmp::update(
            &FileEdit::begin(&path),
            &[(DESCRIPTION, Some(Value::LangAlt("SONY DSC".into())))],
        )
        .expect("write packet");

        assert_eq!(read(&path).description, "Тот самый вечер");
    }

    #[test]
    fn saving_other_fields_keeps_the_placeholder_in_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        set_exif_tags(
            &path,
            &[little_exif::exif_tag::ExifTag::ImageDescription(
                "OLYMPUS DIGITAL CAMERA".into(),
            )],
        );

        write(
            &path,
            &Metadata {
                title: "Заголовок".into(),
                ..Metadata::default()
            },
        )
        .expect("write metadata");

        let exif = crate::commands::exif::read_sync(&path).expect("EXIF is present");
        assert_eq!(exif.description.as_deref(), Some("OLYMPUS DIGITAL CAMERA"));
        assert_eq!(read(&path).title, "Заголовок");
    }

    #[test]
    fn a_patch_leaves_untouched_fields_of_each_file_alone() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let first = sample(dir.path(), "first.jpg");
        let second = sample(dir.path(), "second.jpg");
        write(
            &first,
            &Metadata {
                title: "Первый".into(),
                ..Metadata::default()
            },
        )
        .expect("write first");
        write(
            &second,
            &Metadata {
                title: "Второй".into(),
                ..Metadata::default()
            },
        )
        .expect("write second");
        let patch = MetadataPatch {
            city: Some("Сочи".into()),
            ..MetadataPatch::default()
        };

        update(&first, &patch).expect("update first");
        update(&second, &patch).expect("update second");

        assert_eq!(read(&first).title, "Первый");
        assert_eq!(read(&second).title, "Второй");
        assert_eq!(read(&first).city, "Сочи");
        assert_eq!(read(&second).city, "Сочи");
    }

    #[test]
    fn a_list_edit_keeps_partial_values_where_they_were() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let first = sample(dir.path(), "first.jpg");
        let second = sample(dir.path(), "second.jpg");
        let keywords = |words: &[&str]| Metadata {
            keywords: words.iter().map(|word| word.to_string()).collect(),
            ..Metadata::default()
        };
        write(&first, &keywords(&["море", "закат", "отпуск"])).expect("write first");
        write(&second, &keywords(&["море", "горы"])).expect("write second");
        let patch = MetadataPatch {
            keywords: Some(ListEdit {
                add: vec!["море".into(), "2026".into()],
                remove: vec!["отпуск".into()],
            }),
            ..MetadataPatch::default()
        };

        update(&first, &patch).expect("update first");
        update(&second, &patch).expect("update second");

        assert_eq!(read(&first).keywords, ["море", "закат", "2026"]);
        assert_eq!(read(&second).keywords, ["море", "горы", "2026"]);
    }

    #[test]
    fn a_patch_without_changes_does_not_touch_the_file() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = sample(dir.path(), "photo.jpg");
        write(&path, &filled()).expect("write metadata");
        let before = std::fs::read(&path).expect("read before");

        update(
            &path,
            &MetadataPatch {
                title: Some(filled().title),
                ..MetadataPatch::default()
            },
        )
        .expect("update");

        assert_eq!(std::fs::read(&path).expect("read after"), before);
    }
}
