import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	createSvelteClientHarness,
	drainUnmount,
	installConfirmationObserver,
	installMatchMediaShim,
	settleClient,
	toPosixPath,
	type ConfirmationObserver
} from '../helpers/svelte-client-harness.ts';

type Locale = 'zh-Hant' | 'en';
type PanelKind = 'equation' | 'matrix';
type EquationDraft = { readonly latex: string; readonly inline: boolean };
type MatrixDraft = { readonly rows: number; readonly columns: number; readonly cells: readonly string[] };
type PanelController = {
	setActive: (active: boolean) => void;
	setKind: (kind: PanelKind) => void;
	setSessionKey: (key: string) => void;
	setInitialDraft: (draft: EquationDraft | null) => void;
	setLocale: (locale: Locale) => void;
	setShowSource: (showSource: boolean) => void;
};

const mathPanelPath = toPosixPath(new URL('../../src/features/math/MathPanel.svelte', import.meta.url));
const mathSourcePath = toPosixPath(new URL('../../src/features/math/source.ts', import.meta.url));
let confirmObserver!: ConfirmationObserver;

const harness = await createSvelteClientHarness<{
	MathPanelHarness: unknown;
	equationSource: (value: string, inline: boolean) => string;
	matrixSource: (matrix: MatrixDraft, brackets: 'parentheses' | 'square' | 'none') => string;
}>({
	prefix: 'matrix-panel-client-',
	bundleName: 'math-panel-client.mjs',
	files: {
		'MathPanelHarness.svelte': `<script lang="ts">
	import MathPanel from ${JSON.stringify(mathPanelPath)};
	type Locale = 'zh-Hant' | 'en'; type Kind = 'equation' | 'matrix';
	type Draft = { readonly latex: string; readonly inline: boolean };
	let { initialKind = 'equation', initialActive = true, initialSessionKey = 'insert', initialDraft: initDraft = null,
		initialLocale = 'zh-Hant', initialShowSource = true, initialEditing = false, onInsert, onClose, onEquation, onController } = $props<Record<string, any>>();
	let kind = $state<Kind>(initialKind), active = $state<boolean>(initialActive), sessionKey = $state<string>(initialSessionKey);
	let draft = $state<Draft | null>(initDraft), locale = $state<Locale>(initialLocale), showSource = $state<boolean>(initialShowSource);
	onController?.({
		setActive: (v: boolean) => { active = v; }, setKind: (v: Kind) => { kind = v; }, setSessionKey: (v: string) => { sessionKey = v; },
		setInitialDraft: (v: Draft | null) => { draft = v; }, setLocale: (v: Locale) => { locale = v; }, setShowSource: (v: boolean) => { showSource = v; }
	});
	function closePanel() { active = false; onClose(); }
</script>
<MathPanel {kind} {active} {sessionKey} initialDraft={draft} {locale} {showSource} editing={initialEditing} {onEquation} {onInsert} onClose={closePanel} />`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import MathPanelHarness from ${JSON.stringify(filePath('MathPanelHarness.svelte'))};
import { equationSource, matrixSource } from ${JSON.stringify(mathSourcePath)};
export { mount, unmount, flushSync, tick, MathPanelHarness, equationSource, matrixSource };\n`,
	setupDom: (d, prev) => {
		const win = d.window;
		Object.defineProperty(win.document, 'fonts', { configurable: true, value: { ready: Promise.resolve(), add() {} } });
		const ResizeObserverShim = class { observe() {} unobserve() {} disconnect() {} };
		Object.defineProperty(win, 'ResizeObserver', { configurable: true, value: ResizeObserverShim });
		prev.set('ResizeObserver', Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver'));
		Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, writable: true, value: ResizeObserverShim });
		const restoreMatchMedia = installMatchMediaShim(win);
		confirmObserver = installConfirmationObserver(win);
		return () => { confirmObserver.restore(); restoreMatchMedia(); };
	}
});
const { dom, client: api } = harness;
const win = dom.window;
test.after(() => harness.dispose());

const settle = () => settleClient(api, 2);

function assertLocalizedLabels(panel: HTMLElement, locale: Locale): void {
	const en = locale === 'en';
	assert.equal(panel.getAttribute('aria-label'), en ? 'Insert matrix' : '插入矩陣');
	assert.equal(panel.querySelector('.panel-header h2')?.textContent, en ? 'Matrix' : '矩陣');
	assert.equal(panel.querySelector('.panel-header button')?.textContent?.trim(), en ? 'Close' : '關閉');
	assert.deepEqual(
		Array.from(panel.querySelectorAll('.dimensions > label'), (label) => {
			const c = label.cloneNode(true) as HTMLElement;
			c.querySelectorAll('input, select').forEach((n) => n.remove());
			return c.textContent?.trim();
		}),
		en ? ['n×n', 'Rows', 'Columns', 'Brackets'] : ['n×n', '行', '列', '括號']
	);
	assert.deepEqual(
		Array.from(panel.querySelector<HTMLSelectElement>('.dimensions select')!.options, (o) => o.textContent?.trim()),
		en ? ['Parentheses', 'Square brackets', 'Braces', 'Single bars', 'Double bars', 'None'] : ['圓括號', '方括號', '大括號', '單直線', '雙直線', '無括號']
	);
	assert.equal(panel.querySelector('.inline-option')?.textContent?.trim(), en ? 'Inline equation' : '行內公式');
	assert.equal(panel.querySelector<HTMLInputElement>('.matrix-grid input')?.getAttribute('aria-label'), en ? 'Row 1, column 1' : '第 1 行，第 1 列');
	assert.equal(panel.querySelector('.panel-actions button:not(.primary)')?.textContent?.trim(), en ? 'Cancel' : '取消');
	assert.equal(panel.querySelector('.panel-actions button.primary')?.textContent?.trim(), en ? 'Insert' : '插入');
}

function assertDimensionError(panel: HTMLElement, locale: Locale): void {
	assert.equal(
		panel.querySelector('[role="alert"]')?.textContent,
		locale === 'en' ? 'Enter a whole number from 1 to 10 for rows and columns.' : '行列數請輸入 1 到 10 的整數。'
	);
}

async function mountPanel(props: Record<string, unknown>) {
	const container = win.document.getElementById('app')!;
	let controls!: PanelController;
	const mounted = api.mount(api.MathPanelHarness, {
		target: container,
		props: { onInsert: () => {}, onClose: () => {}, ...props, onController: (c: PanelController) => { controls = c; } }
	});
	await settle();
	const panel = container.querySelector<HTMLElement>('.math-panel')!;
	assert.ok(panel && controls);
	const fire = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, ev: 'input' | 'change', val: string) => {
		el.value = val; el.dispatchEvent(new win.Event(ev, { bubbles: true })); api.flushSync();
	};
	const numbers = () => Array.from(panel.querySelectorAll<HTMLInputElement>('.dimensions input[type="number"]'));
	const cells = () => Array.from(panel.querySelectorAll<HTMLInputElement>('.matrix-grid input'));
	return {
		container, panel, controls, mounted,
		formula: () => panel.querySelector<HTMLTextAreaElement>('.formula textarea'),
		inline: () => panel.querySelector<HTMLInputElement>('.inline-option input'),
		primary: () => panel.querySelector<HTMLButtonElement>('.panel-actions button.primary'),
		numbers, cells,
		cellValues: () => cells().map((i) => i.value),
		setNumber: (i: number, v: string) => fire(numbers()[i]!, 'change', v),
		setCell: (i: number, v: string) => fire(cells()[i]!, 'input', v),
		setFormula: (v: string) => fire(panel.querySelector<HTMLTextAreaElement>('.formula textarea')!, 'input', v),
		setBrackets: (v: string) => fire(panel.querySelector<HTMLSelectElement>('.dimensions select')!, 'change', v),
		assertDimensions: (rows: number, cols: number, count: number) => {
			const [sq, r, c] = numbers();
			assert.deepEqual([sq!.value, r!.value, c!.value], [rows === cols ? String(rows) : '', String(rows), String(cols)]);
			assert.equal(cells().length, count);
		},
		unmount: () => drainUnmount(api, mounted)
	};
}

test('MathPanel client matrix controls validate, confirm real resizes, localize, and insert serialized LaTeX', { timeout: 30_000 }, async () => {
	const insertions: string[] = [];
	let closeCalls = 0;
	const h = await mountPanel({
		initialKind: 'matrix', initialLocale: 'zh-Hant',
		onInsert: (s: string) => insertions.push(s), onClose: () => { closeCalls++; }
	});
	try {
		assertLocalizedLabels(h.panel, 'zh-Hant');
		h.assertDimensions(3, 3, 9);
		assert.deepEqual(confirmObserver.messages, []);

		const emptyResizeStart = confirmObserver.messages.length;
		h.setNumber(0, '1'); h.assertDimensions(1, 1, 1);
		h.setNumber(0, '10'); h.assertDimensions(10, 10, 100);
		assert.equal(h.cells()[99]?.getAttribute('aria-label'), '第 10 行，第 10 列');
		h.setNumber(1, '2'); h.assertDimensions(2, 10, 20);
		h.setNumber(2, '3'); h.assertDimensions(2, 3, 6);
		confirmObserver.assertNoneSince(emptyResizeStart);

		for (const invalid of ['0', '11', '1.5']) {
			const s = confirmObserver.messages.length;
			h.setNumber(1, invalid); confirmObserver.assertNoneSince(s); h.assertDimensions(2, 3, 6); assertDimensionError(h.panel, 'zh-Hant');
		}

		h.controls.setLocale('en'); await settle();
		assertLocalizedLabels(h.panel, 'en'); assertDimensionError(h.panel, 'en');
		for (const invalid of ['0', '11', '1.5']) {
			const s = confirmObserver.messages.length;
			h.setNumber(1, invalid); confirmObserver.assertNoneSince(s); h.assertDimensions(2, 3, 6); assertDimensionError(h.panel, 'en');
		}
		h.controls.setLocale('zh-Hant'); await settle();
		assertLocalizedLabels(h.panel, 'zh-Hant'); assertDimensionError(h.panel, 'zh-Hant');
		h.controls.setLocale('en'); await settle();
		assertLocalizedLabels(h.panel, 'en'); assertDimensionError(h.panel, 'en');

		const validResizeStart = confirmObserver.messages.length;
		h.setNumber(1, '2'); confirmObserver.assertNoneSince(validResizeStart);
		assert.equal(h.panel.querySelector('[role="alert"]'), null);

		const originalCells = [String.raw`\alpha`, 'x_1', 'discard-a', 'b', String.raw`\frac{1}{2}`, 'discard-b'];
		for (const [i, v] of originalCells.entries()) h.setCell(i, v);
		assert.deepEqual(h.cellValues(), originalCells);

		const beforeReject = confirmObserver.messages.length;
		confirmObserver.choices.push(false);
		h.setNumber(1, '1');
		confirmObserver.assertOneSince(beforeReject, 'Shrinking the matrix deletes content outside the new size. Continue?');
		h.assertDimensions(2, 3, 6);
		assert.deepEqual(h.cellValues(), originalCells);

		const beforeAccept = confirmObserver.messages.length;
		confirmObserver.choices.push(true);
		h.setNumber(2, '2');
		confirmObserver.assertOneSince(beforeAccept, 'Shrinking the matrix deletes content outside the new size. Continue?');
		h.assertDimensions(2, 2, 4);
		assert.deepEqual(h.cellValues(), [originalCells[0], originalCells[1], originalCells[3], originalCells[4]]);
		assert.equal(h.panel.querySelector('[role="alert"]'), null);

		h.setBrackets('square');
		assert.equal(h.panel.querySelector<HTMLSelectElement>('.dimensions select')!.value, 'square');
		assert.equal(h.inline()!.checked, false);
		h.inline()!.click(); api.flushSync();
		assert.equal(h.inline()!.checked, true);

		const beforeInsert = confirmObserver.messages.length;
		h.primary()!.click(); api.flushSync();
		confirmObserver.assertNoneSince(beforeInsert);
		assert.deepEqual(insertions, [String.raw`\(\left[\begin{array}{cc}
\alpha & x_1 \\
b & \frac{1}{2}
\end{array}\right]\)`]);
		assert.equal(closeCalls, 0);
		assert.equal(h.panel.querySelector('[role="alert"]'), null);
	} finally { await h.unmount(); }
	assert.equal(h.container.querySelector('.math-panel'), null);
});

test('MathPanel applies the current equation draft and honors source visibility', { timeout: 30_000 }, async () => {
	const insertions: string[] = [];
	const applications: EquationDraft[] = [];
	const h = await mountPanel({
		initialKind: 'equation', initialActive: false, initialSessionKey: 'equation:apply',
		initialDraft: { latex: String.raw`\alpha`, inline: true }, initialLocale: 'en', initialShowSource: false, initialEditing: true,
		onInsert: (s: string) => insertions.push(s), onEquation: (d: EquationDraft) => applications.push(d)
	});
	try {
		assert.equal(h.formula(), null);
		h.controls.setShowSource(true); await settle(); assert.ok(h.formula());
		h.controls.setShowSource(false); await settle(); assert.equal(h.formula(), null);

		h.controls.setShowSource(true); h.controls.setActive(true); await settle();
		assert.equal(h.formula()?.value, String.raw`\alpha`);
		assert.equal(h.primary()!.textContent?.trim(), 'Apply');
		h.setFormula(String.raw`\frac{3}{4}`);
		assert.equal(h.inline()!.checked, true);
		h.inline()!.click(); api.flushSync();
		assert.equal(h.inline()!.checked, false);
		h.primary()!.click(); api.flushSync();
		assert.deepEqual(applications, [{ latex: String.raw`\frac{3}{4}`, inline: false }]);
		assert.deepEqual(insertions, []);
		assert.equal(h.panel.querySelector('[role="alert"]'), null);
	} finally { await h.unmount(); }
	assert.equal(h.container.querySelector('.math-panel'), null);
});

test('MathPanel preserves same-pair drafts while inactive and initializes only on kind or session changes', { timeout: 30_000 }, async () => {
	const insertions: string[] = [];
	let closeCalls = 0;
	const h = await mountPanel({
		initialKind: 'equation', initialActive: true, initialSessionKey: 'insert',
		initialDraft: { latex: String.raw`\alpha`, inline: true }, initialLocale: 'zh-Hant',
		onInsert: (s: string) => insertions.push(s), onClose: () => { closeCalls++; }
	});
	try {
		assert.equal(h.formula()?.value, String.raw`\alpha`);
		assert.equal(h.inline()?.checked, true);
		h.setFormula(String.raw`\beta`);
		h.inline()?.click(); api.flushSync();
		assert.equal(h.inline()?.checked, false);

		h.controls.setInitialDraft({ latex: 'parent-only equation draft', inline: true });
		h.controls.setLocale('en'); await settle();
		assert.equal(h.formula()?.value, String.raw`\beta`);
		assert.equal(h.inline()?.checked, false);

		h.controls.setActive(false); await settle();
		h.setFormula('inactive edit');
		assert.equal(h.formula()?.value, String.raw`\beta`);
		const beforeInactive = insertions.length;
		h.primary()?.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); api.flushSync();
		assert.equal(insertions.length, beforeInactive);

		h.controls.setActive(true); await settle();
		assert.equal(h.formula()?.value, String.raw`\beta`);
		assert.equal(h.inline()?.checked, false);
		h.primary()?.click(); api.flushSync();
		assert.deepEqual(insertions, [api.equationSource(String.raw`\beta`, false)]);

		h.controls.setSessionKey('equation:second');
		h.controls.setInitialDraft({ latex: String.raw`\gamma`, inline: true });
		await settle();
		assert.equal(h.formula()?.value, String.raw`\gamma`);
		assert.equal(h.inline()?.checked, true);

		h.controls.setKind('matrix'); await settle();
		assert.equal(h.cells().length, 9);
		assert.deepEqual(h.cellValues(), Array(9).fill(''));
		assert.equal(h.inline()?.checked, false);

		h.setNumber(1, '0');
		assert.ok(h.panel.querySelector('[role="alert"]'));
		h.controls.setInitialDraft({ latex: 'not a matrix draft', inline: true });
		h.controls.setSessionKey('matrix:second'); await settle();
		assert.equal(h.numbers()[1]?.value, '3');
		assert.equal(h.numbers()[2]?.value, '3');
		assert.deepEqual(h.cellValues(), Array(9).fill(''));
		assert.equal(h.inline()?.checked, false);
		assert.equal(h.panel.querySelector('[role="alert"]'), null);

		h.setNumber(1, '2'); h.setNumber(2, '3');
		const matrixCells = [String.raw`\alpha`, 'x_1', '', ' spaced ', String.raw`\frac{1}{2}`, ''];
		for (const [i, v] of matrixCells.entries()) h.setCell(i, v);
		const immediateMatrix = api.equationSource(api.matrixSource({ rows: 2, columns: 3, cells: matrixCells }, 'parentheses'), false);
		h.primary()?.click(); api.flushSync();
		assert.deepEqual(insertions, [api.equationSource(String.raw`\beta`, false), immediateMatrix]);

		h.setBrackets('square');
		h.inline()?.click(); api.flushSync();
		h.controls.setLocale('zh-Hant'); await settle();
		const brackets = h.panel.querySelector<HTMLSelectElement>('.dimensions select')!;
		assert.deepEqual(h.cellValues(), matrixCells);
		assert.equal(brackets.value, 'square');
		assert.equal(h.inline()?.checked, true);

		const expectedMatrix = api.equationSource(api.matrixSource({ rows: 2, columns: 3, cells: matrixCells }, 'square'), true);
		h.panel.querySelector<HTMLButtonElement>('.panel-actions button:not(.primary)')?.click(); api.flushSync();
		assert.equal(closeCalls, 1);
		assert.deepEqual(h.cellValues(), matrixCells);
		const beforeCancel = insertions.length;
		h.primary()?.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); api.flushSync();
		assert.equal(insertions.length, beforeCancel);

		h.controls.setActive(true); await settle();
		assert.deepEqual(h.cellValues(), matrixCells);
		assert.deepEqual([h.numbers()[1]?.value, h.numbers()[2]?.value, brackets.value, h.inline()?.checked], ['2', '3', 'square', true]);

		h.panel.querySelector<HTMLButtonElement>('.panel-header button')!.click(); api.flushSync();
		assert.equal(closeCalls, 2);
		assert.equal(h.primary()?.disabled, true);
		const beforeClosed = insertions.length;
		h.primary()?.click(); api.flushSync();
		assert.equal(insertions.length, beforeClosed);

		h.controls.setActive(true); await settle();
		assert.deepEqual([h.numbers()[1]?.value, h.numbers()[2]?.value, brackets.value, h.inline()?.checked], ['2', '3', 'square', true]);
		assert.deepEqual(h.cellValues(), matrixCells);
		h.primary()?.click(); api.flushSync();
		assert.deepEqual(insertions, [api.equationSource(String.raw`\beta`, false), immediateMatrix, expectedMatrix]);

		h.controls.setSessionKey('matrix:third'); await settle();
		assert.deepEqual([h.numbers()[0]?.value, h.numbers()[1]?.value, h.numbers()[2]?.value], ['3', '3', '3']);
		assert.deepEqual(h.cellValues(), Array(9).fill(''));
		assert.equal(h.inline()?.checked, false);
		assert.equal(brackets.value, 'parentheses');

		h.controls.setKind('equation');
		h.controls.setInitialDraft({ latex: 'source equation', inline: false }); await settle();
		assert.equal(h.formula()?.value, 'source equation');
		assert.equal(h.inline()?.checked, false);
		h.primary()?.click(); api.flushSync();
		assert.deepEqual(insertions.at(-1), api.equationSource('source equation', false));
	} finally { await h.unmount(); }
	assert.equal(h.container.querySelector('.math-panel'), null);
});

test('MathPanel cancels pending focus after deactivation and unmount', { timeout: 30_000 }, async () => {
	const sentinel = win.document.createElement('input');
	win.document.body.append(sentinel);
	sentinel.focus();
	const container = win.document.getElementById('app')!;
	let controls!: PanelController;
	let mounted: unknown;
	try {
		mounted = api.mount(api.MathPanelHarness, {
			target: container,
			props: {
				initialKind: 'equation', initialActive: true, initialSessionKey: 'focus-session',
				onInsert: () => {}, onClose: () => {}, onController: (c: PanelController) => { controls = c; }
			}
		});
		api.flushSync();
		controls.setActive(false); api.flushSync();
		sentinel.focus();
		await settle();
		assert.equal(win.document.activeElement, sentinel, 'A focus tick must not run after deactivation');

		controls.setActive(true); api.flushSync();
		sentinel.focus();
		const unmounting = api.unmount(mounted);
		mounted = undefined;
		api.flushSync();
		await api.tick(); await api.tick();
		await unmounting;
		assert.equal(win.document.activeElement, sentinel, 'A pending focus tick must not run after unmount');
	} finally {
		if (mounted !== undefined) await drainUnmount(api, mounted);
		sentinel.remove();
	}
});
