// SPDX-License-Identifier: Apache-2.0
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineEndings {
    pub lf: usize,
    pub crlf: usize,
    pub cr: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceProfile {
    pub encoding: String,
    pub bom: bool,
    pub preferred_line_ending: String,
    pub original_line_endings: LineEndings,
}

const SPLIT_SURROGATE: usize = usize::MAX;

#[derive(Clone, Debug)]
pub(crate) struct Segment {
    text: String,
    offsets: Vec<usize>,
}

impl Segment {
    pub(crate) fn new(text: String) -> Self {
        // ASCII UTF-16 positions are byte offsets, so the text itself is its index.
        let mut offsets = Vec::new();
        if !text.is_ascii() {
            offsets = vec![SPLIT_SURROGATE; text.encode_utf16().count() + 1];
            let mut units = 0;
            for (byte_offset, scalar) in text.char_indices() {
                offsets[units] = byte_offset;
                units += scalar.len_utf16();
            }
            offsets[units] = text.len();
        }

        Self { text, offsets }
    }

    pub(crate) fn utf16_len(&self) -> usize {
        self.offsets.len().checked_sub(1).unwrap_or(self.text.len())
    }

    pub(crate) fn byte_boundary(&self, position: usize) -> Option<usize> {
        if self.offsets.is_empty() {
            return (position <= self.text.len()).then_some(position);
        }
        self.offsets
            .get(position)
            .copied()
            .filter(|offset| *offset != SPLIT_SURROGATE)
    }

    pub(crate) fn text_slice(&self, from: usize, to: usize) -> Option<&str> {
        let byte_from = self.byte_boundary(from)?;
        let byte_to = self.byte_boundary(to)?;
        self.text.get(byte_from..byte_to)
    }

    pub(crate) fn byte_slice(&self, from: usize, to: usize) -> Option<&[u8]> {
        let byte_from = self.byte_boundary(from)?;
        let byte_to = self.byte_boundary(to)?;
        self.text.as_bytes().get(byte_from..byte_to)
    }
}

pub(crate) fn profile(text: &str, bom: bool) -> SourceProfile {
    let bytes = text.as_bytes();
    let cr = memchr::memchr_iter(b'\r', bytes).count();
    let lf = memchr::memchr_iter(b'\n', bytes).count();
    let crlf = if cr == 0 || lf == 0 {
        0
    } else {
        memchr::memmem::find_iter(bytes, b"\r\n").count()
    };
    let line_endings = LineEndings {
        lf: lf - crlf,
        crlf,
        cr: cr - crlf,
    };

    let preferred_line_ending =
        if line_endings.crlf > line_endings.lf && line_endings.crlf >= line_endings.cr {
            "\r\n"
        } else if line_endings.cr > line_endings.lf && line_endings.cr > line_endings.crlf {
            "\r"
        } else {
            "\n"
        };

    SourceProfile {
        encoding: "utf-8".to_owned(),
        bom,
        preferred_line_ending: preferred_line_ending.to_owned(),
        original_line_endings: line_endings,
    }
}
