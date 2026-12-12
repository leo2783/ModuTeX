import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import {
	createSvelteClientHarness,
	drainUnmount,
	installPointerEventPolyfill,
	settleClient,
	toPosixPath
} from '../helpers/svelte-client-harness.ts';
import type { SourceDocument } from '../../src/features/document-core/core.ts';
import type { DiagnosticNavigationRequest } from '../../src/features/source-editor/diagnostics.ts';

interface HarnessProps {
	readonly document: SourceDocument;
	readonly active?: boolean;
	readonly saving?: boolean;
	readonly diagnosticNavigation?: DiagnosticNavigationRequest | null;
}

const sourceViewFile = toPosixPath(new URL('../../src/features/source-editor/SourceView.svelte', import.meta.url));
const diagnosticsFile = toPosixPath(new URL('../../src/features/source-editor/diagnostics.ts', import.meta.url));
const documentCoreFile = toPosixPath(new URL('../../src/features/document-core/core.ts', import.meta.url));

const sharedHarness = await createSvelteClientHarness<{
	SourceDocument: typeof import('../../src/features/document-core/core.ts').SourceDocument;
	SourceViewHarness: unknown;
	EditorView: { findFromDOM(node: Node): any };
}>({
	prefix: 'diagnostic-navigation-client-',
	bundleName: 'diagnostic-navigation-client.mjs',
	html: '<!doctype html><html><body></body></html>',
	pretendToBeVisual: true,
	workerFormat: 'es',
	dedupe: ['svelte', '@codemirror/state', '@codemirror/view'],
	files: {
		'SourceViewHarness.svelte': `<script lang="ts">
	import SourceView from ${JSON.stringify(sourceViewFile)};
	import type { SourceDocument } from '../../src/features/document-core/core.ts';
	import type { DiagnosticNavigationRequest } from ${JSON.stringify(diagnosticsFile)};
	let { document: initialDocument, onController }: {
		document: SourceDocument;
		onController: (c: { setProps: (next: { document?: SourceDocument; active?: boolean; saving?: boolean; diagnosticNavigation?: DiagnosticNavigationRequest | null }) => void }) => void;
	} = $props();
	let currentDocument = $state.raw(initialDocument), active = $state(true), saving = $state(false);
	let diagnosticNavigation = $state<DiagnosticNavigationRequest | null>(null);
	let diagnosticSequence = 0, callbackCount = $state(0);
	const record = () => { callbackCount++; };
	function navigateToDiagnostic() {
		diagnosticNavigation = { location: { line: 2, utf16Column: 1 }, documentId: currentDocument.documentId, documentVersion: currentDocument.version, sequence: ++diagnosticSequence };
	}
	onController({ setProps(next) {
		if (next.document !== undefined) currentDocument = next.document;
		if (next.active !== undefined) active = next.active;
		if (next.saving !== undefined) saving = next.saving;
		if ('diagnosticNavigation' in next) diagnosticNavigation = next.diagnosticNavigation ?? null;
	} });
</script>
<button type="button" data-diagnostic-trigger onclick={navigateToDiagnostic}>Navigate to diagnostic</button>
{#key currentDocument.documentId}
	<SourceView document={currentDocument} label="diagnostic.tex" {active} {saving} savedVersion={null}
		{diagnosticNavigation} locale="en"
		onChange={record} onRejected={record} onVisualRejected={record} onProjection={record} onParserFailure={record} />
{/key}`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import { EditorView } from '@codemirror/view';
import { SourceDocument } from ${JSON.stringify(documentCoreFile)};
import SourceViewHarness from ${JSON.stringify(filePath('SourceViewHarness.svelte'))};
export { mount, unmount, flushSync, tick, EditorView, SourceViewHarness, SourceDocument };\n`,
	setupDom: (d, prev) => {
		const rect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) });
		const restorers: Array<() => void> = [];
		const patch = (target: object, key: string, desc: PropertyDescriptor) => {
			const old = Object.getOwnPropertyDescriptor(target, key);
			restorers.push(() => { if (old) Object.defineProperty(target, key, old); else Reflect.deleteProperty(target, key); });
			Object.defineProperty(target, key, { configurable: true, ...desc });
		};
		for (const proto of [d.window.Element.prototype, d.window.Range.prototype]) {
			patch(proto, 'getBoundingClientRect', { value: rect });
			patch(proto, 'getClientRects', { value: () => [rect()] });
		}
		patch(d.window.Element.prototype, 'scrollIntoView', { value() {} });
		for (const [k, v] of [['clientWidth', 800], ['clientHeight', 600], ['offsetWidth', 800], ['offsetHeight', 600], ['scrollWidth', 800], ['scrollHeight', 600]] as const) {
			patch(d.window.HTMLElement.prototype, k, { get: () => v });
		}
		installPointerEventPolyfill(d.window, prev, true);
		return () => { for (const restore of restorers.reverse()) restore(); };
	}
});
const { dom, client: runtime } = sharedHarness;
after(() => sharedHarness.dispose());

const openDoc = (text: string) => runtime.SourceDocument.open(new TextEncoder().encode(text));
const diagnostic = (source: SourceDocument, sequence: number, line: number, utf16Column: number | null): DiagnosticNavigationRequest =>
	({ location: { line, utf16Column }, documentId: source.documentId, documentVersion: source.version, sequence });

function modeButton(label: string): HTMLButtonElement {
	const button = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('.modes button'))
		.find((candidate) => candidate.getAttribute('aria-label') === label)!;
	assert.ok(button);
	button.focus();
	return button;
}

async function createHarness(source: SourceDocument) {
	const container = dom.window.document.createElement('div');
	container.className = 'diagnostic-test-harness';
	dom.window.document.body.appendChild(container);
	let component: unknown = null;
	let controller: { setProps: (next: Partial<HarnessProps>) => void } | null = null;
	let cleaned = false;
	const cleanup = async () => {
		if (cleaned) return;
		cleaned = true;
		const mounted = component;
		component = null;
		try { if (mounted) await drainUnmount(runtime, mounted); } finally { container.remove(); }
	};
	try {
		component = runtime.mount(runtime.SourceViewHarness, {
			target: container,
			props: { document: source, onController: (value: { setProps: (next: Partial<HarnessProps>) => void }) => { controller = value; } }
		});
		await settleClient(runtime, 1);
		if (!controller) throw new Error('SourceView harness controller was not initialized');
		if (!container.querySelector('.cm-editor')) throw new Error('SourceView did not mount CodeMirror');
		const ctrl: { setProps: (next: Partial<HarnessProps>) => void } = controller;
		return {
			container, runtime,
			setProps: (next: Partial<HarnessProps>) => { ctrl.setProps(next); runtime.flushSync(); },
			getView: () => {
				const node = container.querySelector<HTMLElement>('.cm-editor')!;
				assert.ok(node, 'CodeMirror editor must be mounted');
				const view = runtime.EditorView.findFromDOM(node);
				assert.ok(view, 'CodeMirror public DOM lookup must find the mounted view');
				return view;
			},
			settle: () => settleClient(runtime, 4),
			cleanup
		};
	} catch (error) {
		try { await cleanup(); } catch { /* Preserve mount error. */ }
		throw error;
	}
}

const selText = (view: any) => view.state.doc.sliceString(view.state.selection.main.from, view.state.selection.main.to);

test('mounted SourceView maps normalized UTF-16 positions through BOM and CRLF and reveals/focuses from visual mode', { timeout: 180_000 }, async () => {
	const sourceText = '\uFEFFfirst\r\nconst 中\ud840\udc00x = 1;\r\nlast';
	const source = openDoc(sourceText);
	const h = await createHarness(source);
	try {
		await h.settle();
		modeButton('Visual').click();
		await h.settle();
		assert.equal(dom.window.document.querySelector<HTMLElement>('.source')?.hidden, true);
		assert.equal(h.getView().hasFocus, false);

		h.setProps({ diagnosticNavigation: diagnostic(source, 1, 2, 10) });
		await h.settle();
		const view = h.getView();
		const from = view.state.doc.line(2).from + 'const 中\ud840\udc00'.length;
		assert.equal(selText(view), 'x');
		assert.equal(view.state.selection.main.from, from);
		assert.equal(view.state.selection.main.to, from + 1);
		assert.equal(view.hasFocus, true);
		assert.equal(dom.window.document.querySelector<HTMLElement>('.source')?.hidden, false);
		assert.equal(dom.window.document.querySelector<HTMLElement>('.visual')?.hidden, true);
		assert.deepEqual(source.toBytes(), new TextEncoder().encode(sourceText));
	} finally { await h.cleanup(); }
});

test('mounted SourceView focuses the editor when navigation originates from its diagnostic button', { timeout: 180_000 }, async () => {
	const h = await createHarness(openDoc('first\nsecond\nlast'));
	try {
		await h.settle();
		const trigger = h.container.querySelector<HTMLButtonElement>('[data-diagnostic-trigger]')!;
		trigger.focus(); trigger.click();
		await h.settle();
		const view = h.getView();
		const line = view.state.doc.line(2);
		assert.equal(view.state.selection.main.from, line.from);
		assert.equal(view.state.selection.main.to, line.from + 1);
		assert.equal(view.hasFocus, true);
		assert.ok(view.dom.contains(view.dom.ownerDocument.activeElement));
	} finally { await h.cleanup(); }
});

test('mounted SourceView preserves newer external input focus during queued diagnostic navigation', { timeout: 180_000 }, async () => {
	const source = openDoc('first\nsecond\nlast');
	const h = await createHarness(source);
	try {
		await h.settle();
		const view = h.getView();
		const input = dom.window.document.createElement('input');
		input.type = 'text';
		h.container.append(input);

		h.setProps({ diagnosticNavigation: diagnostic(source, 1, 2, 3) });
		const line = view.state.doc.line(2);
		const expectedSelection = { from: line.from + 2, to: line.from + 3 };
		assert.deepEqual({ from: view.state.selection.main.from, to: view.state.selection.main.to }, expectedSelection);
		assert.equal(selText(view), 'c');

		input.focus();
		await h.settle();
		assert.deepEqual({ from: view.state.selection.main.from, to: view.state.selection.main.to }, expectedSelection);
		assert.strictEqual(dom.window.document.activeElement, input);
		assert.equal(view.hasFocus, false);

		input.blur();
		h.setProps({ active: false });
		h.setProps({ active: true });
		await h.settle();
		assert.deepEqual({ from: view.state.selection.main.from, to: view.state.selection.main.to }, expectedSelection);
		assert.equal(view.hasFocus, false, 'a cancelled request must not reclaim focus later');
	} finally { await h.cleanup(); }
});

test('mounted SourceView does not steal focus after a newer editor selection supersedes diagnostic navigation before tick', { timeout: 180_000 }, async () => {
	const source = openDoc('first\nsecond\nlast');
	const h = await createHarness(source);
	try {
		await h.settle();
		const view = h.getView();
		view.contentDOM.blur();
		h.setProps({ diagnosticNavigation: diagnostic(source, 1, 2, 1) });
		assert.equal(selText(view), 's');
		assert.equal(view.state.selection.main.from, view.state.doc.line(2).from);
		const replacement = view.state.doc.line(1).from + 2;
		view.dispatch({ selection: { anchor: replacement } });
		const button = modeButton('Source');
		await h.settle();
		assert.equal(view.state.selection.main.from, replacement);
		assert.equal(view.state.selection.main.to, replacement);
		assert.equal(view.hasFocus, false);
		assert.strictEqual(dom.window.document.activeElement, button);
		assert.deepEqual(source.toBytes(), new TextEncoder().encode('first\nsecond\nlast'));
	} finally { await h.cleanup(); }
});

test('mounted SourceView selects a line without a normalized column and ignores invalid coordinates without changing visual mode', { timeout: 180_000 }, async () => {
	const source = openDoc('\uFEFFfirst\r\n資料\ud840\udc00\r\nlast');
	const h = await createHarness(source);
	try {
		await h.settle();
		h.setProps({ diagnosticNavigation: diagnostic(source, 1, 2, null) });
		await h.settle();
		const view = h.getView();
		const line = view.state.doc.line(2);
		assert.equal(view.state.selection.main.from, line.from);
		assert.equal(view.state.selection.main.to, line.to);
		assert.equal(view.state.doc.sliceString(line.from, line.to), '資料\ud840\udc00');
		assert.equal(view.hasFocus, true);

		modeButton('Visual').click();
		await h.settle();
		const prevSel = { from: view.state.selection.main.from, to: view.state.selection.main.to };
		assert.equal(view.hasFocus, false);
		let sequence = 2;
		for (const [l, c] of [[0, 1], [99, null], [2, 0], [2, 6], [2, 4]] as const) {
			h.setProps({ diagnosticNavigation: diagnostic(source, sequence++, l, c) });
			await h.settle();
			assert.deepEqual({ from: view.state.selection.main.from, to: view.state.selection.main.to }, prevSel);
			assert.equal(view.hasFocus, false);
			assert.equal(dom.window.document.querySelector<HTMLElement>('.source')?.hidden, true);
		}
	} finally { await h.cleanup(); }
});

test('mounted SourceView defers inactive/read-only requests, rejects replaced source identity, and cancels scheduled focus on unmount', { timeout: 180_000 }, async () => {
	const first = openDoc('\uFEFFalpha\r\nbeta'), second = openDoc('\uFEFFother\r\nnew');
	assert.notEqual(second.documentId, first.documentId);
	const h = await createHarness(first);
	try {
		await h.settle();
		let view = h.getView();
		h.setProps({ active: false, diagnosticNavigation: diagnostic(first, 1, 2, 1) });
		await h.settle();
		assert.equal(view.state.readOnly, true);
		assert.equal(view.state.selection.main.from, 0);
		assert.equal(view.hasFocus, false);

		h.setProps({ active: true });
		await h.settle();
		view = h.getView();
		assert.equal(selText(view), 'b');
		assert.equal(view.hasFocus, true);

		view.contentDOM.blur();
		h.setProps({ saving: true, diagnosticNavigation: diagnostic(first, 2, 1, 1) });
		await h.settle();
		assert.equal(view.state.readOnly, true);
		assert.equal(selText(view), 'b');
		assert.equal(view.hasFocus, false);
		h.setProps({ saving: false });
		await h.settle();
		assert.equal(selText(view), 'a');
		assert.equal(view.hasFocus, true);

		modeButton('Visual').click();
		await h.settle();
		h.setProps({ diagnosticNavigation: { location: { line: 2, utf16Column: 1 }, documentId: first.documentId, documentVersion: first.version + 1, sequence: 3 } });
		await h.settle();
		assert.equal(view.hasFocus, false);
		assert.equal(dom.window.document.querySelector<HTMLElement>('.source')?.hidden, true);

		h.setProps({ document: second });
		await h.settle();
		const oldView = view;
		view = h.getView();
		assert.notStrictEqual(view, oldView);
		assert.equal(view.state.doc.toString(), 'other\nnew');
		assert.equal(view.state.selection.main.from, 0);
		assert.equal(view.hasFocus, false);

		h.setProps({ diagnosticNavigation: diagnostic(second, 4, 2, 1) });
		await h.settle();
		view = h.getView();
		assert.equal(selText(view), 'n');
		assert.equal(view.hasFocus, true);

		view.contentDOM.blur();
		h.setProps({ diagnosticNavigation: diagnostic(second, 5, 1, 1) });
		runtime.flushSync();
		assert.equal(view.hasFocus, false);
		await h.cleanup();
		await h.settle();
		assert.equal(dom.window.document.querySelector('.cm-editor'), null);
		assert.equal(view.hasFocus, false, 'a queued focus must not run after the mounted editor is disposed');
	} finally { await h.cleanup(); }
});
