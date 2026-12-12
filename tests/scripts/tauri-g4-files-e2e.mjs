// SPDX-License-Identifier: Apache-2.0
// Real native workspace operations UI with independent disk-state verification.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { clickFileAction, waitForFileActions } from './helpers/app-file-actions.mjs';
import { repoRoot, runNativeE2e } from './helpers/native-e2e-harness.mjs';

const startNativeFolderSelection = (pid, exe, workspace) =>
	new Promise((resolveResult) => {
		const args = [
			'-NoProfile', '-File', join(repoRoot, 'tests/scripts/helpers/select-owned-folder.ps1'),
			'-OwnedProcessId', String(pid), '-ExpectedExecutablePath', exe, '-FolderPath', workspace
		];
		execFile(process.env.MODUTEX_TEST_PWSH ?? 'pwsh.exe', args, { cwd: repoRoot, windowsHide: true, timeout: 35000 }, (error, stdout, stderr) => {
			resolveResult({
				success: !error,
				exitCode: error?.code ?? 0,
				signal: error?.signal ?? null,
				killed: error?.killed ?? false,
				error: error?.message ?? null,
				stdout: stdout.trim(),
				stderr: stderr.trim()
			});
		});
	});

await runNativeE2e(
	{
		lane: 'g4-files',
		scope: 'real native workspace files UI: create Unicode/binary, search, rename/copy, confirmation/cancel/delete/undo with disk proof',
		scratchPrefix: 'modutex-files-native-e2e-',
		receiptFile: 'g4-files-native-e2e.json',
		failureScreenshot: 'g4-files-native-e2e.png',
		watchdogMs: 150000,
		setup: async ({ scratch }) => {
			const workspace = join(scratch, `files workspace 漢字 ${basename(scratch)}`);
			await mkdir(workspace);
			await writeFile(join(workspace, 'main.tex'), '\\documentclass{article}\n\\begin{document}Native Git.\\end{document}\n');
			await writeFile(join(workspace, '章節.txt'), 'first Unicode revision\n');
			return { workspace, removeRecentWorkspace: workspace };
		}
	},
	async ({ app, page, exe, receipt, setStage, setupState: { workspace } }) => {
		await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function', null, { timeout: 15000 });
		await waitForFileActions(page);

		setStage('owned picker');
		const selected = startNativeFolderSelection(app.pid, exe, workspace);
		try {
			await clickFileAction(page, /^(開啟資料夾|Open folder)$/);
			await page.waitForFunction((expected) => {
				const name = document.querySelector('.workspace-name')?.textContent?.trim();
				const files = new Set([...document.querySelectorAll('.tree-file[title]')].map((node) => node.getAttribute('title')));
				return name === expected && files.has('main.tex') && files.has('章節.txt');
			}, basename(workspace), { timeout: 40000 });
		} catch (error) {
			const pickerResult = await selected;
			receipt.picker = { workspaceVerifiedInApp: false, helper: pickerResult };
			throw new Error(`${error}\nNative folder selection helper: ${JSON.stringify(pickerResult)}`);
		}

		const pickerResult = await selected;
		if (pickerResult.success) {
			const picker = JSON.parse(pickerResult.stdout);
			assert.equal(picker.processId, app.pid, 'picker receipt must belong to the spawned application');
			assert.equal(resolve(picker.selected).toLowerCase(), resolve(workspace).toLowerCase(), 'picker receipt must select the exact workspace');
			receipt.picker = picker;
		} else {
			receipt.picker = { workspaceVerifiedInApp: true, helperWarning: pickerResult };
		}
		receipt.checks.push('native picker selected the unique workspace and exposed both expected files');

		const dialog = page.locator('.workspace-files-dialog');
		setStage('open native workspace operations');
		await page.getByRole('button', { name: /^(工作區檔案操作|Workspace file operations)$/ }).click();
		await dialog.waitFor({ state: 'visible' });

		const button = (name) => dialog.getByRole('button', { name });
		const form = () => dialog.locator('form');
		const status = (name) => dialog.locator('.workspace-files-status').filter({ hasText: name }).waitFor();
		const context = async (path, action) => {
			await dialog.locator('.tree-file[title="' + path + '"]').click({ button: 'right' });
			await dialog.getByRole('group', { name: /^(檔案操作|File actions)$/ }).getByRole('button', { name: action }).click();
		};

		setStage('create Unicode directory and file');
		await button(/^(新增資料夾|New folder)$/).click();
		await dialog.getByLabel(/^(工作區相對路徑|Workspace-relative path)$/).fill('資源');
		await form().getByRole('button', { name: /^(建立資料夾|Create folder)$/ }).click();
		await status('資源');

		await button(/^(新增檔案|New file)$/).click();
		await dialog.getByLabel(/^(工作區相對路徑|Workspace-relative path)$/).fill('資源/note.txt');
		const contents = 'Needle漢字 café\n';
		await dialog.getByLabel(/^UTF-8 /).fill(contents);
		const saveStartedAt = performance.now();
		await form().getByRole('button', { name: /^(建立檔案|Create file)$/ }).click();
		await status('資源/note.txt');
		receipt.timings = { createTextFileObservedMs: performance.now() - saveStartedAt };
		assert.equal(await readFile(join(workspace, '資源/note.txt'), 'utf8'), contents);
		receipt.checks.push('UI creates real Unicode folder and exact UTF-8 file bytes');

		setStage('create binary file');
		await button(/^(新增檔案|New file)$/).click();
		await dialog.getByLabel(/^(工作區相對路徑|Workspace-relative path)$/).fill('binary.dat');
		const binary = Buffer.from([0, 255, 128, 1, 13, 10]);
		await dialog.getByLabel(/^選擇二進位內容|^Select binary contents/).setInputFiles({ name: 'binary.dat', mimeType: 'application/octet-stream', buffer: binary });
		await form().getByRole('button', { name: /^(建立檔案|Create file)$/ }).click();
		await status('binary.dat');
		assert.deepEqual(await readFile(join(workspace, 'binary.dat')), binary);
		receipt.checks.push('UI binary upload preserves actual disk bytes');

		setStage('native search');
		await button(/^(搜尋|Search)$/).click();
		await dialog.getByLabel(/^(搜尋文字|Search text)$/).fill('Needle漢字');
		const searchStartedAt = performance.now();
		await form().getByRole('button', { name: /^(搜尋|Search)$/ }).click();
		await dialog.locator('.workspace-files-results').getByRole('button', { name: /資源\/note.txt/ }).waitFor();
		receipt.checks.push('UI search finds native Unicode file contents');
		receipt.timings.searchResultObservedMs = performance.now() - searchStartedAt;

		setStage('rename and copy');
		await context('資源/note.txt', /^(重新命名…|Rename…)$/);
		await dialog.getByLabel(/^(目的地工作區相對路徑|Destination workspace-relative path)$/).fill('資源/renamed.txt');
		await form().getByRole('button', { name: /^(重新命名|Rename)$/ }).click();
		await status('資源/renamed.txt');
		assert.equal(await readFile(join(workspace, '資源/renamed.txt'), 'utf8'), contents);
		await assert.rejects(readFile(join(workspace, '資源/note.txt')), { code: 'ENOENT' });

		await context('資源/renamed.txt', /^(複製檔案…|Copy item…)$/);
		await dialog.getByLabel(/^(目的地工作區相對路徑|Destination workspace-relative path)$/).fill('copy.txt');
		await form().getByRole('button', { name: /^(複製|Copy)$/ }).click();
		await status('copy.txt');
		assert.equal(await readFile(join(workspace, 'copy.txt'), 'utf8'), contents);
		receipt.checks.push('UI rename and async copy publish exact expected disk state');

		setStage('confirmed recoverable delete and undo');
		await context('copy.txt', /^(可復原刪除…|Recoverable delete…)$/);
		assert.equal(await readFile(join(workspace, 'copy.txt'), 'utf8'), contents);
		await dialog.locator('.workspace-files-confirm').getByRole('button', { name: /^(取消|Cancel)$/ }).click();
		assert.equal(await readFile(join(workspace, 'copy.txt'), 'utf8'), contents);

		await context('copy.txt', /^(可復原刪除…|Recoverable delete…)$/);
		await dialog.locator('.workspace-files-confirm').getByRole('button', { name: /^(可復原刪除|Delete recoverably)$/ }).click();
		await status(/已可復原刪除|Recoverably deleted/);
		await assert.rejects(readFile(join(workspace, 'copy.txt')), { code: 'ENOENT' });

		await dialog.locator('.workspace-files-undo').getByRole('button', { name: /^(復原|Undo)$/ }).click();
		await status(/已復原|Restored/);
		assert.equal(await readFile(join(workspace, 'copy.txt'), 'utf8'), contents);
		receipt.checks.push('UI cancel preserves bytes; confirmed delete and native undo restore them');

		assert.equal(await dialog.locator('[role="alert"]').count(), 0);
		assert.deepEqual(receipt.pageErrors, []);
		await button(/^(關閉檔案操作|Close workspace file operations)$/).click();
	}
);
