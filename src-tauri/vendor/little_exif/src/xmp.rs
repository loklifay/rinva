// Copyright © 2025 Tobias J. Prisching <tobias.prisching@icloud.com> and CONTRIBUTORS
// See https://github.com/TechnikTobi/little_exif#license for licensing details

use quick_xml::events::BytesStart;
use quick_xml::events::Event;
use quick_xml::name::NamespaceResolver;
use quick_xml::name::QName;
use quick_xml::name::ResolveResult;
use quick_xml::NsReader;
use quick_xml::Writer;
use std::borrow::Cow;
use std::io::Cursor;

const EXIF_NAMESPACE: &str = "http://ns.adobe.com/exif/1.0/";

/// Some images also contain XMP metadata, which in turn may include EXIF data
/// that is simply a duplicate from e.g. the eXIf chunk in a PNG.
/// This function takes in the raw XMP information and removes EXIF attributes,
/// while maintaining other XMP information so that the result can be 
/// written back to the image data.
pub(crate) fn
remove_exif_from_xmp
(
    data: &[u8]
)
-> Result<Vec<u8>, Box<dyn std::error::Error>>
{
    let mut reader = NsReader::from_reader(data);
    let mut writer = Writer::new(Cursor::new(Vec::new()));

    // Needed by the reader
    let mut read_buffer = Vec::new();

    // Needed for skipping stuff like 
    // <exif:Description>Hi</exif:Description>\n
    let mut skip_depth   = 0u32;
    let mut skip_next_nl = false;

    loop 
    {
        // Read in the event
        let read_event = reader.read_event_into(&mut read_buffer);

        match read_event
        {
            // Every start inside a skipped element counts towards the depth,
            // whatever its prefix: `exif:ISOSpeedRatings` wraps `rdf:Seq` and
            // `rdf:li`, and their end tags must not close the skipped element.
            Ok(Event::Start(ref event)) => {
                if skip_depth > 0 || is_exif_element(event, reader.resolver())
                {
                    skip_depth += 1;
                }
                else
                {
                    writer.write_event(Event::Start(get_exif_filtered_event(event, reader.resolver())?))?;
                }
            }

            Ok(Event::Empty(ref event)) => {
                if skip_depth == 0 && !is_exif_element(event, reader.resolver())
                {
                    writer.write_event(Event::Empty(get_exif_filtered_event(event, reader.resolver())?))?;
                }
            }

            Ok(Event::End(ref event)) => {
                if skip_depth > 0
                {
                    skip_depth  -= 1;
                    skip_next_nl = skip_depth == 0;
                }
                else
                {
                    writer.write_event(Event::End(event.clone()))?;
                }
            }

            Ok(Event::Eof) => {
                if skip_depth != 0
                {
                    return Err("XMP ends inside an unclosed EXIF element".into());
                }
                break;
            }

            Ok(Event::Text(ref event)) => {
                let event_string: &str = event;

                let characters = event_string.chars()
                    .filter(|c| *c == '\n' || !c.is_whitespace())
                    .collect::<Vec<char>>();

                if characters == vec!['\n'] && skip_next_nl
                {
                    skip_next_nl = false;
                }
                else if skip_depth == 0 
                {
                    writer.write_event(Event::Text(event.clone()))?; 
                }
            }

            Ok(other_event) => {
                if skip_depth == 0 { writer.write_event(other_event)?; }
            }

            // A parse error must fail the whole operation: returning what was
            // written so far would replace the file's XMP with a truncated copy.
            Err(error_message) => {
                return Err(format!(
                    "Error at position {}: {:?}",
                    reader.buffer_position(),
                    error_message
                ).into());
            }
        };

        read_buffer.clear();
    }

    return Ok(writer.into_inner().into_inner());
}

fn
get_exif_filtered_event<'a>
(
    event:    &'a BytesStart<'a>,
    resolver: &NamespaceResolver
)
-> Result<BytesStart<'a>, Box<dyn std::error::Error>>
{
    let mut new_event = BytesStart::new(event.name().0);

    for attribute in event.attributes()
    {
        // A malformed attribute fails the operation instead of getting lost
        let mut attribute  = attribute?;
        let (namespace, _) = resolver.resolve_attribute(attribute.key);
        if is_exif(&namespace, attribute.key)
        {
            continue;
        }

        // The writer always uses double quotes, so a value that was in single
        // quotes needs its double ones escaped
        if attribute.value.contains('"')
        {
            attribute.value = Cow::Owned(attribute.value.replace('"', "&quot;"));
        }
        new_event.push_attribute(attribute);
    }

    return Ok(new_event);
}

fn
is_exif_element
(
    event:    &BytesStart,
    resolver: &NamespaceResolver
)
-> bool
{
    let (namespace, _) = resolver.resolve_element(event.name());
    return is_exif(&namespace, event.name());
}

/// Any prefix may be bound to the EXIF namespace, and `exif` to another one.
/// Only an undeclared prefix is compared literally.
fn
is_exif
(
    namespace: &ResolveResult,
    name:      QName
)
-> bool
{
    return match namespace
    {
        ResolveResult::Bound(namespace) => namespace.0 == EXIF_NAMESPACE,
        ResolveResult::Unbound | ResolveResult::Unknown(_) => name.0.starts_with("exif:"),
    };
}