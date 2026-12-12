import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvelteClientHarness, FRONTEND_ROOT, toPosixPath, type SvelteClientHarness } from '../helpers/svelte-client-harness.ts';
import { DEFAULT_PREFERENCES, type Preferences } from '../../src/state/preferences.ts';
import type { Language } from '../../src/i18n/text.ts';

const settingsPath = toPosixPath(new URL('../../src/pages/Settings.svelte', import.meta.url));
let harness: SvelteClientHarness<{ SettingsHarness: unknown }> | null = null;

test.after(() => {
	harness?.dispose();
	harness = null;
});

test.before(
	async () => {
		harness = await createSvelteClientHarness<{ SettingsHarness: unknown }>({
			prefix: 'settings-font-validation-client-',
			bundleName: 'settings-font-validation-client.mjs',
			files: {
				'SettingsHarness.svelte': `<script lang="ts">
	import Settings from ${JSON.stringify(settingsPath)};
	import type { Preferences } from ${JSON.stringify(FRONTEND_ROOT + '/src/state/preferences.ts')};
	import type { Language } from ${JSON.stringify(FRONTEND_ROOT + '/src/i18n/text.ts')};

	let {
		initialPreferences,
		initialLocale,
		initialNotice = '',
		onChange,
		onRestore,
		onController
	}: {
		initialPreferences: Preferences;
		initialLocale?: Language;
		initialNotice?: string;
		onChange: <K extends keyof Preferences>(key: K, value: Preferences[K]) => void;
		onRestore: () => void;
		onController?: (ctrl: {
			setLocale: (next: Language) => void;
			setPreferences: (next: Preferences) => void;
		}) => void;
	} = $props();

	let preferences = $state<Preferences>({ ...initialPreferences });
	let locale = $state<Language | undefined>(initialLocale);
	let notice = $state<string>(initialNotice);

	function handleInternalChange<K extends keyof Preferences>(key: K, value: Preferences[K]) {
		preferences = { ...preferences, [key]: value };
		onChange(key, value);
	}

	onController?.({
		setLocale: (next: Language) => { locale = next; },
		setPreferences: (next: Preferences) => { preferences = next; }
	});
</script>

<Settings
	{preferences}
	{locale}
	{notice}
	onChange={handleInternalChange}
	{onRestore}
/>
`
			},
			entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import SettingsHarness from ${JSON.stringify(filePath('SettingsHarness.svelte'))};
export { mount, unmount, flushSync, tick, SettingsHarness };
`
		});
	},
	{ timeout: 120_000 }
);

test(
	'Settings font size validates empty/fractional/range input, updates via external preferences, and clears draft on restore even when default font is active',
	{ timeout: 30_000 },
	async () => {
		assert.ok(harness, 'Vite-built Svelte client harness must be initialized');
		const win = harness.dom.window;
		const api = harness.client;
		const container = harness.target;
		assert.ok(container);

		const committedChanges: Array<{ key: string; value: unknown }> = [];
		let restoreCount = 0;
		let controller!: {
			setLocale: (next: Language) => void;
			setPreferences: (next: Preferences) => void;
		};

		let mounted: unknown;
		try {
			mounted = api.mount(api.SettingsHarness, {
				target: container,
				props: {
					initialPreferences: { ...DEFAULT_PREFERENCES, sourceFontSize: 14 },
					initialLocale: 'zh-Hant',
					onChange: (key: string, value: unknown) => {
						committedChanges.push({ key, value });
					},
					onRestore: () => {
						restoreCount++;
					},
					onController: (ctrl: typeof controller) => {
						controller = ctrl;
					}
				}
			});
			api.flushSync();
			await api.tick();

			const aside = container.querySelector('aside');
			assert.ok(aside, 'Aside navigation element must exist');
			const navButtons = Array.from(aside.querySelectorAll('button'));
			const editorNavBtn = navButtons[2];
			assert.ok(editorNavBtn, 'Editor nav button must exist');

			// Navigate to Editor section
			editorNavBtn.click();
			api.flushSync();
			await api.tick();
			assert.equal(container.querySelectorAll('section').length, 1, 'Must render only the selected category panel');
			const editorHeading = container.querySelector<HTMLHeadingElement>('#editor-preferences');
			assert.ok(editorHeading, 'Editor preferences heading must exist');
			assert.equal(win.document.activeElement, editorHeading, 'Focus must move to Editor heading');

			const input = container.querySelector<HTMLInputElement>('#source-font-size');
			assert.ok(input, 'Font size input must exist');
			assert.equal(input.value, '14', 'Initial font size must match preferences');
			assert.equal(input.getAttribute('aria-invalid'), null);
			assert.equal(container.querySelector('#source-font-size-error'), null);

			// 1. Empty draft validation
			input.value = '';
			input.dispatchEvent(new win.Event('input', { bubbles: true }));
			input.dispatchEvent(new win.Event('change', { bubbles: true }));
			api.flushSync();
			await api.tick();

			assert.equal(input.value, '', 'Empty input must remain preserved as draft');
			assert.equal(committedChanges.length, 0, 'No preference change committed for empty input');
			assert.equal(input.getAttribute('aria-invalid'), 'true');
			assert.equal(input.getAttribute('aria-describedby'), 'source-font-size-error');
			assert.ok(container.querySelector('#source-font-size-error'));

			// 2. Fractional value validation
			input.value = '16.5';
			input.dispatchEvent(new win.Event('input', { bubbles: true }));
			input.dispatchEvent(new win.Event('change', { bubbles: true }));
			api.flushSync();
			await api.tick();

			assert.equal(input.value, '16.5');
			assert.equal(committedChanges.length, 0);
			const errorEl = container.querySelector<HTMLElement>('#source-font-size-error');
			assert.ok(errorEl);
			assert.match(errorEl.textContent ?? '', /整數/);

			// 3. Locale change preserves invalid draft and translates error
			controller.setLocale('en');
			api.flushSync();
			await api.tick();

			assert.equal(input.value, '16.5');
			const errorElEn = container.querySelector<HTMLElement>('#source-font-size-error');
			assert.ok(errorElEn);
			assert.match(errorElEn.textContent ?? '', /integer/i);

			// 4. Out-of-bounds input (too high: 30, and too low: 10)
			input.value = '30';
			input.dispatchEvent(new win.Event('input', { bubbles: true }));
			input.dispatchEvent(new win.Event('change', { bubbles: true }));
			api.flushSync();
			await api.tick();

			assert.equal(input.value, '30');
			assert.equal(committedChanges.length, 0);
			assert.match(container.querySelector('#source-font-size-error')?.textContent ?? '', /between 12 and 24/i);

			input.value = '10';
			input.dispatchEvent(new win.Event('input', { bubbles: true }));
			input.dispatchEvent(new win.Event('change', { bubbles: true }));
			api.flushSync();
			await api.tick();

			assert.equal(input.value, '10');
			assert.equal(committedChanges.length, 0);
			assert.match(container.querySelector('#source-font-size-error')?.textContent ?? '', /between 12 and 24/i);

			// 5. Valid input commits exact contract once and clears error
			input.value = '18';
			input.dispatchEvent(new win.Event('input', { bubbles: true }));
			input.dispatchEvent(new win.Event('change', { bubbles: true }));
			api.flushSync();
			await api.tick();

			assert.equal(committedChanges.length, 1);
			assert.deepEqual(committedChanges[0], { key: 'sourceFontSize', value: 18 });
			assert.equal(input.value, '18');
			assert.equal(input.getAttribute('aria-invalid'), null);
			assert.equal(container.querySelector('#source-font-size-error'), null);

			// 6. External preferences update synchronizes input and clears draft/error
			controller.setPreferences({ ...DEFAULT_PREFERENCES, sourceFontSize: 20 });
			api.flushSync();
			await api.tick();

			assert.equal(input.value, '20');
			assert.equal(input.getAttribute('aria-invalid'), null);

			// 7. Reset preferences back to default 14 first
			controller.setPreferences({ ...DEFAULT_PREFERENCES, sourceFontSize: 14 });
			api.flushSync();
			await api.tick();
			assert.equal(input.value, '14');

			// Now introduce an invalid draft while current active pref is already default 14
			input.value = '99';
			input.dispatchEvent(new win.Event('input', { bubbles: true }));
			input.dispatchEvent(new win.Event('change', { bubbles: true }));
			api.flushSync();
			await api.tick();
			assert.equal(input.value, '99');
			assert.equal(input.getAttribute('aria-invalid'), 'true');

			// Navigate to Restore defaults section
			const restoreNavBtn = navButtons.find(button => /恢復預設值|Restore defaults/.test(button.textContent ?? ''));
			assert.ok(restoreNavBtn, 'Restore defaults nav button must exist');
			restoreNavBtn.click();
			api.flushSync();
			await api.tick();
			assert.equal(container.querySelectorAll('section').length, 1, 'Must render only the selected category panel');
			const restoreHeading = container.querySelector<HTMLHeadingElement>('#restore-preferences');
			assert.ok(restoreHeading, 'Restore defaults heading must exist');
			assert.equal(win.document.activeElement, restoreHeading, 'Focus must move to Restore defaults heading');

			// Click the actual Restore defaults button
			const restoreBtn = container.querySelector<HTMLButtonElement>('.restore-button');
			assert.ok(restoreBtn, 'Restore defaults button must exist');
			restoreBtn.click();
			api.flushSync();
			await api.tick();

			assert.equal(restoreCount, 1, 'Restore callback must be called exactly once');

			// Reopen Editor section to query fresh remounted input (never detached node)
			editorNavBtn.click();
			api.flushSync();
			await api.tick();
			assert.equal(container.querySelectorAll('section').length, 1, 'Must render only the selected category panel');
			assert.equal(win.document.activeElement, container.querySelector('#editor-preferences'), 'Focus must move to Editor heading');

			const freshInput = container.querySelector<HTMLInputElement>('#source-font-size');
			assert.ok(freshInput, 'Freshly remounted font size input must exist');
			assert.equal(freshInput.value, '14', 'Restore must reset invalid draft to default 14 even when pref was already 14');
			assert.equal(freshInput.getAttribute('aria-invalid'), null);
			assert.equal(container.querySelector('#source-font-size-error'), null);
		} finally {
			if (mounted !== undefined) {
				await api.unmount(mounted);
				api.flushSync();
			}
		}
	}
);
