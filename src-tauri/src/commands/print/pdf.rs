//! Minimal PDF for CUPS printing: one full-page JPEG per page.

use std::fmt::Write as _;

const POINTS_PER_INCH: f64 = 72.0;

/// Fixed object numbers of the catalog and page tree, which are written last.
const CATALOG: usize = 1;
const PAGES: usize = 2;

/// Document built page by page; object offsets recorded on write feed the `xref` table.
pub(super) struct PdfDocument {
    body: Vec<u8>,
    /// Offset by object number; PDF object 0 is unused.
    offsets: Vec<usize>,
    pages: Vec<usize>,
}

impl PdfDocument {
    pub(super) fn new() -> Self {
        Self {
            // Bytes above 127 on the second line mark the file as binary.
            body: b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec(),
            offsets: vec![0; PAGES + 1],
            pages: Vec::new(),
        }
    }

    /// Adds a `paper_mm` page filled by an RGB `jpeg` of `pixels` size.
    pub(super) fn add_jpeg_page(&mut self, jpeg: &[u8], pixels: (u32, u32), paper_mm: (f64, f64)) {
        let to_points = |mm: f64| mm / 25.4 * POINTS_PER_INCH;
        let (width, height) = (to_points(paper_mm.0), to_points(paper_mm.1));

        let image = self.begin_object();
        let header = format!(
            "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            pixels.0,
            pixels.1,
            jpeg.len()
        );
        self.body.extend_from_slice(header.as_bytes());
        self.body.extend_from_slice(jpeg);
        self.body.extend_from_slice(b"\nendstream\nendobj\n");

        let content = format!("q {width:.3} 0 0 {height:.3} 0 0 cm /Im0 Do Q");
        let contents = self.begin_object();
        let stream = format!(
            "<< /Length {} >>\nstream\n{content}\nendstream\nendobj\n",
            content.len()
        );
        self.body.extend_from_slice(stream.as_bytes());

        let page = self.begin_object();
        let object = format!(
            "<< /Type /Page /Parent {PAGES} 0 R /MediaBox [0 0 {width:.3} {height:.3}] \
             /Resources << /XObject << /Im0 {image} 0 R >> >> /Contents {contents} 0 R >>\nendobj\n"
        );
        self.body.extend_from_slice(object.as_bytes());
        self.pages.push(page);
    }

    pub(super) fn finish(mut self) -> Vec<u8> {
        self.write_object(CATALOG, &format!("<< /Type /Catalog /Pages {PAGES} 0 R >>"));
        let mut kids = String::new();
        for page in &self.pages {
            let _ = write!(kids, "{page} 0 R ");
        }
        self.write_object(
            PAGES,
            &format!(
                "<< /Type /Pages /Kids [{}] /Count {} >>",
                kids.trim_end(),
                self.pages.len()
            ),
        );

        let xref = self.body.len();
        let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", self.offsets.len());
        for offset in self.offsets.iter().skip(1) {
            let _ = writeln!(table, "{offset:010} 00000 n ");
        }
        let _ = write!(
            table,
            "trailer\n<< /Size {} /Root {CATALOG} 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            self.offsets.len()
        );
        self.body.extend_from_slice(table.as_bytes());
        self.body
    }

    /// Starts an object at the end of the body and returns its number.
    fn begin_object(&mut self) -> usize {
        let number = self.offsets.len();
        self.offsets.push(self.body.len());
        self.body
            .extend_from_slice(format!("{number} 0 obj\n").as_bytes());
        number
    }

    fn write_object(&mut self, number: usize, dictionary: &str) {
        if let Some(offset) = self.offsets.get_mut(number) {
            *offset = self.body.len();
        }
        self.body
            .extend_from_slice(format!("{number} 0 obj\n{dictionary}\nendobj\n").as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A one-byte `xref` offset error makes the file unreadable for strict CUPS filters.
    #[test]
    fn cross_references_point_at_their_objects() {
        let mut document = PdfDocument::new();
        document.add_jpeg_page(b"\xFF\xD8jpeg-one\xFF\xD9", (4, 2), (210.0, 297.0));
        document.add_jpeg_page(b"\xFF\xD8jpeg-two\xFF\xD9", (2, 4), (297.0, 210.0));
        let bytes = document.finish();
        let text = String::from_utf8_lossy(&bytes);

        let xref = text
            .rsplit_once("startxref\n")
            .and_then(|(_, tail)| tail.lines().next())
            .and_then(|line| line.parse::<usize>().ok())
            .expect("startxref");
        assert!(bytes[xref..].starts_with(b"xref\n"));

        let entries: Vec<usize> = String::from_utf8_lossy(&bytes[xref..])
            .lines()
            .skip(3)
            .take_while(|line| line.ends_with(" n "))
            .map(|line| line[..10].parse().expect("offset"))
            .collect();
        assert_eq!(entries.len(), 8, "catalog, tree and three objects per page");
        for (index, offset) in entries.iter().enumerate() {
            let expected = format!("{} 0 obj\n", index + 1);
            assert!(
                bytes[*offset..].starts_with(expected.as_bytes()),
                "object {} is not where xref points",
                index + 1
            );
        }
        assert!(text.contains("/Count 2"));
        assert!(text.contains("/MediaBox [0 0 595.276 841.890]"));
        assert!(text.contains("/MediaBox [0 0 841.890 595.276]"));
    }
}
