// SPDX-License-Identifier: Apache-2.0
// Actual release WebView2 flow; no mocked desktop adapter or production hooks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { basename, join } from 'node:path';
import { clickFileAction } from './helpers/app-file-actions.mjs';
import { evidenceDir, prepareDirtyUnicodeDocument, repoRoot, runNativeE2e } from './helpers/native-e2e-harness.mjs';

await runNativeE2e(
	{
		lane: 'g2-workbench',
		scope: 'real Windows release startup, new document, Unicode source editing, route preservation and cancelled dirty replacement; native disk CRUD/compile/terminal/Git/MCP/Typst/Draft not covered',
		scratchPrefix: 'modutex-workbench-e2e-',
		receiptFile: 'g2-workbench-e2e.json',
		failureScreenshot: 'g2-workbench-e2e.png',
		restrictReleaseDir: true,
		includeGitCommit: true,
		includeGitDirty: true,
		receiptExtras: { confirmations: [] }
	},
	async ({ app, page, exe, spawnedAt, receipt, setStage }) => {
		await page.waitForFunction(() => !!globalThis.__TAURI_INTERNALS__?.invoke);
		page.on('dialog', (dialog) => {
			if (dialog.type() === 'confirm') receipt.confirmations.push(dialog.message());
		});
		const { marker } = await prepareDirtyUnicodeDocument(page, receipt, spawnedAt, setStage);
		setStage('route preservation');
		const navigationStartedAt = performance.now();
		await page.getByRole('link', { name: /^(首頁|Home)$/ }).click();
		await page.getByRole('link', { name: /^(工作台|Workbench)$/ }).click();
		await page.waitForFunction((value) => document.querySelector('.cm-content')?.textContent?.includes(value), marker);
		receipt.timings.navigationRoundTripObservedMs = performance.now() - navigationStartedAt;
		receipt.checks.push('document preserved through Home/Workbench navigation');
		setStage('cancel dirty replacement');
		const cancelNativePrompt = new Promise((ok, fail) => {
			const helper = spawn(
				process.env.MODUTEX_TEST_PWSH ?? 'pwsh.exe',
				['-NoProfile', '-File', join(repoRoot, 'tests/scripts/helpers/cancel-owned-dialog.ps1'), '-OwnedProcessId', String(app.pid), '-ExpectedProcessName', basename(exe, '.exe')],
				{ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
			);
			let output = '', errors = '';
			helper.stdout.on('data', (chunk) => { output += chunk; });
			helper.stderr.on('data', (chunk) => { errors += chunk; });
			helper.once('error', fail);
			helper.once('close', (code) => {
				if (code !== 0) return fail(Error('native cancellation failed: ' + errors + output));
				try { ok(JSON.parse(output.trim())); } catch (error) { fail(error); }
			});
		});
		void cancelNativePrompt.catch(() => {});
		await clickFileAction(page, /^(新增文件|New document)$/);
		receipt.nativeCancellation = await cancelNativePrompt;
		assert.equal(receipt.nativeCancellation.cancelPosted, true);
		await page.waitForFunction((value) => document.querySelector('.cm-content')?.textContent?.includes(value), marker);
		receipt.checks.push('cancelled dirty replacement preserves edited document');
		assert.deepEqual(receipt.pageErrors, [], 'no uncaught frontend errors');
		await page.screenshot({ path: join(evidenceDir, 'g2-workbench-e2e.png') });
	}
);
