import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvelteClientHarness, FRONTEND_ROOT, toPosixPath } from '../helpers/svelte-client-harness.ts';
import { DEFAULT_PREFERENCES, type Preferences } from '../../src/state/preferences.ts';
import type { Language } from '../../src/i18n/text.ts';

type HarnessApi = {
	setLocale: (next: Language | undefined) => void;
	setPreferences: (next: Preferences) => void;
	setNotice: (next: string) => void;
	getPreferences: () => Preferences;
	getLocale: () => Language | undefined;
};

const settingsPath = toPosixPath(new URL('../../src/pages/Settings.svelte', import.meta.url));
const scrolledTargets: string[] = [];

const harness = await createSvelteClientHarness<{ Settings: unknown; Harness: unknown }>({
	prefix: 'svelte-settings-nav-',
	bundleName: 'settings-client.mjs',
	html: '<!DOCTYPE html><html lang="zh-Hant"><body><div id="app"></div></body></html>',
	files: {
		'Harness.svelte': `<script lang="ts">
	import Settings from ${JSON.stringify(settingsPath)};
	import type { Preferences } from ${JSON.stringify(FRONTEND_ROOT + '/src/state/preferences.ts')};
	import type { Language } from ${JSON.stringify(FRONTEND_ROOT + '/src/i18n/text.ts')};
	let { initialPreferences, initialNotice = '', initialLocale, onRestore, bindHarness }: {
		initialPreferences: Preferences; initialNotice?: string; initialLocale?: Language; onRestore: () => void;
		bindHarness?: (api: {
			setLocale: (next: Language | undefined) => void; setPreferences: (next: Preferences) => void;
			setNotice: (next: string) => void; getPreferences: () => Preferences; getLocale: () => Language | undefined;
		}) => void;
	} = $props();
	let preferences = $state<Preferences>({ ...initialPreferences });
	let notice = $state<string>(initialNotice);
	let locale = $state<Language | undefined>(initialLocale);
	const api = {
		setLocale: (next: Language | undefined) => { locale = next; },
		setPreferences: (next: Preferences) => { preferences = next; },
		setNotice: (next: string) => { notice = next; },
		getPreferences: () => preferences,
		getLocale: () => locale
	};
	bindHarness?.(api);
	export const { setLocale, setPreferences, setNotice, getPreferences, getLocale } = api;
</script>
<Settings {preferences} {notice} {locale} onChange={(k, v) => { preferences = { ...preferences, [k]: v }; }} {onRestore} />`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import Settings from ${JSON.stringify(settingsPath)};
import Harness from ${JSON.stringify(filePath('Harness.svelte'))};
export { mount, unmount, flushSync, tick, Settings, Harness };\n`,
	setupDom: (d) => {
		d.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolledTargets.push(this.id); };
	}
});
const { dom } = harness;
const { mount, unmount, flushSync, tick, Settings, Harness } = harness.client;
test.after(() => harness.dispose());

function resetContainer(): HTMLElement {
	const container = dom.window.document.getElementById('app')!;
	container.innerHTML = '';
	scrolledTargets.length = 0;
	return container;
}

async function selectSection(container: HTMLElement, btn: HTMLButtonElement, headingId: string, prevBtn?: HTMLButtonElement): Promise<HTMLHeadingElement> {
	btn.click();
	flushSync();
	await tick();
	assert.equal(btn.getAttribute('aria-current'), 'true');
	if (prevBtn) assert.equal(prevBtn.getAttribute('aria-current'), null);
	assert.equal(container.querySelectorAll('section').length, 1, 'Must render only the selected category panel');
	const h2 = dom.window.document.querySelector<HTMLHeadingElement>(headingId)!;
	assert.ok(h2, `${headingId} heading must exist`);
	assert.equal(h2.getAttribute('tabindex'), '-1', 'Heading must have tabindex="-1"');
	assert.equal(dom.window.document.activeElement, h2, `Focus must move to ${headingId}`);
	return h2;
}

function dispatchChange(el: HTMLInputElement | HTMLSelectElement): void {
	el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
	flushSync();
}

test('section nav buttons update aria-current truthfully and shift focus to h2 headings with tabindex -1', async () => {
	const container = resetContainer();
	let restored = false;
	const changes: Array<{ key: string; value: unknown }> = [];
	const instance = mount(Settings, {
		target: container,
		props: {
			preferences: { ...DEFAULT_PREFERENCES }, notice: '', locale: 'zh-Hant',
			onChange: <K extends keyof Preferences>(key: K, value: Preferences[K]) => { changes.push({ key, value }); },
			onRestore: () => { restored = true; }
		}
	});
	flushSync();
	try {
		const navButtons = Array.from(container.querySelector('aside')!.querySelectorAll('button'));
		assert.equal(navButtons.length, 6, 'Must have 6 section nav buttons');
		const [generalBtn, appearanceBtn, editorBtn, shortcutsBtn, , restoreBtn] = navButtons;
		assert.equal(generalBtn!.getAttribute('aria-current'), 'true');
		for (const btn of [appearanceBtn!, editorBtn!, shortcutsBtn!, restoreBtn!]) assert.equal(btn.getAttribute('aria-current'), null);
		assert.equal(container.querySelectorAll('section').length, 1);
		assert.ok(dom.window.document.querySelector('#general-preferences'));

		await selectSection(container, appearanceBtn!, '#appearance', generalBtn);
		await selectSection(container, editorBtn!, '#editor-preferences', appearanceBtn);
		await selectSection(container, shortcutsBtn!, '#shortcut-preferences', editorBtn);
		await selectSection(container, restoreBtn!, '#restore-preferences', shortcutsBtn);
		assert.equal(restored, false, 'Navigating to restore section must not trigger onRestore callback');
	} finally {
		await unmount(instance);
	}
});

test('focused section nav button activation shifts focus to h2 with tabindex -1 (native Enter/Space keyboard dispatch pending browser runtime)', async () => {
	const container = resetContainer();
	const instance = mount(Settings, {
		target: container,
		props: { preferences: { ...DEFAULT_PREFERENCES }, notice: '', locale: 'zh-Hant', onChange: () => {}, onRestore: () => {} }
	});
	flushSync();
	try {
		const shortcutsBtn = container.querySelector('aside')!.querySelectorAll('button')[3]!;
		shortcutsBtn.focus();
		assert.equal(dom.window.document.activeElement, shortcutsBtn, 'Button must be focused before activation');
		// JSDOM does not synthesize click events from keydown, so exercise focused-button activation directly.
		await selectSection(container, shortcutsBtn, '#shortcut-preferences');
	} finally {
		await unmount(instance);
	}
});

test('genuine Svelte runes harness updates locale and preferences without stealing focus from active control', async () => {
	const container = resetContainer();
	let harnessApi!: HarnessApi;
	const instance = mount(Harness, {
		target: container,
		props: {
			initialPreferences: { ...DEFAULT_PREFERENCES }, initialNotice: '', initialLocale: 'zh-Hant',
			onRestore: () => {}, bindHarness: (api: HarnessApi) => { harnessApi = api; }
		}
	});
	flushSync();
	try {
		assert.ok(harnessApi);
		const mainHeading = dom.window.document.querySelector<HTMLHeadingElement>('#settings-heading')!;
		const generalHeading = dom.window.document.querySelector<HTMLHeadingElement>('#general-preferences')!;
		assert.equal(mainHeading.textContent, '設定');
		assert.equal(generalHeading.textContent, '一般');

		const langSelect = dom.window.document.querySelector<HTMLSelectElement>('#language-value')!;
		assert.equal(langSelect.labels?.[0]?.textContent, '語言');
		assert.equal(langSelect.value, 'zh-Hant');
		assert.deepEqual(Array.from(langSelect.options, (option) => option.value), ['zh-Hant', 'en']);
		langSelect.focus();
		assert.equal(dom.window.document.activeElement, langSelect);

		harnessApi.setLocale('en');
		flushSync();
		assert.equal(mainHeading.textContent, 'Settings');
		assert.equal(generalHeading.textContent, 'General');
		assert.equal(langSelect.labels?.[0]?.textContent, 'Language');
		assert.equal(dom.window.document.activeElement, langSelect, 'Focus must remain on language select across locale update');

		await selectSection(container, container.querySelector('aside')!.querySelectorAll('button')[2]!, '#editor-preferences');

		const fontInput = dom.window.document.querySelector<HTMLInputElement>('#source-font-size')!;
		fontInput.focus();
		assert.equal(dom.window.document.activeElement, fontInput);
		assert.equal(fontInput.value, String(DEFAULT_PREFERENCES.sourceFontSize));

		harnessApi.setPreferences({ ...DEFAULT_PREFERENCES, sourceFontSize: 22 });
		flushSync();
		assert.equal(fontInput.value, '22');
		assert.equal(dom.window.document.activeElement, fontInput);

		fontInput.value = '18';
		dispatchChange(fontInput);
		assert.equal(harnessApi.getPreferences().sourceFontSize, 18);
		assert.equal(dom.window.document.activeElement, fontInput);
	} finally {
		await unmount(instance);
	}
});

test('setting controls trigger typed onChange callbacks and validate font size bounds', async () => {
	const container = resetContainer();
	const changes: Array<{ key: string; value: unknown }> = [];
	const instance = mount(Settings, {
		target: container,
		props: {
			preferences: { ...DEFAULT_PREFERENCES }, notice: '', locale: 'zh-Hant',
			onChange: <K extends keyof Preferences>(key: K, value: Preferences[K]) => { changes.push({ key, value }); },
			onRestore: () => {}
		}
	});
	flushSync();
	try {
		const [, appearanceBtn, editorBtn, shortcutsBtn] = Array.from(container.querySelector('aside')!.querySelectorAll('button'));

		await selectSection(container, appearanceBtn!, '#appearance');
		const appearanceSelect = dom.window.document.querySelector<HTMLSelectElement>('#appearance-value')!;
		appearanceSelect.value = 'dark';
		dispatchChange(appearanceSelect);

		await selectSection(container, editorBtn!, '#editor-preferences');
		for (const id of ['#source-line-numbers', '#source-wrapping']) {
			const box = dom.window.document.querySelector<HTMLInputElement>(id)!;
			box.checked = false;
			dispatchChange(box);
		}

		await selectSection(container, shortcutsBtn!, '#shortcut-preferences');
		const shortcutSelect = dom.window.document.querySelector<HTMLSelectElement>('#compile-shortcut')!;
		shortcutSelect.value = 'mod-shift-b';
		dispatchChange(shortcutSelect);

		await selectSection(container, editorBtn!, '#editor-preferences');
		const fontInput = dom.window.document.querySelector<HTMLInputElement>('#source-font-size')!;
		fontInput.value = '50';
		dispatchChange(fontInput);

		assert.equal(changes.some((c) => c.key === 'appearance' && c.value === 'dark'), true);
		assert.equal(changes.some((c) => c.key === 'showLineNumbers' && c.value === false), true);
		assert.equal(changes.some((c) => c.key === 'wrapLines' && c.value === false), true);
		assert.equal(changes.some((c) => c.key === 'compileShortcut' && c.value === 'mod-shift-b'), true);
		assert.equal(changes.some((c) => c.key === 'sourceFontSize' && c.value === 50), false);
		assert.equal(fontInput.value, '50');
		assert.equal(fontInput.getAttribute('aria-invalid'), 'true');
		assert.ok(dom.window.document.querySelector('#source-font-size-error[role="alert"]')?.textContent);

		fontInput.value = '16';
		dispatchChange(fontInput);
		assert.equal(changes.some((c) => c.key === 'sourceFontSize' && c.value === 16), true);
		assert.equal(fontInput.getAttribute('aria-invalid'), null);
	} finally {
		await unmount(instance);
	}
});

test('required onRestore executes truthfully and explanatory description clarifies frontend scope', async () => {
	const container = resetContainer();
	let restoredCount = 0;
	const instance = mount(Settings, {
		target: container,
		props: {
			preferences: { ...DEFAULT_PREFERENCES }, notice: '', locale: 'zh-Hant',
			onChange: () => {}, onRestore: () => { restoredCount++; }
		}
	});
	flushSync();
	try {
		const restoreNavBtn = Array.from(container.querySelector('aside')!.querySelectorAll('button'))
			.find((button) => button.textContent?.includes('恢復預設值'))!;
		await selectSection(container, restoreNavBtn, '#restore-preferences');

		const restoreSection = dom.window.document.querySelector<HTMLElement>('section[aria-labelledby="restore-preferences"]')!;
		const textContent = restoreSection.querySelector<HTMLSpanElement>('.setting-row span')!.textContent ?? '';
		assert.ok(textContent.includes('支援的前端介面設定'), 'Must clarify supported frontend preferences scope');
		assert.ok(textContent.includes('不會變更文件內容、編譯引擎或快取'), 'Must clarify document, compile engine, and cache are not affected');

		restoreSection.querySelector<HTMLButtonElement>('.restore-button')!.click();
		flushSync();
		assert.equal(restoredCount, 1, 'Clicking restore button must invoke onRestore exactly once');
	} finally {
		await unmount(instance);
	}
});
