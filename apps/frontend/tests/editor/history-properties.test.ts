// SPDX-License-Identifier: Apache-2.0
// Property-based invariant tests derived from historical fixes and Priority 3 optimizations.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SourceDocument, parseSource } from '../../src/features/document-core/core.ts';
import { createSourceState, sourcePatchTransaction, sourceState } from '../../src/features/source-editor/state.ts';
import { EditorState } from 'prosemirror-state';
import {
	advanceVisual,
	prepareVisualEdit,
	projectedBlockAt,
	projectedBlockCount,
	projectedCellBoundAt,
	projectedSegmentsAt,
	projectVisual
} from '../../src/features/visual-editor/schema.ts';
import { formatTransaction } from '../../src/features/source-editor/format.ts';
import { planBilingualPatches, planDefaultBilingualPatches } from '../../src/features/compile/document-language.ts';
import { planDocumentDatePatches, readDocumentDate, numericDatePreview, DATE_VALUES } from '../../src/features/compile/document-date.ts';
import { planPageMarginPatches, planFooterSpacePatch, readPageMargins } from '../../src/features/compile/page-margins.ts';
import { codeSource, parseCodeContent, CODE_LANGUAGES } from '../../src/features/code/source.ts';
import { planCodeWrappingPatches, mergePreparationPatches } from '../../src/features/code/wrapping.ts';
import { previewStatus } from '../../src/features/compile/preview-status.ts';
import { diagnosticSpan } from '../../src/features/compile/diagnostic-span.ts';
import { MATH_CATALOG } from '../../src/features/math/catalog.ts';
import { createTable, parseTable, tableSource } from '../../src/features/tables/source.ts';

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function applyPatches(doc: SourceDocument, patches: readonly { from: number; to: number; insert: string; expected?: string }[]): SourceDocument {
	if (patches.length === 0) return doc;
	return doc.apply({ expectedVersion: doc.version, patches }).document;
}

// Priority 3 + Historical Visual Editor Fixes (c732c108, aff6081c, 67c38237, 04628285, f705da94, c006b3aa, 93fa5cc2)
test('Property: lazy tail-shifted VisualProjection matches eager reparse across randomized Unicode/CRLF edit sequences', () => {
	const rand = mulberry32(0x5eed2026);
	const alphabets = ['a', 'Z', '0', ' ', '雪', '繁', '𠀀', 'é', '\u00A0'];
	const blockKinds = [
		(i: number) => `\\section{標題 ${i}}`,
		(i: number) => `\\subsection{Sub ${i} 𠀀}`,
		(i: number) => `段落 ${i} text alpha beta.`,
		(i: number) => `\\begin{abstract}\n摘要 ${i} content.\n\\end{abstract}`
	];

	for (let seed = 0; seed < 8; seed++) {
		const cellCount = 12 + Math.floor(rand() * 30);
		const eol = seed % 2 === 0 ? '\n' : '\r\n';
		const bom = seed % 3 === 0 ? '\uFEFF' : '';
		const body = Array.from({ length: cellCount }, (_, i) => blockKinds[i % blockKinds.length]!(i)).join(eol + eol);
		let doc = SourceDocument.open(new TextEncoder().encode(`${bom}\\documentclass{article}${eol}\\begin{document}${eol}${body}${eol}\\end{document}${eol}`));
		let visual = projectVisual(doc, parseSource(doc));
		let pmState = EditorState.create({ doc: visual.viewDocument ?? visual.document });

		for (let step = 0; step < 25; step++) {
			const count = projectedBlockCount(visual);
			assert.ok(count > 0);
			const cellIndex = Math.floor(rand() * count);
			const block = projectedBlockAt(visual, cellIndex);
			if (!block || block.type.name !== 'source_block') continue;

			// Compute PM document offset of this block and pick a valid UTF-16 scalar boundary
			let blockStart = 0;
			for (let k = 0; k < cellIndex; k++) blockStart += pmState.doc.child(k).nodeSize;
			const blockNode = pmState.doc.child(cellIndex);
			const textContent = blockNode.textContent;
			const validOffsets = [0];
			for (let u = 0; u < textContent.length; ) {
				const cp = textContent.codePointAt(u)!;
				u += cp > 0xffff ? 2 : 1;
				validOffsets.push(u);
			}
			const localOffset = validOffsets[Math.floor(rand() * validOffsets.length)]!;
			const viewPos = blockStart + 1 + localOffset;
			const insertText = Array.from(
				{ length: 1 + Math.floor(rand() * 4) },
				() => alphabets[Math.floor(rand() * alphabets.length)]!
			).join('');

			const tr = pmState.tr.insertText(insertText, viewPos, viewPos);
			const prepared = prepareVisualEdit(doc, visual, tr);
			if (prepared.patches.length === 0) continue;

			const prevDoc = doc;
			const nextUpdate = doc.apply({
				expectedVersion: doc.version,
				patches: prepared.patches
			});
			const nextDoc = nextUpdate.document;
			visual = advanceVisual(prevDoc, visual, tr, nextDoc, prepared);
			doc = nextDoc;
			pmState = pmState.apply(tr);

			// Verify bit-for-bit parity with eager full reparse across BOTH lazy helpers and materialized .document/.cellBounds
			const eager = projectVisual(doc, parseSource(doc));
			assert.equal(projectedBlockCount(visual), eager.document.childCount, `seed=${seed} step=${step} block count`);
			assert.equal(visual.version, doc.version);
			assert.notEqual(doc.version, prevDoc.version);

			for (let idx = 0; idx < eager.document.childCount; idx++) {
				const lb = projectedBlockAt(visual, idx)!;
				const eb = eager.document.child(idx);
				assert.equal(lb.type.name, eb.type.name, `seed=${seed} step=${step} cell=${idx} type`);
				assert.equal(lb.textContent, eb.textContent, `seed=${seed} step=${step} cell=${idx} text`);
				assert.equal(lb.attrs.from, eb.attrs.from, `seed=${seed} step=${step} cell=${idx} from`);
				assert.equal(lb.attrs.to, eb.attrs.to, `seed=${seed} step=${step} cell=${idx} to`);
				assert.equal(lb.attrs.editFrom, eb.attrs.editFrom, `seed=${seed} step=${step} cell=${idx} editFrom`);
				assert.equal(lb.attrs.editTo, eb.attrs.editTo, `seed=${seed} step=${step} cell=${idx} editTo`);

				const lBound = projectedCellBoundAt(visual, idx);
				const eBound = eager.cellBounds?.[idx] ?? null;
				assert.deepEqual(lBound, eBound, `seed=${seed} step=${step} cell=${idx} cellBound`);

				const lSegs = projectedSegmentsAt(visual, idx);
				const eSegs = eager.segments?.[idx] ?? null;
				assert.equal(lSegs?.length ?? null, eSegs?.length ?? null, `seed=${seed} step=${step} cell=${idx} seg count`);
			}
			// Verify lazy getter materialization matches eager doc exactly
			assert.ok(visual.document.eq(eager.document), `seed=${seed} step=${step} materialized document eq`);
		}
	}
});

// Commit 620364f2: text formatting inside abstract content
test('Property (620364f2): formatting commands inside abstract preserve document wrapper and toggle cleanly', () => {
	const phrases = ['Alpha beta gamma', '繁體中文摘要內容', 'Mixed 𠀀 text 123'];
	const kinds = ['strong', 'em', 'underline'] as const;

	for (const phrase of phrases) {
		for (const kind of kinds) {
			const raw = `\\documentclass{article}\n\\begin{document}\n\\begin{abstract}\n${phrase}\n\\end{abstract}\n\\end{document}\n`;
			const doc = SourceDocument.open(new TextEncoder().encode(raw));
			const parsed = parseSource(doc);
			const state = createSourceState(doc);
			const start = raw.indexOf(phrase);
			const end = start + phrase.length;
			const tr = formatTransaction(state, parsed, kind, {
				documentId: doc.documentId,
				version: doc.version,
				from: start,
				to: end
			});
			assert.ok(tr, `formatTransaction should return a transaction for ${kind}`);
			const nextDoc = tr.state.field(sourceState).projection.document;
			const nextText = nextDoc.read();
			assert.ok(nextText.includes('\\begin{abstract}'), 'abstract opening preserved');
			assert.ok(nextText.includes('\\end{abstract}'), 'abstract closing preserved');
			assert.ok(nextText.includes(phrase), 'formatted phrase preserved');
			const reparsed = parseSource(nextDoc);
			assert.equal(reparsed.issues.length, 0, 'formatted abstract parses with zero issues');
		}
	}
});

// Commits a5dddcf6, 04628285, 67c38237: bilingual CJK preamble idempotence & authoritativeness
test('Property (a5dddcf6/04628285/67c38237): bilingual preamble planning is idempotent and respects existing CJK configs', () => {
	const classes = ['article', 'report', 'book'];
	const existingCjk = ['ctex', 'xeCJK', 'luatexja', 'CJKutf8'];
	const eols = ['\n', '\r\n'];

	for (const cls of classes) {
		for (const eol of eols) {
			const src = `\\documentclass{${cls}}${eol}\\begin{document}${eol}繁體中文測試${eol}\\end{document}${eol}`;
			const doc = SourceDocument.open(new TextEncoder().encode(src));
			const p1 = planDefaultBilingualPatches(doc);
			assert.ok(p1.length > 0, `standard ${cls} with Han text should plan bilingual patch`);
			const doc1 = applyPatches(doc, p1);
			const p2 = planDefaultBilingualPatches(doc1);
			assert.deepEqual(p2, [], 'second bilingual planning pass must be strictly idempotent');
			const p3 = planBilingualPatches(doc1);
			assert.deepEqual(p3, [], 'explicit bilingual planning after default must be idempotent');

			// ASCII-only or comment-only Han must not inject CJK packages
			const commentOnly = `\\documentclass{${cls}}${eol}% 中文註解${eol}\\begin{document}${eol}ASCII only${eol}\\end{document}${eol}`;
			const commentDoc = SourceDocument.open(new TextEncoder().encode(commentOnly));
			assert.deepEqual(planDefaultBilingualPatches(commentDoc), [], 'comment-only Han must not trigger bilingual injection');

			// Existing CJK package remains authoritative
			for (const pkg of existingCjk) {
				const custom = `\\documentclass{${cls}}${eol}\\usepackage{${pkg}}${eol}\\begin{document}${eol}繁體中文${eol}\\end{document}${eol}`;
				const customDoc = SourceDocument.open(new TextEncoder().encode(custom));
				assert.deepEqual(planBilingualPatches(customDoc), [], `existing ${pkg} must remain authoritative`);
			}
		}
	}
});

// Commit 3ce50dc9: document date planning round-trip and idempotence
test('Property (3ce50dc9): document date modes round-trip and stabilize on second pass', () => {
	const modes = ['none', 'iso', 'slash', 'day-first', 'document'] as const;
	const sampleDate = new Date(2026, 2, 5); // 2026-03-05 (single-digit month & day)
	for (const mode of modes) {
		const base = SourceDocument.open(new TextEncoder().encode('\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n'));
		const patches1 = planDocumentDatePatches(base, mode);
		const doc1 = applyPatches(base, patches1);
		assert.deepEqual(readDocumentDate(doc1), { mode, implicit: false });
		assert.deepEqual(planDocumentDatePatches(doc1, mode), [], `date mode ${mode} must be idempotent`);
		const preview = numericDatePreview(`\\date{${DATE_VALUES[mode]}}`, sampleDate);
		if (mode === 'iso') assert.equal(preview, '2026-03-05');
		if (mode === 'slash') assert.equal(preview, '2026/03/05');
		if (mode === 'day-first') assert.equal(preview, '05/03/2026');
		if (mode === 'none' || mode === 'document') assert.equal(preview, null);
	}
});

// Commit 87e58e09: page-margins idempotence, round-trip, and footer space guard
test('Property (87e58e09): page margin planning round-trips and is idempotent across valid cm bounds', () => {
	const rand = mulberry32(0x1a2b3c4d);
	const templates = [
		'\\documentclass{article}\n\\begin{document}\nBody\n\\end{document}\n',
		'\\documentclass{article}\n\\usepackage{geometry}\n\\begin{document}\nBody\n\\end{document}\n',
		'\\documentclass{article}\n\\usepackage[a4paper,margin=1.5cm]{geometry}\n\\begin{document}\nBody\n\\end{document}\n'
	];
	for (const tpl of templates) {
		for (let i = 0; i < 15; i++) {
			const margins = {
				top: Number((0.5 + rand() * 4.5).toFixed(2)),
				bottom: Number((0.5 + rand() * 4.5).toFixed(2)),
				left: Number((0.5 + rand() * 4.5).toFixed(2)),
				right: Number((0.5 + rand() * 4.5).toFixed(2))
			};
			const doc = SourceDocument.open(new TextEncoder().encode(tpl));
			const p1 = planPageMarginPatches(doc.read(), margins);
			const doc1 = applyPatches(doc, p1);
			const read1 = readPageMargins(doc1.read());
			assert.equal(read1.explicit, true);
			assert.ok(Math.abs(read1.margins.top - margins.top) < 1e-6);
			assert.ok(Math.abs(read1.margins.bottom - margins.bottom) < 1e-6);
			assert.ok(Math.abs(read1.margins.left - margins.left) < 1e-6);
			assert.ok(Math.abs(read1.margins.right - margins.right) < 1e-6);
			// Second application with same margins is idempotent
			assert.deepEqual(planPageMarginPatches(doc1.read(), margins), []);
			// Footer space patch is never needed after planPageMarginPatches
			assert.deepEqual(planFooterSpacePatch(doc1.read()), []);
		}
	}
});

// Commit 87e58e09 & 3ce50dc9: code source serialization, end-delimiter rejection, wrapping idempotence
test('Property (87e58e09/3ce50dc9): code serialization rejects end delimiters and code wrapping is idempotent', () => {
	const forbidden = ['\\end{verbatim}', '\\end{verbatim*}', '\\end{lstlisting}', 'prefix \\end{lstlisting} suffix'];
	for (const payload of forbidden) {
		assert.throws(() => codeSource(payload, false, 'text'), /CODE_END_DELIMITER/);
	}
	for (const [lang] of CODE_LANGUAGES.slice(0, 12)) {
		const sample = `const x = 1; // ${lang}\nprint("繁體中文")`;
		const serialized = codeSource(sample, false, lang);
		const inner = serialized.slice(serialized.indexOf('['), serialized.lastIndexOf('\\end{lstlisting}'));
		const parsed = parseCodeContent(inner, 'lstlisting');
		assert.deepEqual(parsed, { code: sample, language: lang });

		const doc = SourceDocument.open(
			new TextEncoder().encode(`\\documentclass{article}\n\\begin{document}\n${serialized}\n\\end{document}\n`)
		);
		const wrap1 = planCodeWrappingPatches(doc);
		const doc1 = applyPatches(doc, wrap1);
		assert.deepEqual(planCodeWrappingPatches(doc1), [], `code wrapping must be idempotent for ${lang}`);
	}
	assert.throws(
		() => mergePreparationPatches([{ from: 0, to: 5, insert: 'a' }], [{ from: 3, to: 8, insert: 'b' }]),
		/CODE_PREPARATION_OVERLAP/
	);
});

// Commit 06b0e494, f954bc29, debeee1d: preview status & diagnostic span identity invariants
test('Property (06b0e494/f954bc29/debeee1d): previewStatus and diagnosticSpan enforce exact document/version/path identity', () => {
	const doc = SourceDocument.open(new TextEncoder().encode('line 1\r\nline 2 繁體\nline 3'));
	const id = {
		runId: 'run-1',
		workspaceId: 'ws-1',
		documentId: doc.documentId,
		documentVersion: doc.version,
		entryPath: 'main.tex',
		savedRevision: 'rev-1'
	};
	assert.equal(previewStatus(doc, 'main.tex', null), 'external');
	assert.equal(previewStatus(doc, 'main.tex', id), 'current');
	assert.equal(previewStatus(doc, 'other.tex', id), 'stale');
	assert.equal(previewStatus(doc, 'main.tex', { ...id, documentVersion: doc.version + 1 }), 'stale');

	for (let line = 1; line <= 3; line++) {
		const span = diagnosticSpan(doc, 'main.tex', id, {
			severity: 'error',
			message: 'err',
			path: 'main.tex',
			line,
			column: null
		});
		assert.ok(span !== null);
		assert.ok(span.from >= 0 && span.to >= span.from && span.to <= doc.length);
	}
	assert.equal(diagnosticSpan(doc, 'main.tex', id, { severity: 'error', message: 'err', path: 'main.tex', line: 0, column: null }), null);
	assert.equal(diagnosticSpan(doc, 'main.tex', id, { severity: 'error', message: 'err', path: 'main.tex', line: 4, column: null }), null);
	assert.equal(diagnosticSpan(doc, 'main.tex', id, { severity: 'error', message: 'err', path: 'chapter.tex', line: 1, column: null }), null);
});

// Commit 4563bebf & bd6e6749: math catalog totality & table draft roundtrip invariants
test('Property (4563bebf/bd6e6749): math catalog templates are non-empty and tables round-trip across dimensions', () => {
	assert.ok(MATH_CATALOG.length > 0);
	const allItems = MATH_CATALOG.flatMap((g) => g.items);
	assert.ok(allItems.length > 50);
	for (const item of allItems) {
		assert.ok(item.latex.trim().length > 0, `empty latex in ${item.id}`);
		assert.ok(item.labelZh.trim().length > 0 && item.labelEn.trim().length > 0, `missing localized labels in ${item.id}`);
	}

	const rand = mulberry32(0x7ab1e5);
	for (let rows = 1; rows <= 5; rows++) {
		for (let cols = 1; cols <= 5; cols++) {
			const draft = createTable(rows, cols);
			const filled = {
				...draft,
				cells: draft.cells.map((_, i) => `R${Math.floor(i / cols)}C${i % cols}_${Math.floor(rand() * 99)}`)
			};
			const tex = tableSource(filled);
			const reparsed = parseTable(tex);
			assert.ok(reparsed !== null, `parseTable must accept generated ${rows}x${cols} table`);
			assert.equal(reparsed.rows, rows);
			assert.equal(reparsed.columns, cols);
			assert.deepEqual(reparsed.cells, filled.cells);
		}
	}
});

test('batch edit order preserves visual anchors, Unicode and immutable source receipts', () => {
	for (const count of [1, 7, 129, 300]) {
		const source = SourceDocument.open(new TextEncoder().encode(
			'\\documentclass{article}\r\n\\begin{document}\r\n' + '\\par\r\nCell body\r\n'.repeat(count) + '\\end{document}\r\n'));
		const visual = projectVisual(source, parseSource(source));
		const state = EditorState.create({ doc: visual.viewDocument ?? visual.document });
		const starts: number[] = [];
		state.doc.forEach((node, offset) => { if (node.textContent === 'Cell body') starts.push(offset + 1); });
		assert.equal(starts.length, count);
		for (const reverse of [true, false]) {
			const tr = state.tr;
			const edits = starts.map((start, i) => ({ start, text: i % 2 ? '雪' : '𠀀' }));
			for (const { start, text } of reverse ? edits.reverse() : edits) {
				const pos = tr.mapping.map(start);
				tr.insertText(text, pos, pos + 1);
			}
			const prepared = prepareVisualEdit(source, visual, tr);
			const { document, change } = source.apply({ expectedVersion: 0, patches: prepared.patches });
			const advanced = advanceVisual(source, visual, tr, document, prepared);
			const eager = projectVisual(document, parseSource(document));
			let i = 0;
			assert.equal(document.read(), source.read().replaceAll('Cell body', () => (i++ % 2 ? '雪' : '𠀀') + 'ell body'));
			assert.ok(advanced.document.eq(eager.document));
			assert.deepEqual(advanced.cellBounds, eager.cellBounds);
			assert.ok(Object.isFrozen(change) && Object.isFrozen(change.patches) && change.patches.every(Object.isFrozen));
			assert.deepEqual(change.patches, prepared.patches);
		}
	}
});
