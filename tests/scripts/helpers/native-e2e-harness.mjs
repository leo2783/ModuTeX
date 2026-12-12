// SPDX-License-Identifier: Apache-2.0
// Shared lifecycle harness for Windows native Tauri/WebView2 E2E scripts.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { clickFileAction, waitForFileActions } from './app-file-actions.mjs';
import { createNativeCdpConfig } from './native-cdp-config.mjs';
import { waitNativeCdp } from './wait-native-cdp.mjs';

export const repoRoot = resolve(import.meta.dirname, '../../..');
export const evidenceDir = join(repoRoot, '.verification-artifacts/tauri');

export function execCommand(file, args, { cwd = repoRoot, timeout = 35000 } = {}) {
	return new Promise((ok, fail) =>
		execFile(file, args, { cwd, windowsHide: true, timeout }, (error, stdout, stderr) =>
			error
				? fail(Error(`${error}: stdout=${stdout} stderr=${stderr} killed=${error.killed} signal=${error.signal}`))
				: ok(stdout.trim())
		)
	);
}

export function resolveNativeExe({ restrictReleaseDir = false } = {}) {
	const releaseDir = join(repoRoot, 'apps/desktop-tauri/target/release');
	const exe = resolve(repoRoot, process.env.MODUTEX_TEST_EXE ?? join(releaseDir, 'modutex-desktop-tauri.exe'));
	if (restrictReleaseDir) {
		assert(
			exe.startsWith(releaseDir + sep) &&
				['modutex-desktop-tauri.exe', 'modutex-mcp-rust-review.exe'].includes(basename(exe)),
			'Only named application test binaries in the shared release directory are allowed'
		);
	}
	return exe;
}

export function selectOwnedFolder(app, exe, workspace) {
	const selected = execCommand(process.env.MODUTEX_TEST_PWSH ?? 'pwsh.exe', [
		'-NoProfile', '-File', join(repoRoot, 'tests/scripts/helpers/select-owned-folder.ps1'),
		'-OwnedProcessId', String(app.pid), '-ExpectedExecutablePath', exe, '-FolderPath', workspace
	]);
	void selected.catch(() => {});
	return selected;
}

export async function prepareDirtyUnicodeDocument(page, receipt, spawnedAt, setStage) {
	await waitForFileActions(page);
	receipt.timings = { homeReadyObservedMs: Math.round(performance.now() - spawnedAt) };
	setStage('new document');
	const documentStartedAt = performance.now();
	await clickFileAction(page, /^(新增文件|New document)$/);
	await page.getByRole('button', { name: /^(原始碼|Source)$/ }).click();
	const editor = page.locator('.cm-content[contenteditable="true"]').first();
	await editor.waitFor({ state: 'visible' });
	receipt.timings.sourceEditorReadyObservedMs = Math.round(performance.now() - documentStartedAt);
	const marker = '% ModuTeX E2E 中文測試 \ud840\udc00';
	setStage('Unicode source edit');
	await editor.click();
	await page.keyboard.press('Control+End');
	const insertStartedAt = performance.now();
	await page.keyboard.insertText('\n' + marker + '\n');
	await page.waitForFunction((value) => document.querySelector('.cm-content')?.textContent?.includes(value), marker);
	receipt.timings.unicodeInsertObservedMs = performance.now() - insertStartedAt;
	receipt.checks.push('new document and Unicode source edit');
	return { editor, marker };
}

export async function runNativeE2e(options, body) {
	const {
		lane,
		scope,
		scratchPrefix,
		receiptFile,
		failureScreenshot,
		watchdogMs = 120000,
		restrictReleaseDir = false,
		includeGitCommit = false,
		includeGitDirty = false,
		receiptExtras = {},
		printReceipt = true,
		setup,
		beforeClose,
		onFailure,
		trace = () => {}
	} = options;

	const exe = resolveNativeExe({ restrictReleaseDir });
	const scratch = await mkdtemp(join(tmpdir(), scratchPrefix));
	await mkdir(evidenceDir, { recursive: true });
	const extra = {};
	if (includeGitCommit) {
		extra.sourceGitCommit = await execCommand('git', ['rev-parse', 'HEAD']);
		assert(/^[a-f0-9]{40}$/.test(extra.sourceGitCommit));
	}
	if (includeGitDirty) {
		extra.workingTreeDirty = (await execCommand('git', ['status', '--porcelain', '--untracked-files=no'])).length > 0;
	}
	const setupState = (await setup?.({ scratch, exe, trace })) ?? {};
	const args = setupState.args ?? [];
	const nativeCdp = await createNativeCdpConfig(join(scratch, 'webview'));
	const spawnedAt = performance.now();
	trace('spawn native application');
	const app = spawn(exe, args, {
		cwd: repoRoot,
		windowsHide: true,
		stdio: ['ignore', 'ignore', 'pipe'],
		env: { ...process.env, ...nativeCdp.env }
	});
	let browser, page, launchError, stderr = '', stage = 'launch';
	const setStage = (next) => { stage = next; trace(next); };
	app.once('error', (error) => { launchError = error; });
	app.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });

	const receipt = {
		createdAt: new Date().toISOString(),
		...extra,
		exe,
		sha256: createHash('sha256').update(await readFile(exe)).digest('hex'),
		scope,
		status: 'running',
		checks: [],
		pageErrors: [],
		...receiptExtras
	};
	const watchdog = setTimeout(() => {
		trace(`watchdog fired: stage=${stage}, pid=${app.pid}, exitCode=${app.exitCode}`);
		if (app.pid) {
			execFile('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () =>
				process.exit(1)
			);
		}
	}, watchdogMs);

	try {
		await waitNativeCdp({ app, port: nativeCdp.port, evidence: evidenceDir, lane, stderr: () => stderr, launchError: () => launchError });
		browser = await chromium.connectOverCDP(`http://127.0.0.1:${nativeCdp.port}`, { timeout: 10000 });
		for (const until = Date.now() + 10000; Date.now() < until;) {
			page = browser.contexts().flatMap((c) => c.pages())[0];
			if (page) break;
			await delay(50);
		}
		assert(page, 'actual app page');
		page.on('pageerror', (error) => receipt.pageErrors.push(error instanceof Error ? error.message : String(error)));
		await body({ app, browser, page, exe, scratch, spawnedAt, receipt, setStage, setupState });
		receipt.status = 'passed';
	} catch (error) {
		trace(`failure: stage=${stage}, error=${String(error)}`);
		receipt.status = 'failed';
		receipt.stage = stage;
		receipt.error = String(error);
		if (stderr) receipt.stderr = stderr;
		if (onFailure) {
			await onFailure({ page, receipt, scratch, error });
		} else {
			if (page && failureScreenshot) {
				await page.screenshot({ path: join(evidenceDir, failureScreenshot), timeout: 3000 }).catch(() => {});
			}
			if (page) {
				receipt.visibleState = await Promise.race([
					page.evaluate(() => ({ url: location.href, text: document.body.innerText.slice(-12000) })).catch(() => null),
					delay(3000).then(() => ({ inspectionTimedOut: true }))
				]);
			}
		}
		process.exitCode = 1;
	} finally {
		clearTimeout(watchdog);
		if (beforeClose) {
			await beforeClose({ page, receipt, setupState });
		} else if (setupState.removeRecentWorkspace && page && !page.isClosed()) {
			try {
				await page.evaluate(() => { location.hash = '#/'; });
				const remove = page.getByRole('button', { name: `移除 ${basename(setupState.removeRecentWorkspace)} 的紀錄`, exact: true });
				await remove.waitFor({ state: 'visible', timeout: 5000 });
				await remove.click();
				await remove.waitFor({ state: 'detached', timeout: 5000 });
				receipt.testRecentRemoved = true;
			} catch (error) {
				receipt.testRecentRemoved = false;
				receipt.recentCleanupError = String(error);
				receipt.status = 'failed';
				process.exitCode = 1;
			}
		}
		await writeFile(join(evidenceDir, receiptFile), JSON.stringify(receipt, null, 2));
		if (app.exitCode === null && app.pid) {
			await new Promise((ok) => execFile('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, ok));
		}
		await browser?.close().catch(() => {});
		assert.equal(dirname(resolve(scratch)), resolve(tmpdir()));
		assert(basename(scratch).startsWith(scratchPrefix));
		await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {});
		if (printReceipt) console.log(JSON.stringify(receipt));
	}
}
