import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import type { FileEvent, FileRef, FileWatchFailure, WriteRequest } from '@modutex/frontend-contracts';
import { NativeFilesFixture, type NativeFilesWatch } from '../helpers/native-files-fixture.ts';
import {
	createSvelteClientHarness,
	deferred,
	installWorkbenchDomShims,
	waitFor,
	type Deferred,
	type DOMWindow,
	type SvelteClientHarness
} from '../helpers/svelte-client-harness.ts';

type ClientModule = {
	mount: (component: unknown, options: { target: HTMLElement }) => unknown;
	unmount: (instance: unknown) => Promise<void>;
	flushSync: (fn?: () => void) => void;
	tick: () => Promise<void>;
	App: unknown;
};
type NativeBridge = {
	openWorkspace(kind: 'file' | 'folder'): Promise<unknown>;
	listRecent(): Promise<unknown>;
	openRecent(id: string): Promise<unknown>;
	removeRecent(id: string): Promise<unknown>;
	listFiles(id: string): Promise<unknown>;
	readFile(file: FileRef): Promise<unknown>;
	writeFile(request: WriteRequest): Promise<unknown>;
	saveAs(request: unknown): Promise<unknown>;
	startCompile(request: unknown): Promise<unknown>;
	compileResult(id: string): Promise<unknown>;
	cancelCompile(id: string): Promise<unknown>;
	closeWorkspace(id: string): Promise<unknown>;
	startWatch(workspaceId: string, subscriptionId: string): Promise<unknown>;
	stopWatch(subscriptionId: string): Promise<unknown>;
	onWatchEvent(listener: (value: unknown) => void): () => void;
	onWatchError(listener: (value: unknown) => void): () => void;
};

test('mounted App reconciles real host watch events and preserves source ownership', { timeout: 180_000 }, async () => {
	let harness: SvelteClientHarness<{ App: unknown }> | null = null;
	let fixtureDir: string | null = null;
	let dom: { window: DOMWindow } | null = null;
	let client: ClientModule | null = null;
	let mounted: unknown;
	let files: NativeFilesFixture | null = null;
	let readGate: {
		readonly path: string;
		readonly entered: Deferred<void>;
		readonly release: Deferred<void>;
		used: boolean;
	} | null = null;
	const activeWatches = new Map<string, NativeFilesWatch>();
	const readyWatches = new Set<string>();
	const startupGate = deferred<void>();
	let delayFirstStartup = true;
	const eventListeners = new Set<(value: unknown) => void>();
	const errorListeners = new Set<(value: unknown) => void>();
	let emittedCount = 0;
	let lastEvent: FileEvent | null = null;
	let holdNativeDelivery = false, pendingLists = 0, pendingReads = 0;
	const delayedEvents: { subscriptionId: string; event: FileEvent }[] = [];
	const deliverEvent = (subscriptionId: string, event: FileEvent) => {
		emittedCount++; lastEvent = event;
		for (const listener of eventListeners) listener({ subscriptionId, event });
	};
	let listCount = 0;
	let writeCount = 0;
	let openCount = 0;

	try {
		fixtureDir = await mkdtemp(join(tmpdir(), 'modutex-workbench-files-'));
		const roots = ['first', 'second', 'third'].map((name) => join(fixtureDir!, name));
		const fileNames = ['first.tex', 'second.tex', 'third.tex'];
		const initialTexts = [
			'\\documentclass{article}\n\\begin{document}\nBASE_FIRST\n\\end{document}\n',
			'\\documentclass{article}\n\\begin{document}\nBASE_SECOND\n\\end{document}\n',
			'\\documentclass{article}\n\\begin{document}\nBASE_THIRD\n\\end{document}\n'
		];
		for (let i = 0; i < roots.length; i++) {
			await mkdir(roots[i]!);
			await writeFile(join(roots[i]!, fileNames[i]!), initialTexts[i]!, 'utf8');
		}

		files = new NativeFilesFixture();
		let openIndex = 0;
		const pushWatchError = (subscriptionId: string, failure: unknown) => {
			for (const listener of errorListeners) listener({ subscriptionId, error: failure });
		};
		const stopAllNativeWatches = (failure?: FileWatchFailure) => {
			for (const [subscriptionId, watcher] of [...activeWatches]) {
				activeWatches.delete(subscriptionId);
				readyWatches.delete(subscriptionId);
				watcher.stop();
				if (failure) pushWatchError(subscriptionId, failure);
			}
		};
		const native: NativeBridge = {
			openWorkspace: async (kind) => {
				openCount++;
				stopAllNativeWatches('STALE_WORKSPACE');
				const root = roots[Math.min(openIndex++, roots.length - 1)]!;
				return files!.open(root, kind);
			},
			listRecent: async () => [],
			openRecent: async () => files!.open(roots[0]!, 'folder'),
			removeRecent: async () => {},
			listFiles: async (id) => {
				listCount++;
				pendingLists++;
				try { return await files!.list(id); } finally { pendingLists--; }
			},
			readFile: async (ref) => {
				pendingReads++;
				try {
				const receipt = await files!.read(ref);
				const gate = readGate;
				if (gate && !gate.used && ref.path === gate.path) {
					gate.used = true;
					gate.entered.resolve(undefined);
					await gate.release.promise;
				}
				return receipt;
				} finally { pendingReads--; }
			},
			writeFile: async (request) => {
				writeCount++;
				return files!.write(request);
			},
			saveAs: async () => null,
			startCompile: async () => null,
			compileResult: async () => null,
			cancelCompile: async () => {},
			closeWorkspace: async (id) => {
				stopAllNativeWatches();
				files!.close(id);
			},
			startWatch: async (id, subscriptionId) => {
				if (delayFirstStartup) { delayFirstStartup = false; await startupGate.promise; }
				let watcher!: NativeFilesWatch;
				watcher = files!.watch(id, (event) => {
						if (activeWatches.get(subscriptionId) !== watcher) return;
						if (holdNativeDelivery) delayedEvents.push({ subscriptionId, event });
						else deliverEvent(subscriptionId, event);
					}, (failure) => {
						if (activeWatches.get(subscriptionId) !== watcher) return;
						activeWatches.delete(subscriptionId);
						readyWatches.delete(subscriptionId);
						pushWatchError(subscriptionId, failure);
				});
				activeWatches.set(subscriptionId, watcher);
				try {
					await watcher.start();
					readyWatches.add(subscriptionId);
				} catch (error) {
					if (activeWatches.get(subscriptionId) === watcher) activeWatches.delete(subscriptionId);
					readyWatches.delete(subscriptionId);
					watcher.stop();
					throw error;
				}
			},
			stopWatch: async (subscriptionId) => {
				const watcher = activeWatches.get(subscriptionId);
				if (watcher) {
					activeWatches.delete(subscriptionId);
					readyWatches.delete(subscriptionId);
					watcher.stop();
				}
			},
			onWatchEvent: (listener) => {
				eventListeners.add(listener);
				return () => eventListeners.delete(listener);
			},
			onWatchError: (listener) => {
				errorListeners.add(listener);
				return () => errorListeners.delete(listener);
			}
		};

		let confirmCount = 0;
		harness = await createSvelteClientHarness<{ App: unknown }>({
			prefix: 'workbench-file-watch-client-',
			componentUrl: new URL('../../src/App.svelte', import.meta.url),
			exportName: 'App',
			bundleName: 'workbench-file-watch-client.mjs',
			workerFormat: 'es',
			url: 'https://modutex.test/#/workbench',
			pretendToBeVisual: true,
			setupDom: (d, prev) => {
				const restore = installWorkbenchDomShims(d.window, prev);
				Object.defineProperty(d.window, 'modutexFiles', { value: native, configurable: true });
				Object.defineProperty(d.window, 'confirm', {
					configurable: true,
					value: () => { confirmCount++; return true; }
				});
				return restore;
			}
		});
		dom = harness.dom;
		client = harness.client as ClientModule;
		const api = client;
		const container = harness.target;
		mounted = api.mount(api.App, { target: container });
		api.flushSync();
		await api.tick();
		await api.tick();
		api.flushSync();

		const flush = async () => {
			api.flushSync();
			await api.tick();
			await api.tick();
			api.flushSync();
		};
		const editorText = () => container.querySelector('.cm-content')?.textContent ?? '';
		const findButton = (
			predicate: (text: string) => boolean,
			scope: ParentNode = container
		) => Array.from(scope.querySelectorAll('button'))
			.find((button) => predicate(button.textContent?.trim() ?? ''));
		const globalButton = (english: string, chinese: string) =>
			findButton((label) => label === english || label === chinese, container.querySelector('.global-actions') ?? container);
		const findFileRow = (name: string) =>
			Array.from(container.querySelectorAll<HTMLButtonElement>('.files button.file-row'))
				.find((button) => button.textContent?.trim() === name);
		const waitForSource = (marker: string) =>
			waitFor(() => editorText().includes(marker) ? editorText() : undefined, 10_000, flush);
		const pasteIntoSource = (value: string) => {
			const content = container.querySelector<HTMLElement>('.cm-content');
			assert.ok(content, 'Mounted CodeMirror content must exist before editing');
			content.focus();
			const event = new dom!.window.Event('paste', { bubbles: true, cancelable: true });
			Object.defineProperty(event, 'clipboardData', {
				value: {
					types: ['text/plain'],
					files: [],
					getData: (type: string) => type === 'text/plain' ? value : ''
				}
			});
			content.dispatchEvent(event);
			api.flushSync();
		};
		const openFolder = async (fileName: string, marker: string) => {
			const button = await waitFor(() => globalButton('Open folder', '開啟資料夾'), 10_000, flush);
			assert.ok(button, 'Workbench folder action must be available');
			button.click();
			await flush();
			const row = await waitFor(() => findFileRow(fileName), 10_000, flush);
			assert.ok(row, `File row ${fileName} must be present`);
			if (!editorText().includes(marker)) {
				row.click();
				await flush();
			}
			await waitForSource(marker);
			await waitFor(() => readyWatches.size === 1 ? true : undefined, 10_000, flush);
		};
		const writeExternalAndWait = async (path: string, contents: string) => {
			const before = emittedCount;
			await writeFile(path, contents, 'utf8');
			await waitFor(() => emittedCount > before ? true : undefined, 10_000, flush);
		};
		const notice = (kind: 'changed' | 'missing') =>
			container.querySelector<HTMLElement>(`.file-change-notice[data-kind="${kind}"]`);

		const firstPath = join(roots[0]!, fileNames[0]!);
		const firstOpening = openFolder('first.tex', 'BASE_FIRST');
		await waitForSource('BASE_FIRST');
		// No host event exists for a change already present in its startup baseline.
		await writeFile(firstPath, initialTexts[0]!.replace('BASE_FIRST', 'INITIAL_GAP_FIRST'), 'utf8');
		startupGate.resolve(undefined); await firstOpening;
		await waitForSource('INITIAL_GAP_FIRST');

		// A clean external update is loaded from disk and replaces only the clean snapshot.
		await writeExternalAndWait(
			firstPath,
			'\\documentclass{article}\n\\begin{document}\nCLEAN_EXTERNAL_FIRST\n\\end{document}\n'
		);
		await waitForSource('CLEAN_EXTERNAL_FIRST');
		assert.equal(notice('changed'), null);

		// Controlled native packets isolate renderer batching from filesystem scheduling.
		// File listing and the active source read still use the real filesystem host.
		holdNativeDelivery = true;
		await waitFor(() => pendingLists === 0 && pendingReads === 0 ? true : undefined, 10_000, flush);
		assert.ok(lastEvent);
		const packet = lastEvent as FileEvent;
		const subscriptionId = [...activeWatches.keys()][0]!;
		const listBaseline = listCount;
		const burstBaseline = editorText();
		for (let i = 0; i < 50; i++) {
			const event = { ...packet, path: i === 49 ? 'first.tex' : `batch-${i}.tex`, kind: 'changed' };
			for (const listener of eventListeners) listener({ subscriptionId, event });
		}
		await waitFor(() => listCount >= listBaseline + 2 ? true : undefined, 10_000, flush);
		await new Promise(resolve => setTimeout(resolve, 100)); await flush();
		assert.equal(listCount - listBaseline, 2, '50 synchronous packets require first in-flight listing plus one pending batch');
		assert.equal(editorText(), burstBaseline); assert.equal(notice('changed'), null);
		holdNativeDelivery = false;
		for (const { subscriptionId, event } of delayedEvents.splice(0)) {
			if (activeWatches.has(subscriptionId)) deliverEvent(subscriptionId, event);
		}

		// Dirty edits remain untouched through conflict acknowledgement and confirmed reload.
		pasteIntoSource('LOCAL_DRAFT_KEEP');
		const keptText = await waitForSource('LOCAL_DRAFT_KEEP');
		await writeExternalAndWait(
			firstPath,
			'\\documentclass{article}\n\\begin{document}\nEXTERNAL_CONFLICT_FIRST\n\\end{document}\n'
		);
		await waitFor(() => notice('changed') ?? undefined, 10_000, flush);
		assert.equal(editorText(), keptText);
		const keepButton = findButton((label) => label === 'Keep draft' || label === '保留草稿');
		assert.ok(keepButton);
		keepButton.click();
		await flush();
		assert.equal(editorText(), keptText);
		assert.match(notice('changed')?.textContent ?? '', /kept|保留/);

		await writeExternalAndWait(
			firstPath,
			'\\documentclass{article}\n\\begin{document}\nEXTERNAL_RELOAD_FIRST\n\\end{document}\n'
		);
		await waitFor(() => notice('changed') ?? undefined, 10_000, flush);
		const confirmsBeforeReload = confirmCount;
		const reloadButton = findButton((label) => label === 'Reload from disk' || label === '從磁碟重新載入');
		assert.ok(reloadButton);
		reloadButton.click();
		await waitForSource('EXTERNAL_RELOAD_FIRST');
		assert.ok(confirmCount > confirmsBeforeReload, 'Reloading an already-dirty draft must use the discard confirmation');
		assert.equal(editorText().includes('LOCAL_DRAFT_KEEP'), false);
		assert.equal(notice('changed'), null);

		// The event generated by the renderer's own save is compared with its real disk
		// checkpoint, even if local typing occurs before that event is drained.
		pasteIntoSource('OWN_SAVE_FIRST');
		await waitForSource('OWN_SAVE_FIRST');
		const writesBeforeSave = writeCount;
		const listsBeforeSave = listCount;
		const eventsBeforeSave = emittedCount;
		const saveButton = globalButton('Save', '儲存');
		assert.ok(saveButton);
		saveButton.click();
		await waitFor(() => writeCount > writesBeforeSave ? true : undefined, 10_000, flush);
		await waitFor(() => listCount > listsBeforeSave && emittedCount > eventsBeforeSave ? true : undefined, 10_000, flush);
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(notice('changed'), null, 'An own-save watch event must not produce a disk conflict');
		assert.match(await readFile(firstPath, 'utf8'), /OWN_SAVE_FIRST/);

		// Deletion is visible and actionable; it never closes or writes through the old revision.
		pasteIntoSource('DRAFT_BEFORE_DELETE');
		const deletedDraft = await waitForSource('DRAFT_BEFORE_DELETE');
		const deleteEventBaseline = emittedCount;
		await unlink(firstPath);
		await waitFor(() => emittedCount > deleteEventBaseline ? true : undefined, 10_000, flush);
		await waitFor(() => notice('missing') ?? undefined, 10_000, flush);
		assert.equal(editorText(), deletedDraft);
		const saveBeforeMissingClick = globalButton('Save', '儲存');
		assert.ok(saveBeforeMissingClick);
		assert.equal(saveBeforeMissingClick.disabled, true);
		const writesBeforeMissingClick = writeCount;
		saveBeforeMissingClick.click();
		await flush();
		assert.equal(writeCount, writesBeforeMissingClick);
		assert.ok(globalButton('Save as', '另存新檔'));
		const keepDeletedDraft = findButton((label) => label === 'Keep draft' || label === '保留草稿');
		assert.ok(keepDeletedDraft);
		keepDeletedDraft.click();
		await flush();
		assert.equal(editorText(), deletedDraft);

		// Opening another workspace while an old read is delayed cannot install the old
		// receipt into the new document.
		await openFolder('second.tex', 'BASE_SECOND');
		const secondPath = join(roots[1]!, fileNames[1]!);
		const newerGate = { path: fileNames[1]!, entered: deferred<void>(), release: deferred<void>(), used: false };
		readGate = newerGate;
		await writeExternalAndWait(secondPath, initialTexts[1]!.replace('BASE_SECOND', 'OLDER_PENDING_SECOND'));
		await newerGate.entered.promise;
		await writeExternalAndWait(secondPath, initialTexts[1]!.replace('BASE_SECOND', 'LATEST_PENDING_SECOND'));
		newerGate.release.resolve(undefined);
		await waitForSource('LATEST_PENDING_SECOND');
		assert.equal(editorText().includes('OLDER_PENDING_SECOND'), false, 'newer same-path event must survive an in-flight older receipt');
		const secondReadGate = {
			path: fileNames[1]!,
			entered: deferred<void>(),
			release: deferred<void>(),
			used: false
		};
		readGate = secondReadGate;
		await writeExternalAndWait(
			secondPath,
			'\\documentclass{article}\n\\begin{document}\nREAD_DURING_EDIT_SECOND\n\\end{document}\n'
		);
		await secondReadGate.entered.promise;
		pasteIntoSource('TYPED_DURING_READ_SECOND');
		const textDuringRead = await waitForSource('TYPED_DURING_READ_SECOND');
		secondReadGate.release.resolve(undefined);
		await waitFor(() => notice('changed') ?? undefined, 10_000, flush);
		assert.equal(editorText(), textDuringRead, 'An async clean reload must preserve edits made after it began');

		const confirmedReload = findButton((label) => label === 'Reload from disk' || label === '從磁碟重新載入');
		assert.ok(confirmedReload);
		confirmedReload.click();
		await waitForSource('READ_DURING_EDIT_SECOND');
		assert.equal(editorText().includes('TYPED_DURING_READ_SECOND'), false);

		const staleReadGate = {
			path: fileNames[1]!,
			entered: deferred<void>(),
			release: deferred<void>(),
			used: false
		};
		readGate = staleReadGate;
		await writeExternalAndWait(
			secondPath,
			'\\documentclass{article}\n\\begin{document}\nSTALE_OLD_WORKSPACE_SECOND\n\\end{document}\n'
		);
		await staleReadGate.entered.promise;
		await openFolder('third.tex', 'BASE_THIRD');
		staleReadGate.release.resolve(undefined);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.match(editorText(), /BASE_THIRD/);
		assert.equal(editorText().includes('STALE_OLD_WORKSPACE_SECOND'), false);

		// Abort the mounted App while another real host-backed read is delayed. The
		// adapter must stop its native watch and the late receipt must not touch the view.
		const thirdPath = join(roots[2]!, fileNames[2]!);
		const unmountReadGate = {
			path: fileNames[2]!,
			entered: deferred<void>(),
			release: deferred<void>(),
			used: false
		};
		readGate = unmountReadGate;
		await writeExternalAndWait(
			thirdPath,
			'\\documentclass{article}\n\\begin{document}\nLATE_AFTER_UNMOUNT\n\\end{document}\n'
		);
		await unmountReadGate.entered.promise;
		const emittedAtUnmount = emittedCount;
		await api.unmount(mounted);
		mounted = undefined;
		api.flushSync();
		await waitFor(() => activeWatches.size === 0 && eventListeners.size === 0 ? true : undefined, 10_000, flush);
		unmountReadGate.release.resolve(undefined);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(container.textContent, '');
		await writeFile(thirdPath, 'AFTER_UNMOUNT\n', 'utf8');
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(emittedCount, emittedAtUnmount, 'Unmount must prevent later native watch delivery');
		assert.equal(activeWatches.size, 0);
	} finally {
		readGate?.release.resolve(undefined);
		if (mounted !== undefined && client) {
			try {
				await client.unmount(mounted);
				client.flushSync();
			} catch {
				// Continue teardown so filesystem watchers and temporary files are always released.
			}
		}
		stopAllNativeWatchesForCleanup(activeWatches);
		try { files?.close(); } catch { /* continue cleanup */ }
		harness?.dispose();
		harness = null;
		dom = null;
		if (fixtureDir) {
			if (dirname(fixtureDir) !== tmpdir() || !basename(fixtureDir).startsWith('modutex-workbench-files-')) {
				throw new Error('Unsafe fixture cleanup');
			}
			await rm(fixtureDir, { recursive: true, force: true });
		}
	}
});

function stopAllNativeWatchesForCleanup(watches: Map<string, NativeFilesWatch>) {
	for (const watcher of watches.values()) watcher.stop();
	watches.clear();
}
