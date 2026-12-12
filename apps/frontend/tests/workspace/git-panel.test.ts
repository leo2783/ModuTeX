// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvelteClientHarness } from '../helpers/svelte-client-harness.ts';

const harness = await createSvelteClientHarness<{ GitPanel: unknown }>({
	prefix: 'svelte-git-panel-',
	componentUrl: new URL('../../src/features/git/GitPanel.svelte', import.meta.url),
	exportName: 'GitPanel',
	bundleName: 'git-panel-client.mjs'
});
const { dom, client, previousDescriptors } = harness;
test.after(() => harness.dispose());

previousDescriptors.set('isTauri', Object.getOwnPropertyDescriptor(globalThis, 'isTauri'));
const calls: { cmd: string; args: unknown }[] = [];
const tauriInternals = {
	invoke: async (cmd: string, args?: unknown) => {
		calls.push({ cmd, args });
		switch (cmd) {
			case 'frontend_git_availability':
				return { status: 'available' };
			case 'frontend_git_status':
				return {
					entries: [
						{
							path: 'main.tex',
							originalPath: null,
							index: 'UNCHANGED',
							worktree: 'MODIFIED'
						}
					]
				};
			case 'frontend_git_user_name':
				return 'Alice';
			case 'frontend_git_stage':
				return null;
			default:
				throw new Error(`Unexpected command ${cmd}`);
		}
	}
};
Object.defineProperty(dom.window, '__TAURI_INTERNALS__', {
	value: tauriInternals,
	configurable: true,
	writable: true
});
Object.defineProperty(globalThis, 'isTauri', {
	value: true,
	configurable: true,
	writable: true
});

test('GitPanel loads repository status and userName and stages all changes through host commands', async () => {
	const target = dom!.window.document.getElementById('app')!;
	target.innerHTML = '';
	calls.length = 0;

	const instance = client.mount(client.GitPanel, {
		target,
		props: {
			workspaceId: 'ws-1',
			locale: 'en'
		}
	});
	client.flushSync();

	try {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && !target.textContent?.includes('main.tex')) {
			await new Promise((r) => setTimeout(r, 20));
			client.flushSync();
		}
		assert.match(target.textContent ?? '', /main\.tex/);
		assert.match(target.textContent ?? '', /Alice/);

		const stageAllBtn = [...target.querySelectorAll('button')].find(
			(btn) => btn.textContent?.trim() === 'Stage all'
		);
		assert.ok(stageAllBtn, 'Stage all button should be rendered');
		stageAllBtn.click();
		await new Promise((r) => setTimeout(r, 40));
		client.flushSync();

		assert.ok(calls.some((call) => call.cmd === 'frontend_git_stage'));
	} finally {
		await client.unmount(instance);
	}
});
