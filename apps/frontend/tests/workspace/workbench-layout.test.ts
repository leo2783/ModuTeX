import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvelteClientHarness, FRONTEND_ROOT, installPointerEventPolyfill, toPosixPath } from '../helpers/svelte-client-harness.ts';

const workbenchLayoutPath = toPosixPath(new URL('../../src/components/WorkbenchLayout.svelte', import.meta.url));

const harness = await createSvelteClientHarness<{ WorkbenchTestHarness: unknown }>({
	prefix: 'svelte-workbench-test-',
	bundleName: 'workbench-client.mjs',
	html: '<!DOCTYPE html><html lang="zh-Hant"><body><div id="app"></div></body></html>',
	files: {
		'WorkbenchTestHarness.svelte': `<script lang="ts">
	import WorkbenchLayout from ${JSON.stringify(workbenchLayoutPath)};
	import type { Language } from ${JSON.stringify(FRONTEND_ROOT + '/src/i18n/text.ts')};
	let { forceMode = 'wide', locale = 'zh-Hant', initialSplitRatio = 0.5, initialActivePane = 'document', onPaneChange, onRatioChange, bindHarness }: {
		forceMode?: 'wide' | 'narrow'; locale?: Language; initialSplitRatio?: number; initialActivePane?: 'document' | 'pdf';
		onPaneChange?: (pane: 'document' | 'pdf') => void; onRatioChange?: (ratio: number) => void;
		bindHarness?: (api: { setForceMode: (m: 'wide' | 'narrow') => void }) => void;
	} = $props();
	let currentMode = $state<'wide' | 'narrow'>(forceMode);
	let activePane = $state<'document' | 'pdf'>(initialActivePane);
	let splitRatio = $state(initialSplitRatio);
	$effect(() => { onPaneChange?.(activePane); });
	$effect(() => { onRatioChange?.(splitRatio); });
	bindHarness?.({ setForceMode: (m: 'wide' | 'narrow') => { currentMode = m; } });
</script>
<div class="harness-root">
	<WorkbenchLayout {locale} forceMode={currentMode} bind:activePane bind:splitRatio>
		{#snippet sidebarContent()}<aside id="test-sidebar">Sidebar Content</aside>{/snippet}
		{#snippet editor({ active, hidden, inert })}<div id="test-editor-pane" data-active={String(active)} data-hidden={String(hidden)} data-inert={String(inert)}>Editor Pane Content</div>{/snippet}
		{#snippet preview({ active, hidden, inert })}<div id="test-preview-pane" data-active={String(active)} data-hidden={String(hidden)} data-inert={String(inert)}>Preview Pane Content</div>{/snippet}
	</WorkbenchLayout>
</div>`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import WorkbenchTestHarness from ${JSON.stringify(filePath('WorkbenchTestHarness.svelte'))};
export { mount, unmount, flushSync, tick, WorkbenchTestHarness };\n`,
	setupDom: (d, prev) => { installPointerEventPolyfill(d.window, prev); }
});
const { dom } = harness;
const { mount, unmount, flushSync, tick, WorkbenchTestHarness } = harness.client;
test.after(() => harness.dispose());

const makeRect = (width: number, left = 0, top = 0): DOMRect =>
	({ width, height: 600, top, bottom: top + 600, left, right: left + width, x: left, y: top, toJSON: () => {} }) as DOMRect;
const sendKey = (el: Element, key: string) => { el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })); flushSync(); };
const round2 = (value: number) => Math.round(value * 100) / 100;

function assertPaneState(el: HTMLElement, active: boolean) {
	assert.equal(el.dataset.active, String(active));
	assert.equal(el.dataset.hidden, String(!active));
	assert.equal(el.dataset.inert, String(!active));
}

function stubPointerCapture(el: HTMLElement) {
	let captured: number | null = null;
	const releases: number[] = [];
	el.setPointerCapture = (id: number) => { captured = id; };
	el.hasPointerCapture = (id: number) => captured === id;
	el.releasePointerCapture = (id: number) => { releases.push(id); if (captured === id) captured = null; };
	const PointerEventClass = Reflect.get(dom.window, 'PointerEvent') as typeof PointerEvent;
	const fire = (type: string, init: PointerEventInit) => { el.dispatchEvent(new PointerEventClass(type, { bubbles: true, ...init })); flushSync(); };
	return { captured: () => captured, releases, fire };
}

function mountWorkbench(props: Record<string, unknown>) {
	const container = dom.window.document.getElementById('app')!;
	container.innerHTML = '';
	const instance = mount(WorkbenchTestHarness, { target: container, props });
	flushSync();
	return { container, instance };
}

test('narrow viewport (<=960): hides sidebar, shows tabs, keeps both panes mounted, and toggles active/hidden/inert truthfully', async () => {
	let currentPane: 'document' | 'pdf' = 'document';
	const { container, instance } = mountWorkbench({
		forceMode: 'narrow', locale: 'zh-Hant', initialActivePane: 'document',
		onPaneChange: (p: 'document' | 'pdf') => { currentPane = p; }
	});
	try {
		assert.equal(container.querySelector('#test-sidebar'), null, 'Sidebar must be hidden in narrow mode');
		const tabList = container.querySelector('[role="tablist"]')!;
		assert.ok(tabList, 'Tablist must be present in narrow mode');
		const docTab = tabList.querySelector<HTMLButtonElement>('#workbench-tab-document')!;
		const pdfTab = tabList.querySelector<HTMLButtonElement>('#workbench-tab-pdf')!;
		assert.equal(docTab.getAttribute('aria-controls'), 'workbench-panel-document');
		assert.equal(pdfTab.getAttribute('aria-controls'), 'workbench-panel-pdf');
		assert.equal(docTab.getAttribute('tabindex'), '0');
		assert.equal(pdfTab.getAttribute('tabindex'), '-1');

		for (const [id, labelledBy] of [['#workbench-panel-document', 'workbench-tab-document'], ['#workbench-panel-pdf', 'workbench-tab-pdf']] as const) {
			const panel = container.querySelector<HTMLElement>(id)!;
			assert.equal(panel.getAttribute('role'), 'tabpanel');
			assert.equal(panel.getAttribute('aria-labelledby'), labelledBy);
		}

		const editorPane = container.querySelector<HTMLElement>('#test-editor-pane')!;
		const previewPane = container.querySelector<HTMLElement>('#test-preview-pane')!;
		assertPaneState(editorPane, true);
		assertPaneState(previewPane, false);

		pdfTab.click(); flushSync();
		assert.equal(currentPane, 'pdf');
		assert.equal(docTab.getAttribute('aria-selected'), 'false');
		assert.equal(pdfTab.getAttribute('aria-selected'), 'true');
		assert.equal(docTab.getAttribute('tabindex'), '-1');
		assert.equal(pdfTab.getAttribute('tabindex'), '0');
		assertPaneState(editorPane, false);
		assertPaneState(previewPane, true);

		pdfTab.focus();
		sendKey(pdfTab, 'ArrowLeft');
		assert.equal(currentPane, 'document');
		assert.equal(docTab.getAttribute('aria-selected'), 'true');
		assert.equal(dom.window.document.activeElement, docTab);

		sendKey(docTab, 'ArrowRight');
		assert.equal(currentPane, 'pdf');
		assert.equal(pdfTab.getAttribute('aria-selected'), 'true');
		assert.equal(dom.window.document.activeElement, pdfTab);

		sendKey(pdfTab, 'Home');
		assert.equal(currentPane, 'document');
		assert.equal(dom.window.document.activeElement, docTab);
	} finally {
		await unmount(instance);
	}
});

test('wide viewport (>960): renders sidebar, hides tabs, activates both panes, and renders separator with complete ARIA semantics', async () => {
	const { container, instance } = mountWorkbench({ forceMode: 'wide', locale: 'zh-Hant', initialSplitRatio: 0.5 });
	try {
		assert.ok(container.querySelector('#test-sidebar'));
		assert.equal(container.querySelector('[role="tablist"]'), null);
		assertPaneState(container.querySelector<HTMLElement>('#test-editor-pane')!, true);
		assertPaneState(container.querySelector<HTMLElement>('#test-preview-pane')!, true);

		const separator = container.querySelector<HTMLElement>('.workbench-editor-separator')!;
		assert.equal(separator.getAttribute('tabindex'), '0');
		assert.equal(separator.getAttribute('aria-orientation'), 'vertical');
		assert.equal(separator.getAttribute('aria-valuenow'), '50');
	} finally {
		await unmount(instance);
	}
});

test('keyboard bounds and resizing respect container-derived 280px minimum constraints', async () => {
	let currentRatio = 0.5;
	const { container, instance } = mountWorkbench({
		forceMode: 'wide', initialSplitRatio: 0.5, onRatioChange: (r: number) => { currentRatio = r; }
	});
	try {
		const separator = container.querySelector<HTMLElement>('.workbench-editor-separator')!;
		const panesContainer = container.querySelector<HTMLElement>('.workbench-panes')!;
		panesContainer.getBoundingClientRect = () => makeRect(1000, 200);

		separator.focus();
		assert.equal(dom.window.document.activeElement, separator);

		sendKey(separator, 'Home');
		assert.equal(round2(currentRatio), 0.28);
		assert.equal(separator.getAttribute('aria-valuenow'), '28');

		sendKey(separator, 'ArrowLeft');
		assert.equal(round2(currentRatio), 0.28);

		sendKey(separator, 'End');
		assert.equal(round2(currentRatio), 0.72);
		assert.equal(separator.getAttribute('aria-valuenow'), '72');

		sendKey(separator, 'ArrowRight');
		assert.equal(round2(currentRatio), 0.72);

		panesContainer.getBoundingClientRect = () => makeRect(700, 200);
		dom.window.dispatchEvent(new dom.window.Event('resize')); flushSync();
		assert.equal(round2(currentRatio), 0.6);
	} finally {
		await unmount(instance);
	}
});

test('sidebar splitter clamps to pane bounds and supports keyboard, captured pointer, and resize', async () => {
	const { container, instance } = mountWorkbench({ forceMode: 'wide' });
	try {
		const body = container.querySelector<HTMLElement>('.workbench-body')!;
		const sidebar = container.querySelector<HTMLElement>('.workbench-sidebar-slot')!;
		const separator = container.querySelector<HTMLElement>('.workbench-sidebar-separator')!;
		let width = 1000;
		body.getBoundingClientRect = () => makeRect(width, 100, 20);
		dom.window.dispatchEvent(new dom.window.Event('resize')); flushSync();

		assert.equal(separator.getAttribute('aria-orientation'), 'vertical');
		assert.equal(separator.getAttribute('aria-controls'), 'workbench-sidebar-slot');
		assert.equal(separator.getAttribute('aria-valuemin'), '180');
		assert.equal(separator.getAttribute('aria-valuemax'), '432');
		separator.focus();
		sendKey(separator, 'End');
		assert.equal(sidebar.style.flexBasis, '432px');
		sendKey(separator, 'ArrowRight');
		assert.equal(sidebar.style.flexBasis, '432px');

		const ptr = stubPointerCapture(separator);
		ptr.fire('pointerdown', { pointerId: 41, button: 0 });
		ptr.fire('pointermove', { pointerId: 41, clientX: 360 });
		assert.equal(sidebar.style.flexBasis, '260px');
		ptr.fire('pointerup', { pointerId: 41 });
		assert.equal(ptr.captured(), null);

		width = 800;
		dom.window.dispatchEvent(new dom.window.Event('resize')); flushSync();
		assert.equal(sidebar.style.flexBasis, '232px');
		assert.equal(separator.getAttribute('aria-valuemax'), '232');
	} finally {
		await unmount(instance);
	}
});

test('pointer ownership ignores second pointer, releases capture cleanly, and cleans up on mid-drag narrow transition', async () => {
	let harnessApi!: { setForceMode: (m: 'wide' | 'narrow') => void };
	let currentRatio = 0.5;
	const { container, instance } = mountWorkbench({
		forceMode: 'wide', initialSplitRatio: 0.5,
		onRatioChange: (r: number) => { currentRatio = r; },
		bindHarness: (api: typeof harnessApi) => { harnessApi = api; }
	});
	try {
		const separator = container.querySelector<HTMLElement>('.workbench-editor-separator')!;
		container.querySelector<HTMLElement>('.workbench-panes')!.getBoundingClientRect = () => makeRect(1000);
		const ptr = stubPointerCapture(separator);

		ptr.fire('pointerdown', { pointerId: 10, button: 0 });
		assert.equal(separator.classList.contains('dragging'), true);
		assert.equal(ptr.captured(), 10);

		ptr.fire('pointermove', { pointerId: 10, clientX: 400 });
		assert.equal(round2(currentRatio), 0.4);
		assert.equal(separator.classList.contains('dragging'), true);

		await tick(); flushSync();
		ptr.fire('pointermove', { pointerId: 10, clientX: 350 });
		assert.equal(round2(currentRatio), 0.35);
		assert.equal(separator.classList.contains('dragging'), true);

		// Secondary pointerdown while captured is ignored.
		ptr.fire('pointerdown', { pointerId: 20, button: 0 });
		assert.equal(ptr.captured(), 10);
		const ratioBefore = currentRatio;
		ptr.fire('pointermove', { pointerId: 20, clientX: 700 });
		assert.equal(currentRatio, ratioBefore);

		ptr.fire('pointerup', { pointerId: 10 });
		assert.equal(separator.classList.contains('dragging'), false);
		assert.deepEqual(ptr.releases, [10]);
		assert.equal(ptr.captured(), null);

		ptr.fire('pointerdown', { pointerId: 25, button: 0 });
		assert.equal(ptr.captured(), 25);
		dom.window.dispatchEvent(new dom.window.Event('blur')); flushSync();
		assert.equal(separator.classList.contains('dragging'), false);
		assert.ok(ptr.releases.includes(25));

		ptr.fire('pointerdown', { pointerId: 30, button: 0 });
		assert.equal(ptr.captured(), 30);
		harnessApi.setForceMode('narrow'); flushSync();
		assert.equal(container.querySelector('.workbench-editor-separator'), null);
		assert.equal(container.querySelector('.workbench-sidebar-separator'), null);
		assert.ok(ptr.releases.includes(30));
	} finally {
		await unmount(instance);
	}
});
