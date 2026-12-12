// SPDX-License-Identifier: Apache-2.0
// Actual release WebView2 flow; no mocked desktop adapter or production hooks.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execCommand, prepareDirtyUnicodeDocument, repoRoot, runNativeE2e } from './helpers/native-e2e-harness.mjs';

await runNativeE2e(
	{
		lane: 'native-close',
		scope: 'actual WM_CLOSE, dirty cancel, repeated close and discard on the release WebView2',
		scratchPrefix: 'modutex-close-e2e-',
		receiptFile: 'native-close-e2e.json',
		failureScreenshot: 'native-close-e2e.png',
		restrictReleaseDir: true,
		includeGitCommit: true,
		includeGitDirty: true,
		receiptExtras: { confirmations: [] }
	},
	async ({ app, page, exe, spawnedAt, receipt, setStage }) => {
		page.on('dialog', async (dialog) => {
			if (dialog.type() === 'confirm') receipt.confirmations.push(dialog.message());
			await dialog.dismiss();
		});
		await page.waitForFunction(() => !!globalThis.__TAURI_INTERNALS__?.invoke);
		const { editor, marker } = await prepareDirtyUnicodeDocument(page, receipt, spawnedAt, setStage);

		const requestNativeClose = () => {
			const promise = execCommand(
				process.env.MODUTEX_TEST_PWSH ?? 'pwsh.exe',
				['-NoProfile', '-File', join(repoRoot, 'tests/scripts/helpers/request-owned-window-close.ps1'), '-OwnedProcessId', String(app.pid), '-ExpectedExecutable', exe],
				{ timeout: 15000 }
			);
			void promise.catch(() => {});
			return promise;
		};
		const closeDialog = page.getByRole('dialog', { name: /^(儲存變更？|Save changes\?)$/ });
		setStage('native close preserves dirty document');
		const firstClose = requestNativeClose();
		await closeDialog.waitFor({ state: 'visible', timeout: 10000 });
		await closeDialog.getByRole('button', { name: /^(取消|Cancel)$/ }).click();
		await firstClose;
		await closeDialog.waitFor({ state: 'hidden' });
		assert.equal(app.exitCode, null, 'cancel must keep the native application alive');
		assert((await editor.innerText()).includes(marker), 'cancel must preserve the actual source');
		receipt.checks.push('actual native close and cancel preserve the edited source');

		setStage('repeated close and explicit discard');
		const secondClose = requestNativeClose();
		await closeDialog.waitFor({ state: 'visible', timeout: 10000 });
		await closeDialog.getByRole('button', { name: /^(不儲存|Don't save)$/ }).click();
		await secondClose;
		await Promise.race([
			app.exitCode !== null ? Promise.resolve() : new Promise((accept) => app.once('exit', accept)),
			delay(10000).then(() => { throw Error('Explicit discard did not close the native app'); })
		]);
		assert.deepEqual(receipt.pageErrors, [], 'no uncaught frontend errors');
		receipt.checks.push('repeated native close followed by explicit discard exits the owned app');
	}
);
