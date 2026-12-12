import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createSvelteClientHarness, drainUnmount, settleClient, toPosixPath } from '../helpers/svelte-client-harness.ts';

type Pane = 'document' | 'pdf';
type Mode = 'wide' | 'narrow';
interface HarnessController {
	setMode(value: Mode): void; setPane(value: Pane): void; setRatio(value: number): void;
	getPane(): Pane; getRatio(): number; getDraft(): string;
}

const layoutFile = toPosixPath(new URL('../../src/components/WorkbenchLayout.svelte', import.meta.url));
const sharedHarness = await createSvelteClientHarness<{ WorkbenchLayoutHarness: unknown }>({
	prefix: 'workbench-layout-lifetime-',
	bundleName: 'workbench-layout-lifetime.mjs',
	html: '<!doctype html><html><body></body></html>',
	pretendToBeVisual: true,
	files: {
		'WorkbenchLayoutHarness.svelte': `<script lang="ts">
	import WorkbenchLayout from ${JSON.stringify(layoutFile)};
	type Pane = 'document' | 'pdf'; type Mode = 'wide' | 'narrow';
	let { onController }: { onController: (c: {
		setMode(v: Mode): void; setPane(v: Pane): void; setRatio(v: number): void;
		getPane(): Pane; getRatio(): number; getDraft(): string;
	}) => void } = $props();
	let mode = $state<Mode>('wide'), activePane = $state<Pane>('document'), splitRatio = $state(0.5), draft = $state('initial draft');
	onController({
		setMode: (v) => { mode = v; }, setPane: (v) => { activePane = v; }, setRatio: (v) => { splitRatio = v; },
		getPane: () => activePane, getRatio: () => splitRatio, getDraft: () => draft
	});
</script>
<WorkbenchLayout forceMode={mode} bind:activePane bind:splitRatio>
	{#snippet sidebarContent()}<aside><button id="sidebar-control" type="button">Sidebar control</button></aside>{/snippet}
	{#snippet editor({ active, hidden, inert })}<section id="editor-content" data-active={active} {hidden} {inert}><textarea id="draft" bind:value={draft}></textarea></section>{/snippet}
	{#snippet preview({ active, hidden, inert })}<section id="preview-content" data-active={active} {hidden} {inert}>PDF preview</section>{/snippet}
</WorkbenchLayout>`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import WorkbenchLayoutHarness from ${JSON.stringify(filePath('WorkbenchLayoutHarness.svelte'))};
export { mount, unmount, flushSync, tick, WorkbenchLayoutHarness };\n`
});
const { dom, client: runtime } = sharedHarness;
after(() => sharedHarness.dispose());

async function createHarness() {
	const container = dom.window.document.createElement('div');
	container.className = 'workbench-test-harness';
	dom.window.document.body.appendChild(container);
	let component: unknown = null;
	let controller: HarnessController | null = null;
	let cleaned = false;
	const cleanup = async () => {
		if (cleaned) return;
		cleaned = true;
		const mounted = component;
		component = null;
		try { if (mounted) await drainUnmount(runtime, mounted); } finally { container.remove(); }
	};
	try {
		component = runtime.mount(runtime.WorkbenchLayoutHarness, {
			target: container,
			props: { onController: (value: HarnessController) => { controller = value; } }
		});
		await settleClient(runtime, 1);
		if (!controller) throw new Error('WorkbenchLayout harness controller was not initialized');
		const ctrl: HarnessController = controller;
		return {
			container, runtime,
			setMode: (v: Mode) => { ctrl.setMode(v); runtime.flushSync(); },
			setPane: (v: Pane) => { ctrl.setPane(v); runtime.flushSync(); },
			setRatio: (v: number) => { ctrl.setRatio(v); runtime.flushSync(); },
			getPane: () => ctrl.getPane(),
			getRatio: () => ctrl.getRatio(),
			getDraft: () => ctrl.getDraft(),
			settle: () => settleClient(runtime, 4),
			cleanup
		};
	} catch (error) {
		try { await cleanup(); } catch { /* Preserve mount error. */ }
		throw error;
	}
}

function required<T extends Element>(container: ParentNode, selector: string): T {
	const element = container.querySelector<T>(selector);
	assert.ok(element, `Expected ${selector} to exist`);
	return element;
}
const tab = (container: ParentNode, pane: Pane) => required<HTMLButtonElement>(container, `#workbench-tab-${pane}`);
function dispatchKey(target: Element, init: KeyboardEventInit): KeyboardEvent {
	const event = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
	target.dispatchEvent(event);
	runtime.flushSync();
	return event;
}

// JSDOM checks DOM and activeElement changes; it cannot establish native CSS-driven focus behavior.
test('wide-to-narrow relocates focused separator/sidebar controls and keeps hidden pane drafts mounted', { timeout: 180_000 }, async () => {
	const h = await createHarness();
	try {
		const draft = required<HTMLTextAreaElement>(h.container, '#draft');
		draft.value = 'unsaved editor draft';
		draft.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
		runtime.flushSync();
		assert.equal(h.getDraft(), 'unsaved editor draft');

		const separator = required<HTMLElement>(h.container, '.workbench-separator');
		separator.focus();
		assert.strictEqual(dom.window.document.activeElement, separator);
		h.setMode('narrow');
		assert.equal(separator.isConnected, false, 'the wide separator node is removed');
		assert.equal(h.container.querySelector('.workbench-sidebar-slot'), null);
		await h.settle();
		assert.strictEqual(dom.window.document.activeElement, tab(h.container, 'document'));

		h.setPane('pdf');
		assert.equal(required<HTMLElement>(h.container, '#editor-content').hidden, true);
		assert.strictEqual(required<HTMLTextAreaElement>(h.container, '#draft'), draft);
		assert.equal(draft.value, 'unsaved editor draft');
		h.setPane('document');
		assert.equal(required<HTMLElement>(h.container, '#editor-content').hidden, false);
		assert.strictEqual(required<HTMLTextAreaElement>(h.container, '#draft'), draft);
		assert.equal(draft.value, 'unsaved editor draft');

		for (const selector of ['.workbench-sidebar-separator', '#sidebar-control']) {
			h.setMode('wide');
			const control = required<HTMLElement>(h.container, selector);
			control.focus();
			assert.strictEqual(dom.window.document.activeElement, control);
			h.setMode('narrow');
			assert.equal(control.isConnected, false);
			await h.settle();
			assert.strictEqual(dom.window.document.activeElement, tab(h.container, 'document'));
		}
		assert.strictEqual(required<HTMLTextAreaElement>(h.container, '#draft'), draft);
		assert.equal(draft.value, 'unsaved editor draft');
	} finally {
		await h.cleanup();
	}
});

test('focus recovery leaves still-visible editor and newly focused external/editor elements alone', { timeout: 180_000 }, async () => {
	const h = await createHarness();
	const external = dom.window.document.createElement('button');
	external.textContent = 'External control';
	dom.window.document.body.appendChild(external);
	try {
		const draft = required<HTMLTextAreaElement>(h.container, '#draft');
		draft.focus();
		h.setMode('narrow');
		await h.settle();
		assert.strictEqual(dom.window.document.activeElement, draft);

		for (const [target, msg] of [[draft, 'editor'], [external, 'external']] as const) {
			h.setMode('wide');
			required<HTMLElement>(h.container, '.workbench-separator').focus();
			h.setMode('narrow');
			target.focus();
			await h.settle();
			assert.strictEqual(dom.window.document.activeElement, target, `newly focused ${msg} element is preserved`);
		}
	} finally {
		await h.cleanup();
		external.remove();
	}
});

test('rapid mode and pane changes recover to the final narrow tab only', { timeout: 180_000 }, async () => {
	const h = await createHarness();
	try {
		required<HTMLElement>(h.container, '.workbench-separator').focus();
		h.setMode('narrow'); h.setPane('pdf'); h.setPane('document');
		h.setMode('wide'); h.setMode('narrow'); h.setPane('document'); h.setPane('pdf');
		await h.settle();
		assert.equal(h.getPane(), 'pdf');
		const selectedPdfTab = tab(h.container, 'pdf');
		assert.equal(selectedPdfTab.getAttribute('aria-selected'), 'true');
		assert.strictEqual(dom.window.document.activeElement, selectedPdfTab);
		assert.equal(tab(h.container, 'document').getAttribute('aria-selected'), 'false');
	} finally {
		await h.cleanup();
	}
});

test('unmount cancels a pending relocation and preserves newly focused external control', { timeout: 180_000 }, async () => {
	const h = await createHarness();
	const external = dom.window.document.createElement('button');
	external.textContent = 'Keep focus';
	dom.window.document.body.appendChild(external);
	try {
		const separator = required<HTMLElement>(h.container, '.workbench-separator');
		separator.focus();
		h.setMode('narrow');
		assert.equal(separator.isConnected, false);
		const unmounting = h.cleanup();
		external.focus();
		await unmounting;
		await settleClient(runtime, 1);
		assert.equal(external.isConnected, true);
		assert.strictEqual(dom.window.document.activeElement, external);
	} finally {
		await h.cleanup();
		external.remove();
	}
});

test('plain layout keys work while modifier and IME keys remain available to the platform', { timeout: 180_000 }, async () => {
	const h = await createHarness();
	try {
		const separator = required<HTMLElement>(h.container, '.workbench-separator');
		h.setRatio(0.5);
		assert.equal(dispatchKey(separator, { key: 'ArrowRight' }).defaultPrevented, true);
		assert.ok(Math.abs(h.getRatio() - 0.53) < 1e-9);

		for (const ignored of [
			{ key: 'ArrowRight', ctrlKey: true }, { key: 'ArrowRight', altKey: true },
			{ key: 'ArrowRight', metaKey: true }, { key: 'ArrowRight', shiftKey: true },
			{ key: 'ArrowRight', isComposing: true, keyCode: 229 }, { key: 'ArrowRight', keyCode: 229 }
		]) {
			const before = h.getRatio();
			assert.equal(dispatchKey(separator, ignored).defaultPrevented, false);
			assert.equal(h.getRatio(), before);
		}

		assert.equal(dispatchKey(separator, { key: 'ArrowLeft' }).defaultPrevented, true);
		assert.ok(Math.abs(h.getRatio() - 0.5) < 1e-9);
		assert.equal(dispatchKey(separator, { key: 'Home' }).defaultPrevented, true);
		assert.equal(h.getRatio(), 0.2);
		assert.equal(dispatchKey(separator, { key: 'End' }).defaultPrevented, true);
		assert.equal(h.getRatio(), 0.8);

		h.setMode('narrow');
		const documentTab = tab(h.container, 'document');
		documentTab.focus();
		for (const ignored of [{ key: 'ArrowRight', shiftKey: true }, { key: 'ArrowRight', isComposing: true, keyCode: 229 }]) {
			assert.equal(dispatchKey(documentTab, ignored).defaultPrevented, false);
			assert.equal(h.getPane(), 'document');
		}
		assert.equal(dispatchKey(documentTab, { key: 'ArrowRight' }).defaultPrevented, true);
		assert.equal(h.getPane(), 'pdf');
		assert.strictEqual(dom.window.document.activeElement, tab(h.container, 'pdf'));
	} finally {
		await h.cleanup();
	}
});
