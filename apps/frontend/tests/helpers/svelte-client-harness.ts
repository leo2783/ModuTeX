// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, type PluginOption } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { domGlobalKeys } from './dom-globals.ts';
import { restoreGlobals } from './restore-globals.ts';

export type DOMWindow = Window & typeof globalThis & { close(): void };

const require = createRequire(import.meta.url);
export const { JSDOM } = require('jsdom') as {
	JSDOM: new (
		html?: string,
		options?: { url?: string; storageQuota?: number; pretendToBeVisual?: boolean }
	) => { window: DOMWindow };
};

export const FRONTEND_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/');

export function toPosixPath(target: URL | string): string {
	return (target instanceof URL ? fileURLToPath(target) : target).replaceAll('\\', '/');
}

const EXTRA_DOM_KEYS = [
	'Window',
	'DOMRect',
	'NodeFilter',
	'ResizeObserver',
	'AbortController',
	'AbortSignal',
	'HTMLMediaElement',
	'HTMLAudioElement',
	'HTMLVideoElement',
	'HTMLFieldSetElement',
	'HTMLDetailsElement',
	'HTMLSummaryElement',
	'HTMLDivElement',
	'HTMLSpanElement',
	'HTMLParagraphElement',
	'HTMLHeadingElement',
	'HTMLOptionElement',
	'HTMLFormElement',
	'HTMLTextAreaElement',
	'HTMLTemplateElement',
	'HTMLStyleElement',
	'HTMLLinkElement',
	'HTMLPreElement',
	'HTMLAnchorElement',
	'HTMLCanvasElement',
	'HTMLLegendElement',
	'HTMLLabelElement',
	'HTMLTableElement',
	'HTMLTableSectionElement',
	'HTMLTableRowElement',
	'HTMLTableCellElement',
	'HTMLTableColElement',
	'Storage',
	'StorageEvent',
	'BeforeUnloadEvent',
	'HashChangeEvent',
	'UIEvent',
	'FocusEvent',
	'CustomEvent',
	'InputEvent',
	'PointerEvent',
	'Range',
	'Selection',
	'DOMParser',
	'customElements',
	'getComputedStyle',
	'requestAnimationFrame',
	'cancelAnimationFrame'
] as const;

export function installMatchMediaShim(win: DOMWindow, matchesQuery: (query: string) => boolean = () => false): () => void {
	const original = Object.getOwnPropertyDescriptor(win, 'matchMedia');
	class JSDOMMediaQueryList extends win.EventTarget implements MediaQueryList {
		readonly media: string;
		readonly matches: boolean;
		onchange: ((this: MediaQueryList, event: MediaQueryListEvent) => void) | null = null;
		constructor(query: string) {
			super();
			this.media = query;
			this.matches = matchesQuery(query);
		}
		addListener(callback: ((this: MediaQueryList, event: MediaQueryListEvent) => void) | null): void {
			if (callback) this.addEventListener('change', callback as unknown as EventListener);
		}
		removeListener(callback: ((this: MediaQueryList, event: MediaQueryListEvent) => void) | null): void {
			if (callback) this.removeEventListener('change', callback as unknown as EventListener);
		}
	}
	Object.defineProperty(win, 'matchMedia', {
		value: (query: string) => new JSDOMMediaQueryList(query),
		writable: true,
		configurable: true
	});
	return () => {
		if (original === undefined) Reflect.deleteProperty(win, 'matchMedia');
		else Object.defineProperty(win, 'matchMedia', original);
	};
}

export interface ConfirmationObserver {
	readonly messages: string[];
	readonly choices: boolean[];
	unexpectedCalls(): number;
	reset(): void;
	assertNoneSince(start: number): void;
	assertOneSince(start: number, expectedMessage: string): void;
	restore(): void;
}

export function installConfirmationObserver(win: DOMWindow): ConfirmationObserver {
	const original = Object.getOwnPropertyDescriptor(win, 'confirm');
	const messages: string[] = [];
	const choices: boolean[] = [];
	let unexpectedCalls = 0;

	Object.defineProperty(win, 'confirm', {
		value: (message?: string): boolean => {
			messages.push(message ?? '');
			const choice = choices.shift();
			if (choice === undefined) {
				unexpectedCalls++;
				throw new Error('No explicit test user response was queued for window.confirm');
			}
			return choice;
		},
		writable: true,
		configurable: true
	});

	return {
		messages,
		choices,
		unexpectedCalls: () => unexpectedCalls,
		reset() {
			messages.length = 0;
			choices.length = 0;
			unexpectedCalls = 0;
		},
		assertNoneSince(start: number) {
			assert.equal(unexpectedCalls, 0, 'Every window.confirm call must have an explicit test response');
			assert.deepEqual(messages.slice(start), [], 'This operation must not request confirmation');
			assert.equal(choices.length, 0, 'No test user response should be left unused');
		},
		assertOneSince(start: number, expectedMessage: string) {
			assert.equal(unexpectedCalls, 0, 'Every window.confirm call must have an explicit test response');
			assert.deepEqual(messages.slice(start), [expectedMessage]);
			assert.equal(choices.length, 0, 'The component must consume the explicit user response');
		},
		restore() {
			if (original === undefined) Reflect.deleteProperty(win, 'confirm');
			else Object.defineProperty(win, 'confirm', original);
		}
	};
}

export interface SvelteClientHarness<TModule = Record<string, unknown>> {
	readonly dom: { window: DOMWindow };
	readonly target: HTMLElement;
	readonly tempDir: string;
	readonly client: TModule & {
		mount: (component: unknown, options: { target: HTMLElement; props: Record<string, unknown> }) => unknown;
		unmount: (instance: unknown, options?: { outro?: boolean }) => Promise<void>;
		flushSync: (fn?: () => void) => void;
		tick: () => Promise<void>;
	};
	readonly previousDescriptors: Map<string, PropertyDescriptor | undefined>;
	dispose(): void;
}

export interface SvelteClientHarnessOptions {
	prefix: string;
	componentUrl?: URL;
	exportName?: string;
	files?: Record<string, string>;
	entrySource?: (ctx: { tempDir: string; filePath: (name: string) => string }) => string;
	bundleName?: string;
	url?: string;
	html?: string;
	storageQuota?: number;
	pretendToBeVisual?: boolean;
	emitCss?: boolean;
	dedupe?: string[];
	workerFormat?: 'es' | 'iife';
	extraPlugins?: PluginOption[];
	setupDom?: (
		dom: { window: DOMWindow },
		previousDescriptors: Map<string, PropertyDescriptor | undefined>
	) => (() => void) | void;
}

export async function createSvelteClientHarness<TModule = Record<string, unknown>>(
	options: SvelteClientHarnessOptions
): Promise<SvelteClientHarness<TModule>> {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix));
	const filePath = (name: string): string => path.join(tempDir, name).replaceAll('\\', '/');
	const entryFile = path.join(tempDir, 'entry.js');
	const bundleName = options.bundleName ?? `${(options.exportName ?? 'client').toLowerCase()}-client.mjs`;

	let disposed = false;
	let dom: { window: DOMWindow } | null = null;
	let teardownDom: (() => void) | void;
	const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();

	const cleanup = (): void => {
		if (disposed) return;
		disposed = true;
		if (teardownDom) {
			try {
				teardownDom();
			} catch {
				// Continue cleanup even if custom teardown throws.
			}
			teardownDom = undefined;
		}
		if (dom) {
			try {
				dom.window.close();
			} catch {
				// Ignore close errors.
			}
			dom = null;
		}
		restoreGlobals(previousDescriptors);
		fs.rmSync(tempDir, { recursive: true, force: true });
	};

	try {
		if (options.files) {
			for (const [name, content] of Object.entries(options.files)) {
				const full = path.join(tempDir, name);
				fs.mkdirSync(path.dirname(full), { recursive: true });
				fs.writeFileSync(full, content);
			}
		}

		const entryContent = options.entrySource
			? options.entrySource({ tempDir: tempDir.replaceAll('\\', '/'), filePath })
			: (() => {
					if (!options.componentUrl || !options.exportName) {
						throw new Error('createSvelteClientHarness requires either entrySource or componentUrl + exportName');
					}
					const componentPath = toPosixPath(options.componentUrl);
					return `import { mount, unmount, flushSync, tick } from 'svelte';\nimport ${options.exportName} from ${JSON.stringify(componentPath)};\nexport { mount, unmount, flushSync, tick, ${options.exportName} };\n`;
				})();
		fs.writeFileSync(entryFile, entryContent);

		await build({
			configFile: false,
			root: FRONTEND_ROOT,
			...(options.workerFormat ? { worker: { format: options.workerFormat } } : {}),
			plugins: [svelte({ emitCss: options.emitCss ?? false }), ...(options.extraPlugins ?? [])],
			resolve: { dedupe: options.dedupe ?? ['svelte'], conditions: ['browser', 'default'] },
			build: {
				write: true,
				outDir: tempDir,
				emptyOutDir: false,
				lib: { entry: entryFile, formats: ['es'], fileName: () => bundleName },
				sourcemap: false,
				minify: false
			},
			logLevel: 'silent'
		});

		dom = new JSDOM(options.html ?? '<!DOCTYPE html><html><body><div id="app"></div></body></html>', {
			url: options.url ?? 'https://modutex.test/',
			...(options.storageQuota !== undefined ? { storageQuota: options.storageQuota } : {}),
			...(options.pretendToBeVisual !== undefined ? { pretendToBeVisual: options.pretendToBeVisual } : {})
		});

		for (const key of [...domGlobalKeys, ...EXTRA_DOM_KEYS]) {
			if (previousDescriptors.has(key)) continue;
			previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			if (key in dom.window) {
				const raw = Reflect.get(dom.window, key);
				const value =
					(key === 'getComputedStyle' || key === 'requestAnimationFrame' || key === 'cancelAnimationFrame') &&
					typeof raw === 'function'
						? raw.bind(dom.window)
						: raw;
				Object.defineProperty(globalThis, key, {
					value,
					configurable: true,
					writable: true
				});
			}
		}

		if (!options.pretendToBeVisual) {
			if (!previousDescriptors.has('requestAnimationFrame')) {
				previousDescriptors.set('requestAnimationFrame', Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame'));
			}
			Object.defineProperty(globalThis, 'requestAnimationFrame', {
				value: (callback: FrameRequestCallback) => setTimeout(callback, 0),
				writable: true,
				configurable: true
			});
			if (!previousDescriptors.has('cancelAnimationFrame')) {
				previousDescriptors.set('cancelAnimationFrame', Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame'));
			}
			Object.defineProperty(globalThis, 'cancelAnimationFrame', {
				value: (id: number) => clearTimeout(id),
				writable: true,
				configurable: true
			});
		}

		teardownDom = options.setupDom?.(dom, previousDescriptors);

		const client = (await import(
			pathToFileURL(path.join(tempDir, bundleName)).href
		)) as SvelteClientHarness<TModule>['client'];

		return {
			dom,
			target: dom.window.document.getElementById('app')!,
			tempDir,
			client,
			previousDescriptors,
			dispose: cleanup
		};
	} catch (error) {
		cleanup();
		throw error;
	}
}

export interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly resolve: (value: T | PromiseLike<T>) => void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

export async function waitFor<T>(
	read: () => T | undefined,
	milliseconds = 10_000,
	pump?: () => Promise<void> | void,
	message = 'Timed out waiting for condition'
): Promise<T> {
	const deadline = Date.now() + milliseconds;
	while (Date.now() < deadline) {
		if (pump) await pump();
		const value = read();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(message);
}

export function installWorkbenchDomShims(
	win: DOMWindow,
	previousDescriptors: Map<string, PropertyDescriptor | undefined>,
	matchesQuery: (query: string) => boolean = (q) => q === '(min-width: 961px)'
): () => void {
	Object.defineProperty(win.Range.prototype, 'getClientRects', { value: () => [], configurable: true });
	Object.defineProperty(win.Range.prototype, 'getBoundingClientRect', { value: () => new win.DOMRect(), configurable: true });
	const restoreMatchMedia = installMatchMediaShim(win, matchesQuery);
	class ObserverStub {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	for (const key of ['ResizeObserver', 'IntersectionObserver']) {
		if (!previousDescriptors.has(key)) {
			previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		}
		Object.defineProperty(globalThis, key, { value: ObserverStub, writable: true, configurable: true });
		Object.defineProperty(win, key, { value: ObserverStub, configurable: true });
	}
	return restoreMatchMedia;
}

export async function drainUnmount(
	client: Pick<SvelteClientHarness['client'], 'unmount' | 'flushSync'>,
	component: unknown
): Promise<void> {
	const unmounting = client.unmount(component);
	try {
		client.flushSync();
	} finally {
		try { await unmounting; } finally { client.flushSync(); }
	}
}

export async function settleClient(
	client: Pick<SvelteClientHarness['client'], 'flushSync' | 'tick'>,
	rounds = 2
): Promise<void> {
	client.flushSync();
	for (let i = 0; i < rounds; i++) {
		await client.tick();
		client.flushSync();
	}
}

export function installPointerEventPolyfill(
	win: DOMWindow,
	previousDescriptors: Map<string, PropertyDescriptor | undefined>,
	stubCapture = false
): void {
	if (!Reflect.has(win, 'PointerEvent')) {
		class PointerEventPolyfill extends win.MouseEvent {
			readonly pointerId: number;
			readonly width: number;
			readonly height: number;
			readonly pressure: number;
			readonly pointerType: string;
			readonly isPrimary: boolean;
			constructor(type: string, params: PointerEventInit = {}) {
				super(type, params);
				this.pointerId = params.pointerId ?? 1;
				this.width = params.width ?? 1;
				this.height = params.height ?? 1;
				this.pressure = params.pressure ?? 0;
				this.pointerType = params.pointerType ?? 'mouse';
				this.isPrimary = params.isPrimary ?? true;
			}
		}
		Reflect.set(win, 'PointerEvent', PointerEventPolyfill);
		if (!previousDescriptors.has('PointerEvent')) {
			previousDescriptors.set('PointerEvent', Object.getOwnPropertyDescriptor(globalThis, 'PointerEvent'));
		}
		Object.defineProperty(globalThis, 'PointerEvent', { value: PointerEventPolyfill, writable: true, configurable: true });
	}
	if (stubCapture && !win.Element.prototype.setPointerCapture) {
		win.Element.prototype.setPointerCapture = () => {};
		win.Element.prototype.releasePointerCapture = () => {};
		win.Element.prototype.hasPointerCapture = () => false;
	}
}

export async function boundedWait<T>(label: string, promise: Promise<T>, timeoutMs = 5_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export function createTablePanelHarness(
	options: Omit<SvelteClientHarnessOptions, 'files' | 'entrySource' | 'componentUrl' | 'exportName'> & {
		exportName?: string;
	}
): Promise<SvelteClientHarness<Record<string, unknown>>> {
	const tablePanelPath = toPosixPath(new URL('../../src/features/tables/TablePanel.svelte', import.meta.url));
	const sourcePath = toPosixPath(new URL('../../src/features/tables/source.ts', import.meta.url));
	const exportName = options.exportName ?? 'TablePanelHarness';
	return createSvelteClientHarness<Record<string, unknown>>({
		...options,
		files: {
			'TablePanelHarness.svelte': `<script lang="ts">
	import TablePanel from ${JSON.stringify(tablePanelPath)};
	import type { TableDraft } from ${JSON.stringify(sourcePath)};
	type Locale = 'zh-Hant' | 'en';
	let {
		active: initialActiveProp, initialActive,
		locked: initialLockedProp, initialLocked,
		initialDraft: initialDraftProp = null,
		sessionKey: initialSessionKeyProp, initialSessionKey,
		editing: initialEditing = false,
		locale: initialLocaleProp, initialLocale,
		onInsert, onClose, onController, onPanelController
	} = $props<Record<string, any>>();
	let active = $state<boolean>(initialActiveProp ?? initialActive ?? true);
	let locked = $state<boolean>(initialLockedProp ?? initialLocked ?? false);
	let initialDraft = $state<TableDraft | null>(initialDraftProp ?? null);
	let sessionKey = $state<string>(initialSessionKeyProp ?? initialSessionKey ?? 'insert');
	let editing = $state<boolean>(initialEditing);
	let locale = $state<Locale>(initialLocaleProp ?? initialLocale ?? 'zh-Hant');
	let insertHandler = $state(onInsert);
	let closeHandler = $state(onClose);
	const controller = {
		setActive: (next: boolean) => { active = next; },
		setLocked: (next: boolean) => { locked = next; },
		setLocale: (next: Locale) => { locale = next; },
		setSession: (key: string, nextDraft: TableDraft | null) => { initialDraft = nextDraft; sessionKey = key; },
		setProps(next: Record<string, any>) {
			if (next.active !== undefined) active = next.active;
			if (next.locked !== undefined) locked = next.locked;
			if ('initialDraft' in next) initialDraft = next.initialDraft ?? null;
			if (next.sessionKey !== undefined) sessionKey = next.sessionKey;
			if (next.editing !== undefined) editing = next.editing;
			if (next.locale !== undefined) locale = next.locale;
			if (next.onInsert !== undefined) insertHandler = next.onInsert;
			if (next.onClose !== undefined) closeHandler = next.onClose;
		}
	};
	onController?.(controller);
	onPanelController?.(controller);
</script>
<TablePanel {active} {locked} {initialDraft} {sessionKey} {editing} {locale} onInsert={insertHandler} onClose={closeHandler} />\n`
		},
		entrySource: ({ filePath }) =>
			`import { mount, unmount, flushSync, tick } from 'svelte';\nimport ${exportName} from ${JSON.stringify(filePath('TablePanelHarness.svelte'))};\nexport { mount, unmount, flushSync, tick, ${exportName} };\n`
	});
}
