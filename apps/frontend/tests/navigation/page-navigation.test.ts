import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { createSvelteClientHarness, FRONTEND_ROOT, JSDOM, toPosixPath } from '../helpers/svelte-client-harness.ts';
import { helpTopics, helpTopic, type HelpTopic } from '../../src/features/help/topics.ts';
import { templateOptions, createDraft } from '../../src/features/files/templates.ts';
import type { Language } from '../../src/i18n/text.ts';

const helpPath = toPosixPath(new URL('../../src/pages/Help.svelte', import.meta.url));
const releasePath = toPosixPath(new URL('../../src/pages/ReleaseNotes.svelte', import.meta.url));

const harness = await createSvelteClientHarness<{ HelpHarness: unknown; ReleaseHarness: unknown }>({
	prefix: 'svelte-page-nav-',
	bundleName: 'page-client.mjs',
	html: '<!DOCTYPE html><html lang="zh-Hant"><body><div id="app"></div></body></html>',
	url: 'https://modutex.test/#/help/getting-started',
	files: {
		'HelpHarness.svelte': `<script lang="ts">
	import Help from ${JSON.stringify(helpPath)};
	import type { HelpTopic } from ${JSON.stringify(FRONTEND_ROOT + '/src/features/help/topics.ts')};
	import type { Language } from ${JSON.stringify(FRONTEND_ROOT + '/src/i18n/text.ts')};
	let { initialTopic = 'getting-started', initialLocale = 'zh-Hant', bindHarness }: {
		initialTopic?: HelpTopic; initialLocale?: Language;
		bindHarness?: (api: { setTopic: (v: HelpTopic) => void; setLocale: (v: Language) => void; getTopic: () => HelpTopic; getLocale: () => Language }) => void;
	} = $props();
	let topic = $state<HelpTopic>(initialTopic), locale = $state<Language>(initialLocale);
	const api = { setTopic: (v: HelpTopic) => { topic = v; }, setLocale: (v: Language) => { locale = v; }, getTopic: () => topic, getLocale: () => locale };
	bindHarness?.(api);
	export const { setTopic, setLocale, getTopic, getLocale } = api;
</script>
<Help {topic} {locale} />`,
		'ReleaseHarness.svelte': `<script lang="ts">
	import ReleaseNotes from ${JSON.stringify(releasePath)};
	import type { Language } from ${JSON.stringify(FRONTEND_ROOT + '/src/i18n/text.ts')};
	let { initialLimitations = false, initialLocale = 'zh-Hant', bindHarness }: {
		initialLimitations?: boolean; initialLocale?: Language;
		bindHarness?: (api: { setLimitations: (v: boolean) => void; setLocale: (v: Language) => void; getLimitations: () => boolean; getLocale: () => Language }) => void;
	} = $props();
	let showLimitations = $state<boolean>(initialLimitations), locale = $state<Language>(initialLocale);
	const api = { setLimitations: (v: boolean) => { showLimitations = v; }, setLocale: (v: Language) => { locale = v; }, getLimitations: () => showLimitations, getLocale: () => locale };
	bindHarness?.(api);
	export const { setLimitations, setLocale, getLimitations, getLocale } = api;
</script>
<ReleaseNotes {showLimitations} {locale} />`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import HelpHarness from ${JSON.stringify(filePath('HelpHarness.svelte'))};
import ReleaseHarness from ${JSON.stringify(filePath('ReleaseHarness.svelte'))};
export { mount, unmount, flushSync, tick, HelpHarness, ReleaseHarness };\n`,
	setupDom: (d) => {
		if (!Reflect.has(d.window.HTMLElement.prototype, 'scrollIntoView')) {
			Reflect.set(d.window.HTMLElement.prototype, 'scrollIntoView', function (this: HTMLElement) {});
		}
	}
});
const { dom } = harness;
const { mount, unmount, flushSync, HelpHarness, ReleaseHarness } = harness.client;
let ssrServer: Awaited<ReturnType<typeof createServer>> | null = null;
async function getSsr() {
	if (!ssrServer) ssrServer = await createServer({ root: FRONTEND_ROOT, server: { middlewareMode: true, hmr: false, ws: false }, logLevel: 'error' });
	const { render } = await ssrServer.ssrLoadModule('svelte/server');
	return { server: ssrServer, render };
}
function withDom(html: string, fn: (doc: Document) => void) {
	const d = new JSDOM(html);
	try { fn(d.window.document); } finally { d.window.close(); }
}
test.after(async () => {
	if (ssrServer) await ssrServer.close();
	harness.dispose();
});

test('compiled Svelte CLIENT Help page: focus targets on click navigation and no focus stealing on mount or locale update', async () => {
	const container = dom.window.document.getElementById('app')!;
	container.innerHTML = '';
	let api!: { setTopic: (v: HelpTopic) => void; setLocale: (v: Language) => void };
	const instance = mount(HelpHarness, {
		target: container,
		props: { initialTopic: 'getting-started', initialLocale: 'zh-Hant', bindHarness: (a: typeof api) => { api = a; } }
	});
	flushSync();
	const editorInput = dom.window.document.createElement('input');
	dom.window.document.body.appendChild(editorInput);
	try {
		const heading = dom.window.document.querySelector<HTMLHeadingElement>('#help-heading')!;
		assert.equal(heading.textContent, '開始使用');
		assert.notEqual(dom.window.document.activeElement, heading, 'Initial mount must not steal focus');

		editorInput.focus();
		assert.equal(dom.window.document.activeElement, editorInput);
		api.setLocale('en'); flushSync();
		assert.equal(heading.textContent, 'Getting started');
		assert.equal(dom.window.document.activeElement, editorInput, 'Locale update must preserve focus');

		container.querySelector<HTMLAnchorElement>('nav a[href="#/help/shortcuts"]')!.click();
		api.setTopic('shortcuts'); flushSync();
		assert.equal(dom.window.document.activeElement, heading);
		assert.equal(heading.textContent, 'Shortcuts');

		editorInput.focus();
		api.setTopic('compilation'); flushSync();
		assert.equal(dom.window.document.activeElement, heading);
		assert.equal(heading.textContent, 'PDF compilation');

		editorInput.focus();
		api.setLocale('zh-Hant'); flushSync();
		assert.equal(dom.window.document.activeElement, editorInput);
		assert.equal(heading.textContent, 'PDF 編譯');
	} finally {
		editorInput.remove();
		await unmount(instance);
	}
});

test('compiled Svelte CLIENT ReleaseNotes page: focuses actual version section heading on selection and preserves focus on locale update', async () => {
	const container = dom.window.document.getElementById('app')!;
	container.innerHTML = '';
	let api!: { setLimitations: (v: boolean) => void; setLocale: (v: Language) => void };
	const instance = mount(ReleaseHarness, {
		target: container,
		props: { initialLimitations: false, initialLocale: 'zh-Hant', bindHarness: (a: typeof api) => { api = a; } }
	});
	flushSync();
	const externalButton = dom.window.document.createElement('button');
	dom.window.document.body.appendChild(externalButton);
	try {
		const mainHeading = dom.window.document.querySelector<HTMLHeadingElement>('#release-heading')!;
		const versionHeading = dom.window.document.querySelector<HTMLHeadingElement>('#version-heading')!;
		assert.notEqual(dom.window.document.activeElement, mainHeading);
		assert.notEqual(dom.window.document.activeElement, versionHeading);

		externalButton.focus();
		api.setLocale('en'); flushSync();
		assert.equal(mainHeading.textContent, 'Release notes');
		assert.equal(dom.window.document.activeElement, externalButton);

		const versionLinks = Array.from(container.querySelectorAll<HTMLAnchorElement>('aside .version-nav-link'));
		assert.ok(versionLinks.length >= 2);
		const expectedLatestVersion = versionLinks[0]!.textContent!.trim();
		versionLinks[0]!.click(); flushSync();
		assert.equal(dom.window.document.activeElement, versionHeading);
		assert.equal(versionHeading.textContent?.trim(), expectedLatestVersion);

		externalButton.focus();
		container.querySelector<HTMLAnchorElement>('aside a[href="#/release-notes/limitations"]')!.click();
		flushSync();
		assert.equal(dom.window.document.activeElement, mainHeading);

		externalButton.focus();
		api.setLimitations(true); flushSync();
		assert.equal(dom.window.document.activeElement, mainHeading);
		assert.equal(mainHeading.textContent, 'Known limitations');

		externalButton.focus();
		api.setLimitations(false); flushSync();
		const updatedVersionHeading = dom.window.document.querySelector<HTMLHeadingElement>('#version-heading')!;
		assert.equal(dom.window.document.activeElement, updatedVersionHeading);
		assert.equal(updatedVersionHeading.textContent?.trim(), expectedLatestVersion);
	} finally {
		externalButton.remove();
		await unmount(instance);
	}
});

test('compiled Svelte Home page SSR renders rendered structure, actions, and constrained documents (SSR attributes coverage)', { timeout: 20000 }, async () => {
	const { server, render } = await getSsr();
	const homeModule = await server.ssrLoadModule('/src/pages/Home.svelte');

	withDom(render(homeModule.default, {
		props: {
			desktop: true, busy: false, locale: 'zh-Hant', currentName: 'Thesis/main.tex', dirty: true,
			recent: [
				{ id: 'rec-1', label: 'Thesis', entryPath: 'chapters/intro-and-background.tex' },
				{ id: 'rec-2', label: 'Paper', entryPath: 'sections/methodology-extended.tex' }
			],
			onOpen: () => {}, onCreate: () => {}, onRecent: () => {}, onRemoveRecent: () => {}
		}
	}).body, (doc) => {
		assert.equal(doc.querySelector('main.home')?.getAttribute('aria-labelledby'), 'home-title');
		assert.equal(doc.querySelector('#home-title')?.textContent, '文件');
		const actionButtons = [...doc.querySelectorAll('.open-actions button')];
		assert.equal(actionButtons.length, 3);
		for (const label of ['開啟資料夾', '開啟文件', '新文件']) assert.ok(actionButtons.some((b) => b.textContent?.includes(label)));

		const currentLink = doc.querySelector('.current-document a')!;
		assert.equal(currentLink.getAttribute('href'), '#/workbench');
		assert.match(currentLink.textContent || '', /Thesis\/main\.tex/);
		assert.match(currentLink.textContent || '', /未儲存/);

		const recentRows = [...doc.querySelectorAll('.recent-row')];
		assert.equal(recentRows.length, 2);
		assert.ok(recentRows[0]?.querySelector('.recent-open')?.getAttribute('aria-label')?.includes('Thesis / chapters/intro-and-background.tex'));
		assert.ok(recentRows[0]?.querySelector('.recent-remove')?.getAttribute('aria-label')?.includes('Thesis'));
		assert.equal(recentRows[0]?.querySelector('.recent-open .recent-path')?.textContent, 'Thesis / chapters/intro-and-background.tex');

		const templateButtons = [...doc.querySelectorAll('.templates .template-button')];
		assert.equal(templateButtons.length, 3);
		for (const [i, label] of ['空白文件', '文章', '報告'].entries()) assert.ok(templateButtons[i]?.textContent?.includes(label));

		const helpLinks = [...doc.querySelectorAll('.help-links a')];
		assert.deepEqual(helpLinks.map((a) => a.getAttribute('href')), ['#/help/getting-started', '#/help/licenses']);
		assert.equal(doc.querySelector('.browser-note'), null);
	});

	withDom(render(homeModule.default, {
		props: { desktop: false, busy: true, locale: 'en', currentName: 'saved-article.tex', dirty: false, onOpen: () => {}, onCreate: () => {} }
	}).body, (doc) => {
		assert.equal(doc.querySelector('#home-title')?.textContent, 'Documents');
		const actionButtons = [...doc.querySelectorAll('.open-actions button')];
		assert.equal(actionButtons.length, 2);
		assert.ok(!actionButtons.some((b) => b.textContent?.includes('folder')));
		for (const button of actionButtons) assert.ok(button.hasAttribute('disabled'));
		assert.match(doc.querySelector('.current-document a')?.textContent || '', /Back to workbench/);
		assert.match(doc.querySelector('.browser-note')?.textContent || '', /browser/i);
	});
});

test('compiled Svelte Help page SSR renders category navigation active semantics (SSR attributes coverage)', { timeout: 20000 }, async () => {
	const { server, render } = await getSsr();
	const helpModule = await server.ssrLoadModule('/src/pages/Help.svelte');
	for (const topic of helpTopics) {
		withDom(render(helpModule.default, { props: { topic: topic.id, locale: 'zh-Hant' } }).body, (doc) => {
			assert.equal(doc.querySelector('nav [aria-current="page"]')?.getAttribute('href'), `#/help/${topic.id}`);
			const heading = doc.querySelector('#help-heading')!;
			assert.equal(heading.getAttribute('tabindex'), '-1');
			assert.ok(heading.textContent?.trim().length);
			assert.ok(doc.querySelector('header a[href="#/workbench"]'));
			assert.equal(doc.querySelector('nav a[href="#/help/installation"]'), null);
		});
	}
	withDom(render(helpModule.default, { props: { topic: 'shortcuts', locale: 'en' } }).body, (doc) => {
		assert.equal(doc.querySelector('#help-heading')?.textContent, 'Shortcuts');
		assert.equal(doc.querySelector('header a[href="#/workbench"]')?.textContent, 'Back to workbench');
	});
});

test('compiled Svelte ReleaseNotes page SSR renders version index active semantics (SSR attributes coverage)', { timeout: 20000 }, async () => {
	const { server, render } = await getSsr();
	const releaseModule = await server.ssrLoadModule('/src/pages/ReleaseNotes.svelte');

	withDom(render(releaseModule.default, { props: { showLimitations: false, locale: 'zh-Hant' } }).body, (doc) => {
		const heading = doc.querySelector('#release-heading')!;
		assert.equal(heading.getAttribute('tabindex'), '-1');
		assert.equal(heading.textContent, '版本紀錄');
		const firstVersion = doc.querySelector('aside .version-nav-link')?.textContent?.trim();
		assert.ok(firstVersion);
		assert.equal(doc.querySelector('aside [aria-current="page"]')?.textContent?.trim(), firstVersion);
		assert.equal(doc.querySelector('aside a[href="#/release-notes/limitations"]')?.getAttribute('aria-current'), null);
		assert.ok(doc.querySelector('header a[href="#/workbench"]'));
	});

	withDom(render(releaseModule.default, { props: { showLimitations: true, locale: 'zh-Hant' } }).body, (doc) => {
		const heading = doc.querySelector('#release-heading')!;
		assert.equal(heading.getAttribute('tabindex'), '-1');
		assert.equal(heading.textContent, '已知限制');
		assert.equal(doc.querySelector('aside [aria-current="page"]')?.getAttribute('href'), '#/release-notes/limitations');
	});

	withDom(render(releaseModule.default, { props: { showLimitations: true, locale: 'en' } }).body, (doc) => {
		assert.equal(doc.querySelector('#release-heading')?.textContent, 'Known limitations');
	});
});

test('public service functions and real document operations satisfy navigation contract', () => {
	for (const topic of helpTopics) assert.equal(helpTopic(`#/help/${topic.id}`), topic.id);
	assert.equal(helpTopic('#/help/invalid-topic'), 'getting-started');
	assert.equal(helpTopic('#/'), 'getting-started');
	assert.equal(templateOptions.length, 3);
	for (const option of templateOptions) {
		const draft = createDraft(option.id);
		assert.ok(draft.toBytes().length > 0);
		assert.match(new TextDecoder().decode(draft.toBytes()), /\\documentclass/);
	}
	assert.throws(() => createDraft('unknown-template'), /BAD_TEMPLATE/);
});
