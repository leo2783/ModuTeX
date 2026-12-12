// SPDX-License-Identifier: Apache-2.0
// Actual release WebView2 flow; no mocked desktop adapter or production hooks.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { realPdf } from '../../apps/frontend/tests/helpers/pdf-fixture.mjs';
import { evidenceDir, execCommand, runNativeE2e } from './helpers/native-e2e-harness.mjs';

const diagnosticStartedAt = performance.now();
const trace = (stage) => console.error(`[os-open +${Math.round(performance.now() - diagnosticStartedAt)}ms] ${stage}`);
const verifyFormatting = process.env.MODUTEX_TEST_SOURCE_FORMAT === '1';

await runNativeE2e(
	{
		lane: 'os-open',
		scope: 'actual CLI startup file and second-instance handoff preserve an unsaved first document',
		scratchPrefix: 'modutex-os-open-e2e-',
		receiptFile: 'native-os-open-e2e.json',
		restrictReleaseDir: true,
		includeGitCommit: true,
		includeGitDirty: true,
		trace,
		setup: async ({ scratch }) => {
			const firstFile = join(scratch, basename(scratch) + '-first.tex');
			const secondFile = join(scratch, basename(scratch) + '-second.tex');
			const pdfFile = join(scratch, basename(scratch) + '-preview.pdf');
			const firstSource = verifyFormatting
				? '\\documentclass{article}\n\\begin{document}\nInitial OS document.\n\\begin{itemize}\n\\item Item\n\\end{itemize}\n\\end{document}\n'
				: 'Initial OS document.\n';
			await writeFile(firstFile, firstSource);
			if (verifyFormatting) await writeFile(join(scratch, 'localSettings.yaml'), 'x'.repeat(128 * 1024 + 1));
			await writeFile(secondFile, 'Second OS document.\n');
			await writeFile(pdfFile, new Uint8Array(realPdf()));
			trace('inspect existing application processes');
			const existing = Number(
				await execCommand('pwsh.exe', ['-NoProfile', '-Command', '@(Get-Process -Name modutex-desktop-tauri -ErrorAction SilentlyContinue).Count'])
			);
			assert.equal(existing, 0, 'System-open acceptance requires no existing user ModuTeX process');
			return { args: [firstFile], firstFile, secondFile, pdfFile, firstSource };
		},
		onFailure: async ({ page, receipt, scratch }) => {
			receipt.failureScreenshot = null;
			if (!page) return;
			const screenshot = join(evidenceDir, `native-os-open-${basename(scratch)}.png`);
			await page.screenshot({ path: screenshot, timeout: 3000 }).then(() => { receipt.failureScreenshot = screenshot; }).catch(() => {});
			receipt.visibleState = await Promise.race([
				page.evaluate(() => {
					const sourceButton = document.querySelector('button[aria-label="原始碼"], button[aria-label="Source"]');
					const sourceAncestors = [];
					for (let element = sourceButton; element && sourceAncestors.length < 8; element = element.parentElement) {
						const rect = element.getBoundingClientRect();
						const style = getComputedStyle(element);
						sourceAncestors.push({
							tag: element.tagName, className: element.className,
							x: rect.x, y: rect.y, width: rect.width, height: rect.height,
							display: style.display, visibility: style.visibility, overflow: style.overflow,
							opacity: style.opacity, position: style.position, transform: style.transform,
							hidden: element.hidden, inert: element.inert
						});
					}
					return { url: location.href, text: document.body.innerText.slice(-12000), sourceAncestors };
				}).catch(() => null),
				delay(3000).then(() => ({ inspectionTimedOut: true }))
			]);
		},
		beforeClose: async ({ page, receipt, setupState: { firstFile, secondFile, pdfFile } }) => {
			if (!page || page.isClosed()) return;
			await page.evaluate(async (names) => {
				const invoke = globalThis.__TAURI_INTERNALS__.invoke;
				for (const item of await invoke('frontend_list_recent')) {
					if (names.includes(item.label)) await invoke('frontend_remove_recent', { id: item.id });
				}
			}, [basename(firstFile), basename(secondFile), basename(pdfFile)]).catch((error) => {
				receipt.cleanupError = String(error);
				receipt.status = 'failed';
				process.exitCode = 1;
			});
		}
	},
	async ({ browser, page, exe, receipt, setStage, setupState: { firstFile, secondFile, pdfFile, firstSource } }) => {
		const waitNewPage = async (existingPages, message) => {
			for (const until = Date.now() + 15000; Date.now() < until;) {
				const found = browser.contexts().flatMap((c) => c.pages()).find((p) => !existingPages.has(p));
				if (found) return found;
				await delay(100);
			}
			assert.fail(message);
		};

		setStage('startup argv opens the file');
		await page.getByRole('button', { name: /^(原始碼|Source)$/ }).click({ timeout: 15000 });
		const editor = page.locator('.cm-content').first();
		await editor.waitFor({ state: 'visible' });
		assert((await editor.innerText()).includes('Initial OS document.'));
		if (verifyFormatting) {
			setStage('native formatter updates source with shared undo');
			const before = await editor.innerText();
			await page.getByRole('button', { name: /^(格式化 LaTeX|Format LaTeX)$/ }).click();
			await page.waitForFunction(() => /\n[\t ]+\\item Item/.test([...document.querySelectorAll('.cm-content .cm-line')].map((line) => line.textContent).join('\n')), null, { timeout: 30000 });
			assert.notEqual(await editor.innerText(), before);
			assert.equal(await readFile(firstFile, 'utf8'), firstSource, 'Formatting must preserve the disk file until Save');
			await editor.click();
			await page.keyboard.press('Control+z');
			assert.equal(await editor.innerText(), before, 'Formatting must share source undo history');
			receipt.checks.push('Real latexindent ignores unselected sibling settings, preserves disk bytes and supports undo');
		}
		await editor.click();
		await page.keyboard.press('Control+End');
		await page.keyboard.insertText('\nUNSAVED_FIRST_WINDOW\n');
		receipt.checks.push('Startup argv opens the actual owned file');

		setStage('second instance hands off without losing dirty content');
		const oldPages = new Set(browser.contexts().flatMap((c) => c.pages()));
		await execCommand(exe, [secondFile], { timeout: 15000 });
		const next = await waitNewPage(oldPages, 'Second-instance file handoff must open an independent window while the first is dirty');
		next.on('pageerror', (error) => receipt.pageErrors.push(error.message));
		await next.getByRole('button', { name: /^(原始碼|Source)$/ }).click({ timeout: 15000 });
		assert((await next.locator('.cm-content').first().innerText()).includes('Second OS document.'));
		assert((await editor.innerText()).includes('UNSAVED_FIRST_WINDOW'));
		assert.equal(await readFile(firstFile, 'utf8'), firstSource, 'Opening another file must not silently save the first');

		setStage('second-instance PDF handoff renders the selected file');
		const beforePdf = new Set(browser.contexts().flatMap((c) => c.pages()));
		await execCommand(exe, [pdfFile], { timeout: 15000 });
		const pdfPage = await waitNewPage(beforePdf, 'PDF handoff must open its own document window');
		pdfPage.on('pageerror', (error) => receipt.pageErrors.push(error.message));
		await pdfPage.waitForFunction(() => {
			const canvas = document.querySelector('.pdf-scroll canvas');
			return canvas instanceof HTMLCanvasElement && canvas.width > 0 && canvas.height > 0;
		}, null, { timeout: 15000 });
		assert((await editor.innerText()).includes('UNSAVED_FIRST_WINDOW'));
		receipt.checks.push('Actual PDF file handoff renders without replacing unsaved TeX');
		assert.deepEqual(receipt.pageErrors, []);
		receipt.checks.push('Second instance opens its file and preserves unsaved content in the original window');
	}
);
