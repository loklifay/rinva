//! Embedded ICC profile: its name for file info and a copy of the file without it.
//!
//! The profile-free copy backs the "Apply embedded profile" switch, since the WebView cannot
//! disable color management for a single image. Compressed data is not re-encoded.

/// Header of the `APP2` segment in which JPEG carries the profile, in pieces if it spans more
/// than one segment.
const JPEG_ICC_HEADER: &[u8] = b"ICC_PROFILE\0";

fn be_u32(bytes: &[u8], at: usize) -> Option<usize> {
    let chunk = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as usize)
}

/// Profile name from the `desc` tag ("Display P3"): ASCII in v2, `mluc` in v4 (English, else
/// the first record).
#[must_use]
pub fn description(profile: &[u8]) -> Option<String> {
    let count = be_u32(profile, 128)?;
    let (offset, size) = (0..count.min(1024)).find_map(|index| {
        let entry = 132 + index * 12;
        (profile.get(entry..entry + 4)? == b"desc")
            .then(|| Some((be_u32(profile, entry + 4)?, be_u32(profile, entry + 8)?)))
            .flatten()
    })?;
    let tag = profile.get(offset..offset.checked_add(size)?)?;

    let text = match tag.get(0..4)? {
        b"desc" => {
            let length = be_u32(tag, 8)?;
            let ascii = tag.get(12..12usize.checked_add(length)?)?;
            String::from_utf8_lossy(ascii).into_owned()
        }
        b"mluc" => {
            let records = be_u32(tag, 8)?;
            let record_size = be_u32(tag, 12)?;
            if record_size < 12 {
                return None;
            }
            let record_at = |index: usize| 16 + index * record_size;
            let chosen = (0..records.min(256))
                .find(|&index| tag.get(record_at(index)..record_at(index) + 2) == Some(b"en"))
                .unwrap_or(0);
            let length = be_u32(tag, record_at(chosen) + 4)?;
            let start = be_u32(tag, record_at(chosen) + 8)?;
            String::from_utf16be_lossy(tag.get(start..start.checked_add(length)?)?)
        }
        _ => return None,
    };

    let trimmed = text.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// JPEG without profile segments; `None` if there is none or it is not a JPEG. Segments are
/// parsed up to the scan; other bytes, including `FF` fill, stay.
#[must_use]
pub fn strip_jpeg(data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut copied = 0;
    for (marker, segment) in crate::jpeg_segments::in_memory(data) {
        let is_profile = marker == 0xE2
            && data
                .get(segment.start + 4..segment.end)
                .is_some_and(|payload| payload.starts_with(JPEG_ICC_HEADER));
        if is_profile {
            out.reserve(data.len());
            out.extend_from_slice(&data[copied..segment.start]);
            copied = segment.end;
        }
    }
    if copied == 0 {
        return None;
    }
    out.extend_from_slice(&data[copied..]);
    Some(out)
}

/// PNG without its `iCCP` chunk. `None` if there is no profile or the file is not a PNG.
#[must_use]
pub fn strip_png(data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut copied = 0;
    for chunk in crate::png_chunks::in_memory(data) {
        if &chunk.kind == b"iCCP" {
            out.reserve(data.len());
            out.extend_from_slice(&data[copied..chunk.whole.start]);
            copied = chunk.whole.end;
        }
    }
    if copied == 0 {
        return None;
    }
    out.extend_from_slice(&data[copied..]);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::png_chunks::SIGNATURE as PNG_SIGNATURE;

    /// Profile with a single `desc` tag: header, tag table and the tag itself.
    fn profile_with_tag(tag: &[u8]) -> Vec<u8> {
        let mut profile = vec![0u8; 128];
        profile.extend_from_slice(&1u32.to_be_bytes());
        profile.extend_from_slice(b"desc");
        profile.extend_from_slice(&144u32.to_be_bytes());
        profile.extend_from_slice(&(tag.len() as u32).to_be_bytes());
        profile.extend_from_slice(tag);
        profile
    }

    fn text_description(text: &str) -> Vec<u8> {
        let mut tag = b"desc\0\0\0\0".to_vec();
        tag.extend_from_slice(&(text.len() as u32 + 1).to_be_bytes());
        tag.extend_from_slice(text.as_bytes());
        tag.push(0);
        tag
    }

    fn localized(records: &[(&[u8; 2], &str)]) -> Vec<u8> {
        let mut tag = b"mluc\0\0\0\0".to_vec();
        tag.extend_from_slice(&(records.len() as u32).to_be_bytes());
        tag.extend_from_slice(&12u32.to_be_bytes());
        let mut strings = Vec::new();
        let base = 16 + records.len() * 12;
        for (language, text) in records {
            let encoded: Vec<u8> = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
            tag.extend_from_slice(*language);
            tag.extend_from_slice(b"US");
            tag.extend_from_slice(&(encoded.len() as u32).to_be_bytes());
            tag.extend_from_slice(&((base + strings.len()) as u32).to_be_bytes());
            strings.extend_from_slice(&encoded);
        }
        tag.extend_from_slice(&strings);
        tag
    }

    #[test]
    fn a_version_2_description_is_read_without_its_terminator() {
        let profile = profile_with_tag(&text_description("Adobe RGB (1998)"));
        assert_eq!(description(&profile).as_deref(), Some("Adobe RGB (1998)"));
    }

    #[test]
    fn a_version_4_description_prefers_the_english_record() {
        let profile = profile_with_tag(&localized(&[(b"de", "Anzeige P3"), (b"en", "Display P3")]));
        assert_eq!(description(&profile).as_deref(), Some("Display P3"));
    }

    #[test]
    fn a_truncated_profile_has_no_description() {
        let mut profile = profile_with_tag(&text_description("sRGB"));
        profile.truncate(150);
        assert_eq!(description(&profile), None);
        assert_eq!(description(&[]), None);
    }

    fn segment(marker: u8, payload: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0xFF, marker];
        bytes.extend_from_slice(&(payload.len() as u16 + 2).to_be_bytes());
        bytes.extend_from_slice(payload);
        bytes
    }

    #[test]
    fn the_jpeg_profile_goes_and_everything_else_stays() {
        let mut icc = JPEG_ICC_HEADER.to_vec();
        icc.extend_from_slice(&[1, 1, 0xAA, 0xBB]);
        let exif = segment(0xE1, b"Exif\0\0data");
        let scan = [0xFF, 0xDA, 0x00, 0x02, 0x12, 0xFF, 0xE2, 0x34, 0xFF, 0xD9];

        let mut file = vec![0xFF, 0xD8];
        file.extend_from_slice(&exif);
        file.extend_from_slice(&segment(0xE2, &icc));
        file.extend_from_slice(&scan);

        let mut expected = vec![0xFF, 0xD8];
        expected.extend_from_slice(&exif);
        expected.extend_from_slice(&scan);
        assert_eq!(strip_jpeg(&file), Some(expected));
    }

    #[test]
    fn fill_bytes_and_foreign_app2_survive_a_split_profile() {
        let mut first = JPEG_ICC_HEADER.to_vec();
        first.extend_from_slice(&[1, 2, 0xAA]);
        let mut second = JPEG_ICC_HEADER.to_vec();
        second.extend_from_slice(&[2, 2, 0xBB]);
        let foreign = segment(0xE2, b"FPXR\0other");
        let scan = [0xFF, 0xDA, 0x00, 0x02, 0x12, 0xFF, 0xD9];

        for fill in [1, 3] {
            let padding = vec![0xFF; fill];
            let mut file = vec![0xFF, 0xD8];
            file.extend_from_slice(&foreign);
            file.extend_from_slice(&padding);
            file.extend_from_slice(&segment(0xE2, &first));
            file.extend_from_slice(&segment(0xE2, &second));
            file.extend_from_slice(&scan);

            let mut expected = vec![0xFF, 0xD8];
            expected.extend_from_slice(&foreign);
            expected.extend_from_slice(&padding);
            expected.extend_from_slice(&scan);
            assert_eq!(strip_jpeg(&file), Some(expected), "{fill} padding bytes");
        }
    }

    #[test]
    fn a_jpeg_without_a_profile_is_left_alone() {
        let mut file = vec![0xFF, 0xD8];
        file.extend_from_slice(&segment(0xE2, b"FPXR\0other"));
        file.extend_from_slice(&[0xFF, 0xD9]);
        assert_eq!(strip_jpeg(&file), None);
    }

    fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(payload);
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        bytes
    }

    #[test]
    fn the_png_profile_chunk_is_dropped() {
        let header = chunk(b"IHDR", &[0; 13]);
        let pixels = chunk(b"IDAT", &[1, 2, 3]);
        let end = chunk(b"IEND", &[]);

        let mut file = PNG_SIGNATURE.to_vec();
        file.extend_from_slice(&header);
        file.extend_from_slice(&chunk(b"iCCP", b"name\0\0zz"));
        file.extend_from_slice(&pixels);
        file.extend_from_slice(&end);

        let mut expected = PNG_SIGNATURE.to_vec();
        expected.extend_from_slice(&header);
        expected.extend_from_slice(&pixels);
        expected.extend_from_slice(&end);
        assert_eq!(strip_png(&expected), None);
        assert_eq!(strip_png(&file), Some(expected));
    }

    #[test]
    fn a_truncated_png_tail_is_kept_as_is() {
        let header = chunk(b"IHDR", &[0; 13]);
        let cut = &chunk(b"IDAT", &[1, 2, 3])[..13];

        let mut file = PNG_SIGNATURE.to_vec();
        file.extend_from_slice(&header);
        file.extend_from_slice(&chunk(b"iCCP", b"name\0\0zz"));
        file.extend_from_slice(cut);

        let mut expected = PNG_SIGNATURE.to_vec();
        expected.extend_from_slice(&header);
        expected.extend_from_slice(cut);
        assert_eq!(strip_png(&file), Some(expected));
    }
}
