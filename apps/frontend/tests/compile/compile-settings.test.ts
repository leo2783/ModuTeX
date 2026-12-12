// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvelteClientHarness } from '../helpers/svelte-client-harness.ts';
import type { CompileConfig, CompileConfigUpdate } from '@modutex/frontend-contracts';

const harness = await createSvelteClientHarness<{ CompileSettings: unknown }>({
	prefix: 'svelte-compile-settings-',
	componentUrl: new URL('../../src/pages/CompileSettings.svelte', import.meta.url),
	exportName: 'CompileSettings',
	bundleName: 'compile-settings-client.mjs'
});
const { dom, client } = harness;
test.after(() => harness.dispose());

test('CompileSettings loads workspace compile config, saves profile updates, and reports CONFIG_CONFLICT', async () => {
	const target = dom!.window.document.getElementById('app')!;
	target.innerHTML = '';

	const updates: CompileConfigUpdate[] = [];
	let failConflict = false;
	const baseConfig: CompileConfig = {
		workspaceId: 'ws-1',
		revision: 3,
		mainFile: 'main.tex',
		profile: 'managed',
		engine: 'managed',
		outputDir: null,
		pdf: null,
		log: null,
		customCommand: null,
		canSetCommand: true
	};

	const desktop = {
		async getCompileConfig(workspaceId: string): Promise<CompileConfig> {
			assert.equal(workspaceId, 'ws-1');
			return baseConfig;
		},
		async updateCompileConfig(request: CompileConfigUpdate): Promise<CompileConfig> {
			updates.push(request);
			if (failConflict) throw new Error('CONFIG_CONFLICT');
			return {
				...baseConfig,
				revision: request.expectedRevision + 1,
				mainFile: request.mainFile,
				profile: request.profile,
				engine: request.profile === 'managed' ? 'managed' : 'system',
				outputDir: request.outputDir,
				pdf: request.pdf,
				log: request.log,
				customCommand: request.customCommand
			};
		},
		async readFile() {
			return {
				workspaceId: 'ws-1',
				path: 'main.tex',
				bytes: new TextEncoder().encode(
					'\\documentclass{article}\n\\usepackage[margin=2.5cm]{geometry}\n\\begin{document}\nHello\n\\end{document}\n'
				),
				revision: 'rev-1',
				documentId: 'doc-1',
				documentVersion: 1
			};
		}
	};

	const instance = client.mount(client.CompileSettings, {
		target,
		props: {
			desktop,
			workspace: { id: 'ws-1', label: 'Thesis', entryPath: 'main.tex' },
			entries: [{ path: 'main.tex', kind: 'file' }],
			locale: 'en'
		}
	});
	client.flushSync();

	try {
		const deadline = Date.now() + 5000;
		while (
			Date.now() < deadline &&
			(target.querySelector('#compile-main-file') as HTMLSelectElement | null)?.value !== 'main.tex'
		) {
			await new Promise((r) => setTimeout(r, 20));
			client.flushSync();
		}

		const profileSelect = target.querySelector('#compile-profile') as HTMLSelectElement;
		assert.equal(profileSelect.value, 'managed');
		profileSelect.value = 'system';
		profileSelect.dispatchEvent(new dom!.window.Event('change', { bubbles: true }));
		client.flushSync();

		const saveBtn = [...target.querySelectorAll('button')].find((btn) =>
			btn.textContent?.includes('Save workspace compile settings')
		)!;
		saveBtn.click();
		await new Promise((r) => setTimeout(r, 30));
		client.flushSync();

		assert.equal(updates.length, 1);
		assert.equal(updates[0]!.profile, 'system');
		assert.equal(updates[0]!.expectedRevision, 3);

		// Simulate CONFIG_CONFLICT on next save
		failConflict = true;
		saveBtn.click();
		await new Promise((r) => setTimeout(r, 30));
		client.flushSync();
		assert.match(
			target.querySelector('[role="alert"]')?.textContent ?? '',
			/Configuration changed elsewhere/
		);
	} finally {
		await client.unmount(instance);
	}
});
