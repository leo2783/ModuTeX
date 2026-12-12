// SPDX-License-Identifier: Apache-2.0
// Actual release WebView2 flow; no mocked desktop adapter or production hooks.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { clickFileAction, waitForFileActions } from './helpers/app-file-actions.mjs';
import { prepareDirtyUnicodeDocument, runNativeE2e } from './helpers/native-e2e-harness.mjs';

await runNativeE2e(
	{
		lane: 'multiwindow',
		scope: 'actual UI new document window, independent owners and documents, child close preserves main',
		scratchPrefix: 'modutex-multiwindow-e2e-',
		receiptFile: 'native-multiwindow-e2e.json',
		failureScreenshot: 'native-multiwindow-e2e.png',
		restrictReleaseDir: true,
		includeGitCommit: true,
		includeGitDirty: true,
		receiptExtras: { confirmations: [] }
	},
	async ({ browser, page, spawnedAt, receipt, setStage }) => {
		page.on('dialog', async (dialog) => {
			if (dialog.type() === 'confirm') receipt.confirmations.push(dialog.message());
			await dialog.dismiss();
		});
		await page.waitForFunction(() => !!globalThis.__TAURI_INTERNALS__?.invoke);
		const { editor, marker } = await prepareDirtyUnicodeDocument(page, receipt, spawnedAt, setStage);

		setStage('new window from visible action');
		const originalPages = new Set(browser.contexts().flatMap((context) => context.pages()));
		const more = page.locator('details.more-menu');
		if (!(await more.evaluate((element) => element.open))) await more.locator(':scope > summary').click();
		await more.getByRole('button', { name: /^(新增視窗|New window)$/ }).click();
		let childPage;
		for (const until = Date.now() + 15000; Date.now() < until;) {
			childPage = browser.contexts().flatMap((context) => context.pages()).find((candidate) => !originalPages.has(candidate));
			if (childPage) break;
			await delay(100);
		}
		assert(childPage, 'New window action must create a second real WebView2 page');
		childPage.on('pageerror', (error) => receipt.pageErrors.push(error.message));
		await waitForFileActions(childPage);
		const mainHealth = await page.evaluate(() => globalThis.__TAURI_INTERNALS__.invoke('host_health'));
		const childHealth = await childPage.evaluate(() => globalThis.__TAURI_INTERNALS__.invoke('host_health'));
		receipt.owners = { main: mainHealth, child: childHealth };
		assert.notDeepEqual(childHealth, mainHealth, 'Each real document window must have its own admitted owner');
		await clickFileAction(childPage, /^(新增文件|New document)$/);
		await childPage.getByRole('button', { name: /^(原始碼|Source)$/ }).click();
		const childEditor = childPage.locator('.cm-content[contenteditable="true"]').first();
		await childEditor.click();
		await childPage.keyboard.press('Control+End');
		await childPage.keyboard.insertText('\nIndependent second document.\n');
		assert((await childEditor.innerText()).includes('Independent second document.'));
		assert(!(await childEditor.innerText()).includes(marker));
		assert((await editor.innerText()).includes(marker));
		assert(!(await editor.innerText()).includes('Independent second document.'));
		receipt.checks.push('UI creates a trusted independent owner and preserves both document contents');

		setStage('close child without closing main');
		const closeChild = () =>
			childPage.evaluate(() =>
				globalThis.__TAURI_INTERNALS__.invoke('plugin:window|close', {
					label: globalThis.__TAURI_INTERNALS__.metadata.currentWindow.label
				})
			);
		await closeChild();
		const closeDialog = childPage.getByRole('dialog', { name: /^(儲存變更？|Save changes\?)$/ });
		await closeDialog.waitFor({ state: 'visible' });
		await closeDialog.getByRole('button', { name: /^(取消|Cancel)$/ }).click();
		assert(!childPage.isClosed());
		await closeChild();
		await closeDialog.waitFor({ state: 'visible' });
		const closed = childPage.waitForEvent('close', { timeout: 10000 });
		await closeDialog.getByRole('button', { name: /^(不儲存|Don't save)$/ }).click();
		await closed;
		assert(!page.isClosed(), 'Closing the child window must preserve the main window');
		assert((await editor.innerText()).includes(marker), 'Main unsaved document must survive child close');
		assert.deepEqual(receipt.pageErrors, []);
		receipt.checks.push('Child cancel and discard preserve the main window and unsaved source');
	}
);
