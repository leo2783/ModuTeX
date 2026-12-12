// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { SourceDocument, parseSource, type SourceSpan } from '../../src/features/document-core/core.ts';
import { projectVisual } from '../../src/features/visual-editor/schema.ts';
import type { VisualEditor } from '../../src/features/visual-editor/view.ts';
import { restoreGlobals } from './restore-globals.ts';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

const BASE_KEYS = ['window', 'document', 'navigator', 'MutationObserver', 'Node', 'HTMLElement', 'getComputedStyle'] as const;

export function createVisualDom(
	html = '<!doctype html><body><div id="target"></div></body>',
	extraKeys: readonly string[] = []
) {
	const dom = new JSDOM(html, { pretendToBeVisual: true });
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const key of [...BASE_KEYS, ...extraKeys]) {
		if (previous.has(key)) continue;
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value: key === 'getComputedStyle' ? dom.window.getComputedStyle.bind(dom.window) : dom.window[key]
		});
	}
	return {
		dom,
		target: dom.window.document.getElementById('target') as HTMLElement,
		get: (id: string) => dom.window.document.getElementById(id) as HTMLElement,
		restore() {
			dom.window.close();
			restoreGlobals(previous);
		}
	};
}

export function locateSourceBlock(view: VisualEditor, needle: string): { offset: number; text: string } {
	const matches: { offset: number; text: string }[] = [];
	view.view.state.doc.forEach((node, offset) => {
		if (node.type.name === 'source_block' && node.textContent.includes(needle)) {
			matches.push({ offset, text: node.textContent });
		}
	});
	assert.equal(matches.length, 1);
	return matches[0]!;
}

export function findProjectedAnchor(source: SourceDocument, type: string, rawSource: string): { from: number; to: number } {
	const fresh = projectVisual(source, parseSource(source));
	const matches: { from: number; to: number }[] = [];
	fresh.document.descendants((node) => {
		if (node.type.name === type && node.attrs.source === rawSource) {
			matches.push({ from: Number(node.attrs.from), to: Number(node.attrs.to) });
		}
	});
	assert.equal(matches.length, 1);
	return matches[0]!;
}

export function assertRawAndMathActions(
	target: HTMLElement,
	current: SourceDocument,
	rawActions: readonly { source: string; span: SourceSpan }[],
	equationActions: readonly { latex: string; inline: boolean; span: SourceSpan }[],
	rawSource: string,
	mathSource: string
) {
	const rawButton = target.querySelector('.visual-raw button') as HTMLButtonElement | null;
	const equationButton = target.querySelector('.visual-math:not(.visual-math-inline) button') as HTMLButtonElement | null;
	assert.ok(rawButton); assert.equal(rawButton.disabled, false); rawButton.click();
	assert.ok(equationButton); assert.equal(equationButton.disabled, false); equationButton.click();
	assert.equal(rawActions.length, 1);
	assert.equal(equationActions.length, 1);
	assert.equal(rawActions[0]!.source, rawSource);
	assert.deepEqual({ latex: equationActions[0]!.latex, inline: equationActions[0]!.inline }, { latex: 'x+y', inline: false });
	const freshRaw = findProjectedAnchor(current, 'raw_block', rawSource);
	const freshMath = findProjectedAnchor(current, 'math_block', mathSource);
	assert.deepEqual([rawActions[0]!.span.from, rawActions[0]!.span.to], [freshRaw.from, freshRaw.to]);
	assert.deepEqual([equationActions[0]!.span.from, equationActions[0]!.span.to], [freshMath.from, freshMath.to]);
	for (const span of [rawActions[0]!.span, equationActions[0]!.span]) {
		assert.equal(span.documentId, current.documentId);
		assert.equal(span.version, current.version);
	}
	assert.equal(current.read(rawActions[0]!.span.from, rawActions[0]!.span.to), rawSource);
	assert.equal(current.read(equationActions[0]!.span.from, equationActions[0]!.span.to), mathSource);
}
