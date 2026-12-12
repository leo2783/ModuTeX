// SPDX-License-Identifier: Apache-2.0
use crate::changes::{SourceChange, SourcePatch};
use crate::utf8::{profile, Segment, SourceProfile};
use serde::Serialize;
use std::error::Error;
use std::fmt;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceError {
    Encoding,
    Range,
    Version,
    Patch,
    Content,
    Origin,
}

impl fmt::Display for SourceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::Encoding => "source is not valid UTF-8",
            Self::Range => "range is outside the source or splits a Unicode scalar value",
            Self::Version => "source version is stale or exhausted",
            Self::Patch => "patches must be ordered, non-overlapping, and unambiguous",
            Self::Content => "patch expected content does not match",
            Self::Origin => "snapshot belongs to another source",
        };
        formatter.write_str(message)
    }
}

impl Error for SourceError {}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTransaction {
    pub expected_version: u64,
    pub patches: Vec<SourcePatch>,
}

#[derive(Clone, Debug)]
pub struct SourceUpdate {
    pub document: SourceDocument,
    pub change: SourceChange,
}

#[derive(Debug)]
struct Origin;

#[derive(Clone, Debug)]
struct Piece {
    source: Arc<Segment>,
    from: usize,
    to: usize,
}

// Keep the public piece count identical to repeated 128-to-1 compactions.
const MAX_PIECES: usize = 256;
const COMPACT_PIECES: usize = 128;

impl Piece {
    fn new(text: String) -> Self {
        let source = Arc::new(Segment::new(text));
        Self {
            from: 0,
            to: source.utf16_len(),
            source,
        }
    }
}

// Borrow inserted strings until the final boundaries are known. Building a
// Segment for every edit would allocate UTF-16 indexes just to discard them.
enum Fragment<'a> {
    Original(Piece),
    Insert(&'a str),
}

impl Fragment<'_> {
    fn text(&self) -> &str {
        match self {
            Self::Original(p) => p
                .source
                .text_slice(p.from, p.to)
                .expect("validated boundaries"),
            Self::Insert(text) => text,
        }
    }

    fn into_piece(self) -> Piece {
        match self {
            Self::Original(p) => p,
            Self::Insert(text) => Piece::new(text.to_owned()),
        }
    }
}

fn compact(fragments: Vec<Fragment<'_>>) -> Vec<Piece> {
    let n = fragments.len();
    if n <= MAX_PIECES {
        return fragments.into_iter().map(Fragment::into_piece).collect();
    }

    let step = COMPACT_PIECES - 1;
    let count = n - (n - MAX_PIECES).div_ceil(step) * step;
    // Prefer both edges of large segments so typing keeps their storage shared.
    let mut edges: Vec<_> = fragments
        .windows(2)
        .enumerate()
        .map(|(i, pair)| (pair[0].text().len().max(pair[1].text().len()), i + 1))
        .collect();
    edges.select_nth_unstable_by(count - 1, |a, b| b.cmp(a));
    edges.truncate(count - 1);
    edges.sort_unstable_by_key(|&(_, end)| end);
    edges.push((0, n));

    let mut start = 0;
    let mut pieces = Vec::with_capacity(count);
    let mut iter = fragments.into_iter();
    for (_, end) in edges {
        let len = end - start;
        let piece = if len == 1 {
            iter.next().unwrap().into_piece()
        } else {
            let mut text = String::new();
            for fragment in iter.by_ref().take(len) {
                text.push_str(fragment.text());
            }
            Piece::new(text)
        };
        pieces.push(piece);
        start = end;
    }
    pieces
}

#[cfg(test)]
#[path = "../tests/unit/source_compaction.rs"]
mod tests;

#[derive(Clone, Debug)]
pub struct SourceDocument {
    document_id: String,
    version: u64,
    length: usize,
    byte_length: usize,
    profile: SourceProfile,
    pieces: Vec<Piece>,
    origin: Arc<Origin>,
}

impl SourceDocument {
    pub fn open(bytes: &[u8], document_id: String) -> Result<Self, SourceError> {
        Self::open_with_version(bytes, document_id, 0)
    }

    /// Open bytes with an explicit snapshot identity and version.
    pub fn open_with_version(
        bytes: &[u8],
        document_id: String,
        version: u64,
    ) -> Result<Self, SourceError> {
        let bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
        let body = if bom { &bytes[3..] } else { bytes };
        let text = std::str::from_utf8(body).map_err(|_| SourceError::Encoding)?;
        let pieces = (!text.is_empty())
            .then(|| Piece::new(text.to_owned()))
            .into_iter()
            .collect();
        Self::from_parts(
            pieces,
            profile(text, bom),
            document_id,
            version,
            Arc::new(Origin),
        )
    }

    fn from_parts(
        pieces: Vec<Piece>,
        profile: SourceProfile,
        document_id: String,
        version: u64,
        origin: Arc<Origin>,
    ) -> Result<Self, SourceError> {
        let mut length = 0usize;
        let mut byte_length = if profile.bom { 3usize } else { 0usize };

        for piece in &pieces {
            let bytes = piece
                .source
                .byte_slice(piece.from, piece.to)
                .ok_or(SourceError::Range)?;
            length = length
                .checked_add(piece.to - piece.from)
                .ok_or(SourceError::Range)?;
            byte_length = byte_length
                .checked_add(bytes.len())
                .ok_or(SourceError::Range)?;
        }

        Ok(Self {
            document_id,
            version,
            length,
            byte_length,
            profile,
            pieces,
            origin,
        })
    }

    pub fn document_id(&self) -> &str {
        &self.document_id
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn len(&self) -> usize {
        self.length
    }

    pub fn piece_count(&self) -> usize {
        self.pieces.len()
    }

    pub fn is_empty(&self) -> bool {
        self.length == 0
    }

    pub fn byte_len(&self) -> usize {
        self.byte_length
    }

    pub fn profile(&self) -> &SourceProfile {
        &self.profile
    }

    fn is_boundary(&self, mut position: usize) -> bool {
        if position == self.length || position == 0 {
            return true;
        }
        for piece in &self.pieces {
            let len = piece.to - piece.from;
            if position <= len {
                return piece.source.byte_boundary(piece.from + position).is_some();
            }
            position -= len;
        }
        false
    }

    fn visit_range(
        &self,
        from: usize,
        to: usize,
        mut visit: impl FnMut(&Arc<Segment>, usize, usize),
    ) {
        let mut cursor = 0usize;

        for piece in &self.pieces {
            let end = cursor + (piece.to - piece.from);
            if cursor >= to {
                break;
            }

            let overlap_start = from.max(cursor);
            let overlap_end = to.min(end);
            if overlap_start < overlap_end {
                visit(
                    &piece.source,
                    piece.from + (overlap_start - cursor),
                    piece.from + (overlap_end - cursor),
                );
            }
            cursor = end;
        }
    }

    fn append_range(&self, target: &mut Vec<Fragment<'_>>, from: usize, to: usize) {
        self.visit_range(from, to, |source, from, to| {
            if let Some(Fragment::Original(previous)) = target.last_mut() {
                if Arc::ptr_eq(&previous.source, source) && previous.to == from {
                    previous.to = to;
                    return;
                }
            }
            target.push(Fragment::Original(Piece {
                source: Arc::clone(source),
                from,
                to,
            }));
        });
    }

    pub fn read(&self, from: usize, to: usize) -> Result<String, SourceError> {
        if from > to || to > self.length || !self.is_boundary(from) {
            return Err(SourceError::Range);
        }
        if from == to {
            return Ok(String::new());
        }
        if !self.is_boundary(to) {
            return Err(SourceError::Range);
        }
        let mut result = String::new();
        self.visit_range(from, to, |source, start, end| {
            result.push_str(
                source
                    .text_slice(start, end)
                    .expect("validated scalar boundaries"),
            );
        });
        Ok(result)
    }

    pub fn text(&self) -> String {
        self.read(0, self.length)
            .expect("a complete source snapshot has valid scalar boundaries")
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut result = Vec::with_capacity(self.byte_length);
        if self.profile.bom {
            result.extend_from_slice(&[0xef, 0xbb, 0xbf]);
        }

        for piece in &self.pieces {
            let bytes = piece
                .source
                .byte_slice(piece.from, piece.to)
                .expect("source pieces have valid scalar boundaries");
            result.extend_from_slice(bytes);
        }
        result
    }

    fn expect_version(&self, version: u64) -> Result<(), SourceError> {
        if version != self.version {
            return Err(SourceError::Version);
        }
        Ok(())
    }

    fn next_version(&self) -> Result<u64, SourceError> {
        self.version.checked_add(1).ok_or(SourceError::Version)
    }

    pub fn apply(&self, transaction: &SourceTransaction) -> Result<SourceUpdate, SourceError> {
        self.expect_version(transaction.expected_version)?;

        let mut active = Vec::new();
        let mut previous_patch: Option<(usize, usize)> = None;

        for candidate in &transaction.patches {
            let existing = self.read(candidate.from, candidate.to)?;
            if let Some((previous_from, previous_to)) = previous_patch {
                if candidate.from <= previous_from || candidate.from < previous_to {
                    return Err(SourceError::Patch);
                }
            }
            previous_patch = Some((candidate.from, candidate.to));

            if let Some(expected) = candidate.expected.as_deref() {
                if expected != existing {
                    return Err(SourceError::Content);
                }
            }
            if existing != candidate.insert {
                active.push(candidate.clone());
            }
        }

        let document = if active.is_empty() {
            self.clone()
        } else {
            let next_version = self.next_version()?;
            let mut pieces = Vec::new();
            let mut cursor = 0usize;

            for patch in &active {
                self.append_range(&mut pieces, cursor, patch.from);

                if !patch.insert.is_empty() {
                    pieces.push(Fragment::Insert(&patch.insert));
                }
                cursor = patch.to;
            }

            self.append_range(&mut pieces, cursor, self.length);

            let pieces = compact(pieces);

            Self::from_parts(
                pieces,
                self.profile.clone(),
                self.document_id.clone(),
                next_version,
                Arc::clone(&self.origin),
            )?
        };
        let change = SourceChange {
            document_id: self.document_id.clone(),
            before_version: self.version,
            after_version: document.version,
            old_length: self.length,
            new_length: document.length,
            patches: active,
        };

        Ok(SourceUpdate { document, change })
    }

    pub fn restore(&self, snapshot: &Self, expected_version: u64) -> Result<Self, SourceError> {
        self.expect_version(expected_version)?;
        if !Arc::ptr_eq(&self.origin, &snapshot.origin) {
            return Err(SourceError::Origin);
        }

        Ok(Self {
            version: self.next_version()?,
            ..snapshot.clone()
        })
    }
}
