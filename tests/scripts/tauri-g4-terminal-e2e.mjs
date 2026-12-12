// SPDX-License-Identifier: Apache-2.0
// Real Tauri WebView2 + native folder picker + ConPTY. No mocked host transport.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { clickFileAction } from './helpers/app-file-actions.mjs';
import { evidenceDir, runNativeE2e, selectOwnedFolder } from './helpers/native-e2e-harness.mjs';

await runNativeE2e(
	{
		lane: 'g4-terminal',
		scope: 'candidate native folder picker, terminal start, actual shell writes, resize, exit/restart and close; not full G0-G7 acceptance',
		scratchPrefix: 'modutex-terminal-e2e-',
		receiptFile: 'g4-terminal-e2e.json',
		includeGitCommit: true,
		printReceipt: false,
		setup: async ({ scratch }) => {
			const workspace = join(scratch, `工作區 \ud840\udc00 ${basename(scratch)}`);
			await mkdir(workspace);
			await writeFile(join(workspace, 'main.tex'), '\\documentclass{article}\n\\begin{document}Terminal E2E\\end{document}\n');
			return { workspace, removeRecentWorkspace: workspace };
		}
	},
	async ({ app, page, exe, receipt, setStage, setupState: { workspace } }) => {
		await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
		setStage('native workspace picker');
		const selected = selectOwnedFolder(app, exe, workspace);
		await clickFileAction(page, /^(開啟資料夾|Open folder)$/);
		receipt.picker = JSON.parse(await selected);
		await page.waitForFunction(() => document.body.innerText.includes('main.tex'));
		receipt.checks.push('native folder picker opened Unicode workspace');

		if (process.env.MODUTEX_WATCH_DIAGNOSTIC === '1') {
			const selectProbe = selectOwnedFolder(app, exe, workspace);
			const probe = page.evaluate(async () => {
				const url = performance.getEntriesByType('resource').map((entry) => entry.name).find((name) => /\/desktop-[^/]+\.js$/.test(name));
				if (!url) throw Error('Desktop module was not loaded');
				const { desktopFiles } = await import(url);
				const port = desktopFiles();
				const owned = await port.openWorkspace('folder');
				if (!owned) return { cancelled: true };
				try {
					const unsubscribe = await port.watchFiles(owned.id, () => {}, () => {});
					await unsubscribe();
					return { started: true };
				} catch (error) {
					return { started: false, error: String(error) };
				} finally {
					await port.closeWorkspace(owned.id);
				}
			});
			void probe.catch(() => {});
			await selectProbe;
			receipt.nativeWatchContract = await probe;
		}

		setStage('terminal start');
		await page.getByRole('tab', { name: /^(終端機|Terminal)$/ }).click();
		await page.locator('[data-terminal-action="start"]').click();
		const input = page.locator('#workbench-terminal-panel .xterm-helper-textarea');
		await input.waitFor();
		const marker = `native-terminal-${Date.now()}`;
		await input.focus();
		await page.keyboard.insertText(`echo ${marker}>terminal-proof.txt`);
		await page.keyboard.press('Enter');
		const proof = join(workspace, 'terminal-proof.txt');
		let diskValue = '';
		for (const until = Date.now() + 15000; Date.now() < until;) {
			diskValue = await readFile(proof, 'utf8').catch(() => '');
			if (diskValue.trim() === marker) break;
			await delay(100);
		}
		assert.equal(diskValue.trim(), marker, 'real shell must write inside the selected workspace');
		receipt.checks.push('actual ConPTY shell input wrote expected disk bytes');

		setStage('terminal resize and exit');
		await page.setViewportSize({ width: 1100, height: 760 });
		await input.focus();
		await page.keyboard.insertText('exit');
		await page.keyboard.press('Enter');
		await page.locator('[data-terminal-action="restart"]').waitFor();
		await page.locator('[data-terminal-action="restart"]').click();
		await page.waitForFunction(() => /終端機已連線|Terminal connected/.test(document.querySelector('.terminal-status')?.textContent ?? ''));
		await page.locator('[data-terminal-action="close"]').click();
		await page.locator('[data-terminal-action="start"]').waitFor();
		await page.getByRole('button', { name: /^(關閉面板|Close panel)$/ }).click();
		await page.locator('.workbench-dock-body').waitFor({ state: 'hidden' });
		receipt.checks.push('real shell exited, restarted and panel closed after cleanup');

		setStage('native file watch');
		await writeFile(join(workspace, 'watch-proof.tex'), '% external file watcher proof\n');
		await page.getByText('watch-proof.tex', { exact: true }).waitFor({ timeout: 10000 });
		receipt.checks.push('native file watch refreshed external file creation');
		assert.deepEqual(receipt.pageErrors, []);
		await page.screenshot({ path: join(evidenceDir, 'g4-terminal-e2e.png') });
	}
);
