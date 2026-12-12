import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	createTablePanelHarness,
	installConfirmationObserver,
	installMatchMediaShim,
	type ConfirmationObserver,
	type SvelteClientHarness
} from '../helpers/svelte-client-harness.ts';
import { createTable, parseTable, tableSource } from '../../src/features/tables/source.ts';

type Locale = 'zh-Hant' | 'en';
type PanelController = {
	setLocale: (locale: Locale) => void;
	setActive: (active: boolean) => void;
	setLocked: (locked: boolean) => void;
};
type Insertion = { source: string; booktabs: boolean | undefined };

let harness: SvelteClientHarness<{ TablePanelHarness: unknown }> | null = null;
let confirmObserver: ConfirmationObserver | null = null;
let confirmationMessages: string[] = [];
let confirmationChoices: boolean[] = [];

function assertNoConfirmationSince(start: number): void {
	assert.ok(confirmObserver);
	confirmObserver.assertNoneSince(start);
}

function assertConfirmationSince(start: number, expectedMessage: string): void {
	assert.ok(confirmObserver);
	confirmObserver.assertOneSince(start, expectedMessage);
}

test.after(() => {
	harness?.dispose();
	harness = null;
	confirmObserver = null;
});

test.before(
	async () => {
		harness = (await createTablePanelHarness({
			prefix: 'table-panel-client-',
			bundleName: 'table-panel-client.mjs',
			setupDom: (d) => {
				const restoreMatchMedia = installMatchMediaShim(d.window);
				confirmObserver = installConfirmationObserver(d.window);
				confirmationMessages = confirmObserver.messages;
				confirmationChoices = confirmObserver.choices;
				return () => {
					confirmObserver?.restore();
					restoreMatchMedia();
				};
			}
		})) as SvelteClientHarness<{ TablePanelHarness: unknown }>;
	},
	{ timeout: 120_000 }
);

test(
	'TablePanel client serializes table settings, confirms destructive edits, localizes, and disables controls',
	{ timeout: 30_000 },
	async () => {
		assert.ok(harness, 'The Vite-built Svelte client harness must be initialized');
		const win = harness.dom.window;
		const api = harness.client;
		const container = harness.target;
		assert.ok(container);

		const insertions: Insertion[] = [];
		let closeCalls = 0;
		let controller: PanelController | undefined;
		let mounted: unknown;
		try {
			mounted = api.mount(api.TablePanelHarness, {
				target: container,
				props: {
					initialLocale: 'zh-Hant',
					onInsert: (source: string, booktabs?: boolean) => insertions.push({ source, booktabs }),
					onClose: () => { closeCalls++; },
					onPanelController: (value: PanelController) => { controller = value; }
				}
			});
			api.flushSync();
			await api.tick();
			await api.tick();
			api.flushSync();

			const panelElement = container.querySelector<HTMLElement>('.table-panel');
			assert.ok(panelElement, 'The actual TablePanel client component must render');
			const panel: HTMLElement = panelElement;
			assert.ok(controller, 'The harness must expose reactive panel controls');
			const panelControl = controller;
			let currentLocale: Locale = 'zh-Hant';

			const cellLabel = (row: number, column: number, locale: Locale): string =>
				locale === 'en' ? `Row ${row}, column ${column}` : `第 ${row} 行，第 ${column} 列`;
			function cellControl(row: number, column: number, locale = currentLocale): HTMLInputElement {
				const input = Array.from(panel.querySelectorAll<HTMLInputElement>('tbody td input'))
					.find((candidate) => candidate.getAttribute('aria-label') === cellLabel(row, column, locale));
				assert.ok(input, `Expected row ${row}, column ${column} cell input`);
				return input;
			}
			function assertLocalized(locale: Locale): void {
				const english = locale === 'en';
				assert.equal(panel.getAttribute('aria-label'), english ? 'Insert table' : '插入表格');
				assert.equal(panel.querySelector('.header h2')?.textContent, english ? 'Table' : '表格');
				assert.equal(panel.querySelector('.header button')?.textContent?.trim(), english ? 'Close' : '關閉');
				assert.equal(
					panel.querySelector('.row-tools')?.getAttribute('aria-label'),
					english ? 'Row and column actions for selected cell' : '所選儲存格的行列操作'
				);
				assert.equal(cellControl(1, 1, locale).getAttribute('aria-label'), cellLabel(1, 1, locale));
			}
			async function changeLocale(locale: Locale): Promise<void> {
				currentLocale = locale;
				panelControl.setLocale(locale);
				api.flushSync();
				await api.tick();
				api.flushSync();
				assertLocalized(locale);
			}

			function choose(kind: string, value: string): void {
				const button = panel.querySelector<HTMLButtonElement>('[data-' + kind + '="' + value + '"]');
				assert.ok(button, 'Choice must be rendered: ' + kind + '/' + value);
				button.click(); api.flushSync();
			}
			function setCaption(value: string): void {
				const input = panel.querySelector<HTMLInputElement>('.caption input');
				assert.ok(input, 'A caption input must be rendered for above/below captions');
				input.value = value;
				input.dispatchEvent(new win.Event('input', { bubbles: true }));
				api.flushSync();
			}
			function insertCurrent(): void {
				const button = panel.querySelector<HTMLButtonElement>('.actions button.primary');
				assert.ok(button, 'The table insert button must be rendered');
				const before = insertions.length;
				button.click();
				api.flushSync();
				assert.equal(insertions.length, before + 1, 'Insert must emit exactly one source');
			}
			function inspectEmission(index: number): { emitted: Insertion; parsed: NonNullable<ReturnType<typeof parseTable>> } {
				const emitted = insertions[index];
				assert.ok(emitted, `Expected emitted table source at index ${index}`);
				const parsed = parseTable(emitted.source);
				assert.ok(parsed, 'The emitted source must be accepted by the table parser');
				assert.equal(tableSource(parsed), emitted.source, 'The real serializer must round-trip parsed emitted source');
				return { emitted, parsed };
			}

			assertLocalized('zh-Hant');
			await changeLocale('en');

			// No caption is serialized by default.
			assert.equal(panel.querySelector('.caption'), null);
			insertCurrent();
			const none = inspectEmission(0);
			assert.equal(none.emitted.source, tableSource(createTable()));
			assert.equal(none.emitted.booktabs, false);
			assert.equal(none.parsed.caption.position, 'none');
			assert.equal(none.parsed.style, 'three-line');
			assert.ok(!none.emitted.source.includes(String.raw`\caption{`));

			// Above and below captions are entered through the actual input event and retain literal text.
			choose('caption', 'above');
			setCaption('Above & title');
			insertCurrent();
			const above = inspectEmission(1);
			assert.equal(above.parsed.caption.position, 'above');
			assert.equal(above.parsed.caption.text, 'Above & title');
			assert.equal(above.emitted.booktabs, false);
			assert.ok(above.emitted.source.includes(String.raw`\caption{Above \& title}`));
			assert.ok(
				above.emitted.source.indexOf(String.raw`\caption{`) <
					above.emitted.source.indexOf(String.raw`\begin{tabular}`)
			);

			choose('caption', 'below');
			setCaption('Below _ caption');
			insertCurrent();
			const below = inspectEmission(2);
			assert.equal(below.parsed.caption.position, 'below');
			assert.equal(below.parsed.caption.text, 'Below _ caption');
			assert.ok(below.emitted.source.includes(String.raw`\caption{Below \_ caption}`));
			assert.ok(
				below.emitted.source.indexOf(String.raw`\caption{`) >
					below.emitted.source.indexOf(String.raw`\end{tabular}`)
			);

			choose('caption', 'none');
			insertCurrent();
			const noCaptionAgain = inspectEmission(3);
			assert.equal(noCaptionAgain.parsed.caption.position, 'none');
			assert.ok(!noCaptionAgain.emitted.source.includes(String.raw`\caption{`));

			// Exercise all supported styles through rendered graphical choices.
			choose('style', 'full');
			insertCurrent();
			const full = inspectEmission(4);
			assert.equal(full.parsed.style, 'full');
			assert.equal(full.emitted.booktabs, false);
			assert.ok(full.emitted.source.includes(String.raw`\begin{tabular}{|`));

			choose('style', 'horizontal');
			insertCurrent();
			const horizontal = inspectEmission(5);
			assert.equal(horizontal.parsed.style, 'horizontal');
			assert.equal(horizontal.emitted.booktabs, false);

			choose('style', 'three-line');
			choose('rule', 'booktabs');
			insertCurrent();
			const booktabs = inspectEmission(6);
			assert.equal(booktabs.parsed.style, 'three-line');
			assert.equal(booktabs.parsed.rules, 'booktabs');
			assert.equal(booktabs.emitted.booktabs, true);
			assert.ok(booktabs.emitted.source.includes(String.raw`\toprule`));
			assert.ok(booktabs.emitted.source.includes(String.raw`\midrule`));
			assert.ok(booktabs.emitted.source.includes(String.raw`\bottomrule`));

			// A valid width is kept when invalid and out-of-range values are submitted.
			function widthControl(): HTMLInputElement {
				const input = panel.querySelector<HTMLInputElement>('.options input[type="number"]');
				assert.ok(input, 'The table width input must be rendered');
				return input;
			}
			function setWidth(value: string): void {
				const input = widthControl();
				input.value = value;
				input.dispatchEvent(new win.Event('change', { bubbles: true }));
				api.flushSync();
			}
			setWidth('55');
			assert.equal(widthControl().value, '55');
			assert.equal(panel.querySelector('[role="alert"]'), null);
			const widthEmissionIndex = insertions.length;
			insertCurrent();
			const widthEmission = inspectEmission(widthEmissionIndex);
			assert.ok(Math.abs(widthEmission.parsed.width - 55) < 0.01);

			for (const invalid of ['0', '101', 'not-a-number']) {
				setWidth(invalid);
				assert.equal(widthControl().value, '55');
				assert.equal(panel.querySelector('[role="alert"]')?.textContent, 'Enter a width from 1 to 100.');
			}
			setWidth('62');
			assert.equal(widthControl().value, '62');
			assert.equal(panel.querySelector('[role="alert"]'), null, 'A valid width must clear the error');
			setWidth('101');
			assert.equal(widthControl().value, '62', 'An out-of-range width must preserve the last valid value');
			assert.equal(panel.querySelector('[role="alert"]')?.textContent, 'Enter a width from 1 to 100.');

			await changeLocale('zh-Hant');
			assert.equal(panel.querySelector('[role="alert"]')?.textContent, '寬度請輸入 1 到 100。');
			await changeLocale('en');
			assert.equal(panel.querySelector('[role="alert"]')?.textContent, 'Enter a width from 1 to 100.');
			setWidth('62');
			assert.equal(panel.querySelector('[role="alert"]'), null);

			// Fill a real grid, focus a selected cell, and insert rows/columns on both sides of it.
			const initialGrid = [
				['A', 'B', 'C'],
				['D', 'E', 'F'],
				['G', 'H', 'I']
			];
			for (let row = 0; row < initialGrid.length; row++) {
				for (let column = 0; column < initialGrid[row]!.length; column++) {
					const input = cellControl(row + 1, column + 1);
					input.value = initialGrid[row]![column]!;
					input.dispatchEvent(new win.Event('input', { bubbles: true }));
					api.flushSync();
				}
			}
			function assertGrid(expected: string[][]): void {
				const actual = Array.from(panel.querySelectorAll<HTMLTableRowElement>('tbody tr'), (tr) =>
					Array.from(tr.querySelectorAll<HTMLInputElement>('td input'), (input) => input.value)
				);
				assert.deepEqual(actual, expected);
			}
			function actionButton(label: string): HTMLButtonElement {
				const button = Array.from(panel.querySelectorAll<HTMLButtonElement>('.row-tools button'))
					.find((candidate) => candidate.textContent?.trim() === label);
				assert.ok(button, `Expected row/column action: ${label}`);
				return button;
			}
			function focusCell(row: number, column: number): void {
				cellControl(row, column).focus();
				api.flushSync();
			}

			assertGrid(initialGrid);
			const insertionsConfirmationStart = confirmationMessages.length;
			focusCell(2, 2);
			actionButton('Insert row above').click();
			api.flushSync();
			const afterRowAbove = [
				['A', 'B', 'C'],
				['', '', ''],
				['D', 'E', 'F'],
				['G', 'H', 'I']
			];
			assertGrid(afterRowAbove);

			focusCell(3, 2);
			actionButton('Insert row below').click();
			api.flushSync();
			const afterRowBelow = [
				['A', 'B', 'C'],
				['', '', ''],
				['D', 'E', 'F'],
				['', '', ''],
				['G', 'H', 'I']
			];
			assertGrid(afterRowBelow);

			focusCell(3, 2);
			actionButton('Insert column left').click();
			api.flushSync();
			const afterColumnLeft = [
				['A', '', 'B', 'C'],
				['', '', '', ''],
				['D', '', 'E', 'F'],
				['', '', '', ''],
				['G', '', 'H', 'I']
			];
			assertGrid(afterColumnLeft);

			focusCell(3, 3);
			actionButton('Insert column right').click();
			api.flushSync();
			const afterAllInsertions = [
				['A', '', 'B', '', 'C'],
				['', '', '', '', ''],
				['D', '', 'E', '', 'F'],
				['', '', '', '', ''],
				['G', '', 'H', '', 'I']
			];
			assertGrid(afterAllInsertions);
			assertNoConfirmationSince(insertionsConfirmationStart);

			// Declining then accepting a nonempty row deletion must preserve unaffected cells.
			const confirmationMessage = 'Deleting removes the content in this row or column. Continue?';
			focusCell(3, 3);
			const rejectRowStart = confirmationMessages.length;
			confirmationChoices.push(false);
			actionButton('Delete this row').click();
			api.flushSync();
			assertConfirmationSince(rejectRowStart, confirmationMessage);
			assertGrid(afterAllInsertions);

			const acceptRowStart = confirmationMessages.length;
			confirmationChoices.push(true);
			actionButton('Delete this row').click();
			api.flushSync();
			assertConfirmationSince(acceptRowStart, confirmationMessage);
			const afterAcceptedRowDelete = [
				['A', '', 'B', '', 'C'],
				['', '', '', '', ''],
				['', '', '', '', ''],
				['G', '', 'H', '', 'I']
			];
			assertGrid(afterAcceptedRowDelete);
			assert.equal(panel.querySelector('[role="alert"]'), null);

			// The same explicit reject/accept path for a nonempty column retains other column data.
			focusCell(1, 1);
			const rejectColumnStart = confirmationMessages.length;
			confirmationChoices.push(false);
			actionButton('Delete this column').click();
			api.flushSync();
			assertConfirmationSince(rejectColumnStart, confirmationMessage);
			assertGrid(afterAcceptedRowDelete);

			const acceptColumnStart = confirmationMessages.length;
			confirmationChoices.push(true);
			actionButton('Delete this column').click();
			api.flushSync();
			assertConfirmationSince(acceptColumnStart, confirmationMessage);
			const afterAcceptedColumnDelete = [
				['', 'B', '', 'C'],
				['', '', '', ''],
				['', '', '', ''],
				['', 'H', '', 'I']
			];
			assertGrid(afterAcceptedColumnDelete);

			// A disabled fieldset makes every panel control effectively disabled for both prop states.
			function assertDisabledControls(): void {
				const fieldset = panel.querySelector<HTMLFieldSetElement>('fieldset');
				assert.ok(fieldset);
				assert.equal(fieldset.disabled, true);
				const controls = Array.from(fieldset.querySelectorAll<HTMLElement>('button, input, select'));
				assert.ok(controls.length > 0);
				assert.ok(controls.every((control) => control.matches(':disabled')), 'Every fieldset control must be disabled');
				assert.equal(panel.querySelector('.header button')?.matches(':disabled'), false);
			}
			const disabledConfirmationStart = confirmationMessages.length;
			const disabledInsertionCount = insertions.length;
			panelControl.setLocked(true);
			api.flushSync();
			assertDisabledControls();
			actionButton('Insert row above').click();
			(panel.querySelector<HTMLButtonElement>('.actions button.primary'))!.click();
			api.flushSync();
			assertGrid(afterAcceptedColumnDelete);
			assert.equal(insertions.length, disabledInsertionCount);

			panelControl.setLocked(false);
			panelControl.setActive(false);
			api.flushSync();
			assertDisabledControls();
			actionButton('Insert row above').click();
			(panel.querySelector<HTMLButtonElement>('.actions button.primary'))!.click();
			api.flushSync();
			assertGrid(afterAcceptedColumnDelete);
			assert.equal(insertions.length, disabledInsertionCount);
			assertNoConfirmationSince(disabledConfirmationStart);

			assert.deepEqual(confirmationMessages, Array(4).fill(confirmationMessage));
			assert.equal(confirmationChoices.length, 0);
			assert.equal(confirmObserver?.unexpectedCalls(), 0);
			assert.equal(closeCalls, 0);
		} finally {
			if (mounted !== undefined) {
				await api.unmount(mounted);
				api.flushSync();
			}
		}

		assert.equal(container.querySelector('.table-panel'), null, 'Unmount must remove the client-rendered panel');
	}
);
