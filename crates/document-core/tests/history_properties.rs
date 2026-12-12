// SPDX-License-Identifier: Apache-2.0
// Property-based invariant tests derived from historical document-core fixes.
use modutex_document_core::changes::SourcePatch;
use modutex_document_core::parser::{parse_source, ParseLimits, SyntaxKind, SyntaxNode};
use modutex_document_core::source::{SourceDocument, SourceTransaction};
use modutex_document_core::synctex::SynctexIndex;

struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn gen_range(&mut self, upper: usize) -> usize {
        (self.next_u64() as usize) % upper
    }
}

fn verify_tree_invariants(nodes: &[SyntaxNode], parent_from: usize, parent_to: usize, doc_len: usize) {
    let mut prev_end = parent_from;
    for node in nodes {
        assert!(
            node.span.from <= node.span.to && node.span.to <= doc_len,
            "node span {:?} out of bounds 0..={doc_len}",
            node.span
        );
        assert!(
            node.span.from >= parent_from && node.span.to <= parent_to,
            "child span {:?} escapes parent {parent_from}..{parent_to}",
            node.span
        );
        assert!(
            node.span.from >= prev_end,
            "sibling overlap: prev_end={prev_end}, next.from={}",
            node.span.from
        );
        prev_end = node.span.to;
        if let Some(content) = &node.content {
            assert!(
                content.from >= node.span.from
                    && content.from <= content.to
                    && content.to <= node.span.to,
                "content span {content:?} escapes node span {:?}",
                node.span
            );
            verify_tree_invariants(&node.children, content.from, content.to, doc_len);
        } else {
            verify_tree_invariants(&node.children, node.span.from, node.span.to, doc_len);
        }
    }
}

/// Covers historical commits 66f9ee97 (preamble titles), 3ce50dc9, and 87e58e09 (parser spans & blocks).
#[test]
fn parser_maintains_span_containment_ordering_and_preamble_title_invariants() {
    let mut rng = Rng(0x2026_1210_cafe_babe);
    let fragments = [
        "\\section{章節 𠀀}",
        "\\subsection{Sub Title}",
        "一般段落 text with $x^2 + y^2 = z^2$ inline math.",
        "\\begin{abstract}\n摘要內容 繁體中文\n\\end{abstract}",
        "\\begin{verbatim}\nlet x = 1; // % not a comment\n\\end{verbatim}",
        "\\begin{lstlisting}\nfn main() {}\n\\end{lstlisting}",
        "\\textbf{Bold \\textit{Nested}} and \\underline{line}",
        "% pure comment line 繁體",
    ];
    let limits = ParseLimits {
        max_nodes: 4096,
        max_steps: 200_000,
    };

    for seed in 0..80 {
        let eol = if seed % 2 == 0 { "\n" } else { "\r\n" };
        let bom = if seed % 3 == 0 { "\u{feff}" } else { "" };
        let title_text = format!("標題 #{seed} 𠀀");
        let mut src = format!(
            "{bom}\\documentclass{{article}}{eol}\\title{{{title_text}}}{eol}\\begin{{document}}{eol}"
        );
        let count = 2 + rng.gen_range(8);
        for _ in 0..count {
            src.push_str(fragments[rng.gen_range(fragments.len())]);
            src.push_str(eol);
            src.push_str(eol);
        }
        src.push_str("\\end{document}");
        src.push_str(eol);

        let doc = SourceDocument::open(src.as_bytes(), format!("prop-{seed}")).unwrap();
        assert_eq!(doc.to_bytes(), src.as_bytes());
        let projection = parse_source(&doc, limits).unwrap();
        assert_eq!(projection.document_id, doc.document_id());
        assert_eq!(projection.version, doc.version());
        assert!(
            projection.issues.is_empty(),
            "well-formed generated document {seed} had parse issues: {:?}",
            projection.issues
        );
        verify_tree_invariants(&projection.nodes, 0, doc.len(), doc.len());

        // Commit 66f9ee97: preamble \title{...} node must be preserved with exact content
        let title_node = projection
            .nodes
            .iter()
            .find(|n| n.name == "title")
            .expect("preamble title node must be parsed");
        let content = title_node.content.as_ref().expect("title must have content span");
        assert_eq!(doc.read(content.from, content.to).unwrap(), title_text);
        assert!(projection
            .nodes
            .iter()
            .any(|n| n.kind == SyntaxKind::Environment && n.name == "document"));
    }
}

/// Covers historical commits 2ca05ff2 (bounded source fragments) & d96a65cd (shared UTF-8 segment storage).
#[test]
fn randomized_edit_sequences_match_reference_string_and_preserve_utf16_boundaries() {
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let inserts = ["", "a", "xyz", "\n", "\r\n", "繁體", "𠀀", "e\u{0301}", "\\par\n"];

    for seed in 0..16 {
        let initial = format!("Initial 繁體 𠀀 doc {seed}\r\nLine 2\n");
        let mut doc = SourceDocument::open(initial.as_bytes(), format!("edit-{seed}")).unwrap();
        let mut model = initial;

        for step in 0..80 {
            // Collect valid UTF-16 scalar boundaries from the reference model.
            let mut boundaries = vec![0usize];
            let mut u16_pos = 0usize;
            for ch in model.chars() {
                u16_pos += ch.len_utf16();
                boundaries.push(u16_pos);
            }
            assert_eq!(doc.len(), u16_pos, "seed={seed} step={step} utf16 len mismatch");

            let a = rng.gen_range(boundaries.len());
            let b = rng.gen_range(boundaries.len());
            let (i_from, i_to) = if a <= b { (a, b) } else { (b, a) };
            let u16_from = boundaries[i_from];
            let u16_to = boundaries[i_to];
            let byte_from = model.char_indices().nth(i_from).map_or(model.len(), |(idx, _)| idx);
            let byte_to = model.char_indices().nth(i_to).map_or(model.len(), |(idx, _)| idx);
            let ins = inserts[rng.gen_range(inserts.len())];
            let expected_slice = model[byte_from..byte_to].to_owned();

            let tx = SourceTransaction {
                expected_version: doc.version(),
                patches: vec![SourcePatch {
                    from: u16_from,
                    to: u16_to,
                    insert: ins.to_owned(),
                    expected: Some(expected_slice),
                }],
            };
            let update = doc.apply(&tx).expect("valid randomized patch must succeed");
            doc = update.document;
            model.replace_range(byte_from..byte_to, ins);

            assert_eq!(doc.text(), model, "seed={seed} step={step} text divergence");
            assert_eq!(doc.to_bytes(), model.as_bytes(), "seed={seed} step={step} byte divergence");
        }
    }
}

/// Covers historical commit a5dddcf6 (signed negative/zero/positive SyncTeX rule widths).
#[test]
fn synctex_reverse_search_handles_signed_widths_and_rejects_out_of_bounds_queries() {
    let mut rng = Rng(0x51a7_3c00_1234_5678);
    let raw = concat!(
        "SyncTeX Version:1\n",
        "Input:1:main.tex\n",
        "Output:main.pdf\n",
        "Magnification:1000\n",
        "Unit:1\n",
        "X Offset:0\n",
        "Y Offset:0\n",
        "Content:\n",
        "{1\n",
        "r1,10:100000,200000:-422052,150000,0\n",
        "r1,20:500000,600000:0,120000,0\n",
        "r1,30:800000,900000:350000,180000,0\n",
        "}1\n",
        "Postamble:\n",
        "Count:3\n",
        "Post scriptum:\n"
    );
    let index = SynctexIndex::parse(raw.as_bytes()).expect("signed widths must parse");

    // Verify invalid/non-finite/oversized query coordinates are rejected
    assert_eq!(index.inverse_search(1, f64::NAN, 0.0), None);
    assert_eq!(index.inverse_search(1, 1e13, 0.0), None);

    // Interior points of the negative-width interval [100000 - 422052, 100000] = [-322052, 100000]
    for _ in 0..50 {
        let frac = (rng.next_u64() as f64) / (u64::MAX as f64);
        let x_sp = -322_052.0 + frac * 422_052.0;
        let x_pt = x_sp / 65_536.0;
        let y_pt = 150_000.0 / 65_536.0;
        let hit = index
            .inverse_search(1, x_pt, y_pt)
            .expect("must hit a source record inside negative-width box");
        assert_eq!(hit.line, 10);
        assert_eq!(hit.path, "main.tex");
    }
}
