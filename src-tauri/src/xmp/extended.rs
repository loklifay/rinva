//! Extended XMP (XMP Specification Part 3, 1.1.3.1): a packet too large for a JPEG segment is
//! split into a standard part with the packet wrapper and an extended part without it, holding its
//! own `rdf:Description`s. The standard part carries `xmpNote:HasExtendedXMP`, the uppercase-hex
//! MD5 of the extended part.
//!
//! Only the XML splitting and merging lives here; the `jpeg` module lays out the segments.

use quick_xml::events::{BytesStart, Event};
use std::collections::HashSet;

/// Property in the standard part that references the extended part.
pub(super) const HAS_EXTENDED_XMP: &str = "xmpNote:HasExtendedXMP";

const XMP_NOTE_NAMESPACE: &str = "http://ns.adobe.com/xmp/note/";
const XMP_NAMESPACE: &str = "http://ns.adobe.com/xap/1.0/";
const CAMERA_RAW_NAMESPACE: &str = "http://ns.adobe.com/camera-raw-settings/1.0/";
const PHOTOSHOP_NAMESPACE: &str = "http://ns.adobe.com/photoshop/1.0/";

/// GUID of the extended part the standard part references.
pub(super) fn guid(standard: &str) -> Option<String> {
    if !standard.contains(HAS_EXTENDED_XMP) {
        return None;
    }
    super::parse(standard)
        .text(super::Property {
            qname: HAS_EXTENDED_XMP,
            namespace: XMP_NOTE_NAMESPACE,
        })
        .map(str::to_string)
}

/// Merges both parts into one packet: the reference is dropped and the extended
/// `rdf:Description`s go to the end of the standard `rdf:RDF`, as the specification requires.
pub(super) fn merge(standard: &str, extended: &str) -> Option<String> {
    let reference = super::Property {
        qname: HAS_EXTENDED_XMP,
        namespace: XMP_NOTE_NAMESPACE,
    };
    let (base, _) = super::rewrite(standard, &[], |name| name.is(reference))?;
    let tree = Tree::parse(extended)?;
    let close = base.rfind("</rdf:RDF>")?;
    let mut merged = String::with_capacity(base.len() + extended.len());
    merged.push_str(&base[..close]);
    for description in &tree.descriptions {
        description.write(&mut merged, |_| true, &tree.inherited);
    }
    merged.push_str(&base[close..]);
    Some(merged)
}

/// A packet split so that the standard part is at most `limit` bytes.
#[derive(Debug)]
pub(super) struct Split {
    pub(super) standard: String,
    /// The extended part and its GUID; `None` if a compact packet already fits.
    pub(super) extended: Option<(String, String)>,
}

/// `None` if the packet does not parse or does not fit even after moving every property.
///
/// A compact packet is tried first; then `xmp:Thumbnails` (moved as in ExifTool, not deleted as
/// the specification says), Camera Raw, `photoshop:History` and other properties, largest first,
/// move until the standard part fits. Sizes use a same-length placeholder GUID.
pub(super) fn split(packet: &str, limit: usize) -> Option<Split> {
    let tree = Tree::parse(packet)?;
    let compact = tree.standard(|_| true, None);
    if compact.len() <= limit {
        return Some(Split {
            standard: compact,
            extended: None,
        });
    }

    let pieces: Vec<(usize, usize)> = tree
        .descriptions
        .iter()
        .enumerate()
        .flat_map(|(index, description)| {
            (0..description.properties.len()).map(move |property| (index, property))
        })
        .collect();
    let in_namespace =
        |(index, property): &(usize, usize), namespace: &str, local: Option<&str>| {
            let description = &tree.descriptions[*index];
            let name = &description.properties[*property].name;
            let (prefix, own) = name.split_once(':').unwrap_or(("", name));
            local.is_none_or(|local| local == own)
                && tree.namespace_of(description, prefix) == Some(namespace)
        };

    let mut groups: Vec<Vec<(usize, usize)>> = Vec::new();
    let mut rest = pieces;
    for (namespace, local) in [
        (XMP_NAMESPACE, Some("Thumbnails")),
        (CAMERA_RAW_NAMESPACE, None),
        (PHOTOSHOP_NAMESPACE, Some("History")),
    ] {
        let (group, others): (Vec<_>, Vec<_>) = rest
            .into_iter()
            .partition(|piece| in_namespace(piece, namespace, local));
        rest = others;
        if !group.is_empty() {
            groups.push(group);
        }
    }
    rest.sort_by_key(|(index, property)| {
        std::cmp::Reverse(tree.descriptions[*index].properties[*property].xml.len())
    });
    groups.extend(rest.into_iter().map(|piece| vec![piece]));

    let placeholder = "0".repeat(32);
    let mut moved: HashSet<(usize, usize)> = HashSet::new();
    for group in groups {
        moved.extend(group);
        let kept = |piece| !moved.contains(&piece);
        if tree.standard(kept, Some(&placeholder)).len() > limit {
            continue;
        }
        let extended = tree.extended(|piece| moved.contains(&piece));
        let guid = guid_of(extended.as_bytes());
        return Some(Split {
            standard: tree.standard(kept, Some(&guid)),
            extended: Some((extended, guid)),
        });
    }
    None
}

/// Uppercase-hex MD5, the specification's GUID of the extended part.
fn guid_of(data: &[u8]) -> String {
    use md5::Digest as _;
    md5::Md5::digest(data)
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect()
}

/// A packet parsed down to top-level properties, enough to split it without touching their
/// contents.
struct Tree {
    /// The opening `x:xmpmeta` and `rdf:RDF` tags verbatim.
    xmpmeta: String,
    rdf: String,
    /// Namespace declarations on `x:xmpmeta` and `rdf:RDF`, which a description moved to another
    /// packet must redeclare.
    inherited: Vec<(String, String)>,
    descriptions: Vec<Description>,
}

struct Description {
    /// Markup attributes (`rdf:about`, `xml:lang`, namespace declarations) as key and raw value.
    skeleton: Vec<(String, String)>,
    properties: Vec<Piece>,
}

/// A top-level property, an `rdf:Description` attribute or child element, as raw packet text.
struct Piece {
    name: String,
    xml: String,
    attribute: bool,
}

impl Tree {
    /// `None` if `rdf:RDF` holds anything but `rdf:Description` or the XML is malformed; such a
    /// packet cannot be split without losing content.
    fn parse(packet: &str) -> Option<Self> {
        let mut reader = quick_xml::Reader::from_str(packet);
        let mut xmpmeta = None;
        let mut rdf = None;
        let mut inherited = Vec::new();
        let mut descriptions = Vec::new();
        loop {
            let start = position(&reader);
            let event = reader.read_event().ok()?;
            let end = position(&reader);
            match event {
                Event::Eof => break,
                Event::Start(element)
                    if element.name().as_ref() == "x:xmpmeta" && rdf.is_none() =>
                {
                    inherited.extend(namespaces(&element)?);
                    xmpmeta = Some(packet.get(start..end)?.to_string());
                }
                Event::Start(element) if element.name().as_ref() == "rdf:RDF" => {
                    inherited.extend(namespaces(&element)?);
                    rdf = Some(packet.get(start..end)?.to_string());
                    descriptions = Self::descriptions(&mut reader, packet)?;
                }
                Event::Start(_) | Event::Empty(_) => return None,
                _ => {}
            }
        }
        Some(Self {
            xmpmeta: xmpmeta.unwrap_or_else(|| "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">".into()),
            rdf: rdf?,
            inherited,
            descriptions,
        })
    }

    fn descriptions(
        reader: &mut quick_xml::Reader<&[u8]>,
        packet: &str,
    ) -> Option<Vec<Description>> {
        let mut descriptions = Vec::new();
        loop {
            match reader.read_event().ok()? {
                Event::End(element) if element.name().as_ref() == "rdf:RDF" => {
                    return Some(descriptions);
                }
                Event::Start(element) if element.name().as_ref() == "rdf:Description" => {
                    let mut description = Description::from_attributes(&element)?;
                    loop {
                        let start = position(reader);
                        match reader.read_event().ok()? {
                            Event::End(_) => break,
                            Event::Start(child) => {
                                let name = child.name().as_ref().to_string();
                                reader.read_to_end(child.name()).ok()?;
                                description.push(Piece {
                                    name,
                                    xml: packet.get(start..position(reader))?.to_string(),
                                    attribute: false,
                                });
                            }
                            Event::Empty(child) => description.push(Piece {
                                name: child.name().as_ref().to_string(),
                                xml: packet.get(start..position(reader))?.to_string(),
                                attribute: false,
                            }),
                            Event::Text(text) if text.as_ref().trim().is_empty() => {}
                            Event::Comment(_) => {}
                            _ => return None,
                        }
                    }
                    descriptions.push(description);
                }
                Event::Empty(element) if element.name().as_ref() == "rdf:Description" => {
                    descriptions.push(Description::from_attributes(&element)?);
                }
                Event::Text(text) if text.as_ref().trim().is_empty() => {}
                Event::Comment(_) => {}
                _ => return None,
            }
        }
    }

    /// Namespace URI of `prefix` as seen from the description.
    fn namespace_of<'a>(&'a self, description: &'a Description, prefix: &str) -> Option<&'a str> {
        let key = format!("xmlns:{prefix}");
        description
            .skeleton
            .iter()
            .chain(self.inherited.iter().rev())
            .find(|(name, _)| *name == key)
            .map(|(_, value)| value.as_str())
    }

    /// Standard part: packet wrapper, kept properties, and the `guid` reference in its own
    /// `rdf:Description` with the shared `rdf:about`.
    fn standard(&self, kept: impl Fn((usize, usize)) -> bool, guid: Option<&str>) -> String {
        let mut out =
            String::from("<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>");
        out.push_str(&self.xmpmeta);
        out.push_str(&self.rdf);
        for (index, description) in self.descriptions.iter().enumerate() {
            description.write(&mut out, |property| kept((index, property)), &[]);
        }
        if let Some(guid) = guid {
            let about = self
                .descriptions
                .iter()
                .flat_map(|description| &description.skeleton)
                .find(|(name, _)| name == "rdf:about")
                .map_or("", |(_, value)| value.as_str());
            out.push_str(&format!(
                "<rdf:Description {} xmlns:xmpNote=\"{XMP_NOTE_NAMESPACE}\" \
{HAS_EXTENDED_XMP}=\"{guid}\"/>",
                quoted("rdf:about", about)
            ));
        }
        out.push_str("</rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>");
        out
    }

    /// Extended part: the same `x:xmpmeta` and `rdf:RDF` without the packet wrapper.
    fn extended(&self, moved: impl Fn((usize, usize)) -> bool) -> String {
        let mut out = self.xmpmeta.clone();
        out.push_str(&self.rdf);
        for (index, description) in self.descriptions.iter().enumerate() {
            description.write(&mut out, |property| moved((index, property)), &[]);
        }
        out.push_str("</rdf:RDF></x:xmpmeta>");
        out
    }
}

impl Description {
    /// `rdf:`, `xml:` and `xmlns:` attributes are markup, not properties, and travel with the
    /// description into either part.
    fn from_attributes(element: &BytesStart) -> Option<Self> {
        let mut description = Self {
            skeleton: Vec::new(),
            properties: Vec::new(),
        };
        for attribute in element.attributes() {
            let attribute = attribute.ok()?;
            let key = attribute.key.as_ref().to_string();
            let value = attribute.value.into_owned();
            if ["rdf:", "xml:", "xmlns:"]
                .iter()
                .any(|prefix| key.starts_with(prefix))
            {
                description.skeleton.push((key, value));
            } else {
                description.push(Piece {
                    xml: quoted(&key, &value),
                    name: key,
                    attribute: true,
                });
            }
        }
        Some(description)
    }

    /// An existing extended-part reference is dropped; the standard part gets a fresh one.
    fn push(&mut self, piece: Piece) {
        if piece.name != HAS_EXTENDED_XMP {
            self.properties.push(piece);
        }
    }

    /// Writes the description with only the `chosen` properties, or nothing if none. Declarations
    /// from `inherited` that the description lacks are added.
    fn write(
        &self,
        out: &mut String,
        chosen: impl Fn(usize) -> bool,
        inherited: &[(String, String)],
    ) {
        let properties: Vec<&Piece> = self
            .properties
            .iter()
            .enumerate()
            .filter(|(index, _)| chosen(*index))
            .map(|(_, piece)| piece)
            .collect();
        if properties.is_empty() {
            return;
        }
        out.push_str("<rdf:Description");
        for (key, value) in &self.skeleton {
            out.push(' ');
            out.push_str(&quoted(key, value));
        }
        for (key, value) in inherited {
            if !self.skeleton.iter().any(|(own, _)| own == key) {
                out.push(' ');
                out.push_str(&quoted(key, value));
            }
        }
        for piece in properties.iter().filter(|piece| piece.attribute) {
            out.push(' ');
            out.push_str(&piece.xml);
        }
        if properties.iter().all(|piece| piece.attribute) {
            out.push_str("/>");
            return;
        }
        out.push('>');
        for piece in properties.iter().filter(|piece| !piece.attribute) {
            out.push_str(&piece.xml);
        }
        out.push_str("</rdf:Description>");
    }
}

/// Attribute with a raw, already escaped value; a value containing `"` stays single-quoted.
fn quoted(key: &str, value: &str) -> String {
    if value.contains('"') {
        format!("{key}='{value}'")
    } else {
        format!("{key}=\"{value}\"")
    }
}

fn namespaces(element: &BytesStart) -> Option<Vec<(String, String)>> {
    let mut found = Vec::new();
    for attribute in element.attributes() {
        let attribute = attribute.ok()?;
        let key = attribute.key.as_ref().to_string();
        if key.starts_with("xmlns:") {
            found.push((key, attribute.value.into_owned()));
        }
    }
    Some(found)
}

fn position(reader: &quick_xml::Reader<&[u8]>) -> usize {
    usize::try_from(reader.buffer_position()).unwrap_or(usize::MAX)
}
