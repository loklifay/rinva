//! Box headers of ISO BMFF files. What to read and how far to walk is up to the caller.

use std::io::Read;

/// Box type and body length. A `None` length runs to the end of the file.
pub(crate) type Header = ([u8; 4], Option<u64>);

/// Header of the box at the reader's position, `None` at the end of the file or on a broken size.
pub(crate) fn read_header(reader: &mut impl Read) -> Option<Header> {
    let mut header = [0u8; 8];
    reader.read_exact(&mut header).ok()?;
    let [s0, s1, s2, s3, k0, k1, k2, k3] = header;
    let length = match u32::from_be_bytes([s0, s1, s2, s3]) {
        0 => None,
        1 => {
            let mut large = [0u8; 8];
            reader.read_exact(&mut large).ok()?;
            Some(u64::from_be_bytes(large).checked_sub(16)?)
        }
        size => Some(u64::from(size).checked_sub(8)?),
    };
    Some(([k0, k1, k2, k3], length))
}

/// Child boxes of a body as type and body. Stops at the first box that does not fit.
pub(crate) struct Boxes<'a>(pub(crate) &'a [u8]);

impl<'a> Iterator for Boxes<'a> {
    type Item = ([u8; 4], &'a [u8]);

    fn next(&mut self) -> Option<Self::Item> {
        let (&[s0, s1, s2, s3, k0, k1, k2, k3], rest) = self.0.split_first_chunk::<8>()?;
        let (length, rest) = match u32::from_be_bytes([s0, s1, s2, s3]) {
            0 => (rest.len(), rest),
            1 => {
                let (large, rest) = rest.split_first_chunk::<8>()?;
                let length = u64::from_be_bytes(*large).checked_sub(16)?;
                (usize::try_from(length).ok()?, rest)
            }
            size => (usize::try_from(size.checked_sub(8)?).ok()?, rest),
        };
        let (body, rest) = rest.split_at_checked(length)?;
        self.0 = rest;
        Some(([k0, k1, k2, k3], body))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn header(size: u32, kind: &[u8; 4], large: Option<u64>) -> Vec<u8> {
        let mut bytes = size.to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        if let Some(large) = large {
            bytes.extend_from_slice(&large.to_be_bytes());
        }
        bytes
    }

    #[test]
    fn a_header_gives_the_body_length_of_every_size_form() {
        let cases: [(Vec<u8>, Option<Header>); 7] = [
            (header(12, b"ftyp", None), Some((*b"ftyp", Some(4)))),
            (header(8, b"free", None), Some((*b"free", Some(0)))),
            (header(1, b"mdat", Some(20)), Some((*b"mdat", Some(4)))),
            (header(0, b"mdat", None), Some((*b"mdat", None))),
            (header(7, b"free", None), None),
            (header(1, b"mdat", Some(15)), None),
            (header(1, b"mdat", None), None),
        ];
        for (bytes, expected) in cases {
            assert_eq!(read_header(&mut Cursor::new(&bytes)), expected, "{bytes:?}");
        }
    }

    #[test]
    fn child_boxes_stay_within_their_parent() {
        let mut body = header(10, b"hdlr", None);
        body.extend_from_slice(&[1, 2]);
        body.extend(header(1, b"iloc", Some(17)));
        body.push(3);
        body.extend(header(0, b"idat", None));
        body.extend_from_slice(&[4, 5]);

        let boxes: Vec<_> = Boxes(&body).collect();

        assert_eq!(
            boxes,
            [
                (*b"hdlr", &[1, 2][..]),
                (*b"iloc", &[3][..]),
                (*b"idat", &[4, 5][..]),
            ]
        );
    }

    #[test]
    fn a_child_box_that_overruns_its_parent_ends_the_walk() {
        let mut body = header(9, b"infe", None);
        body.push(1);
        body.extend(header(20, b"infe", None));
        body.extend_from_slice(&[2, 3]);

        let kinds: Vec<_> = Boxes(&body).map(|(kind, _)| kind).collect();

        assert_eq!(kinds, [*b"infe"]);
        assert_eq!(Boxes(&header(4, b"free", None)).next(), None);
    }
}
