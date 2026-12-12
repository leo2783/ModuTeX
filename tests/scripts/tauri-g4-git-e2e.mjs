// SPDX-License-Identifier: Apache-2.0
// Real native UI; Git CLI is used only to configure the test repository and verify disk state.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { clickFileAction } from './helpers/app-file-actions.mjs';
import { execCommand, runNativeE2e, selectOwnedFolder } from './helpers/native-e2e-harness.mjs';

await runNativeE2e(
	{
		lane: 'g4-git',
		scope: 'real native Git UI initialize, status, stage/unstage, commit, Unicode diff/log/show and unchanged unstaged bytes',
		scratchPrefix: 'modutex-git-native-e2e-',
		receiptFile: 'g4-git-native-e2e.json',
		failureScreenshot: 'g4-git-native-e2e.png',
		watchdogMs: 150000,
		setup: async ({ scratch }) => {
			const workspace = join(scratch, `git workspace 漢字 ${basename(scratch)}`);
			await mkdir(workspace);
			await writeFile(join(workspace, 'main.tex'), '\\documentclass{article}\n\\begin{document}Native Git.\\end{document}\n');
			await writeFile(join(workspace, '章節.txt'), 'first Unicode revision\n');
			return { workspace, removeRecentWorkspace: workspace };
		}
	},
	async ({ app, page, exe, receipt, setStage, setupState: { workspace } }) => {
		const git = (args) => execCommand('git.exe', args, { cwd: workspace, timeout: 30000 });
		setStage('owned picker');
		const selected = selectOwnedFolder(app, exe, workspace);
		await clickFileAction(page, /^(開啟資料夾|Open folder)$/);
		await selected;

		const panel = page.locator('.git-panel');
		const button = (name) => panel.getByRole('button', { name });
		const idle = () => page.waitForFunction(() => document.querySelector('.git-panel')?.getAttribute('aria-busy') === 'false');

		setStage('initialize through native UI');
		await button(/^(初始化 Git 儲存庫|Initialize Git repository)$/).click();
		await idle();
		assert.equal(await git(['rev-parse', '--is-inside-work-tree']), 'true');
		await git(['config', '--local', 'user.name', 'ModuTeX E2E']);
		await git(['config', '--local', 'user.email', 'native-test@example.invalid']);
		receipt.checks.push('UI initialized the real test repository');

		setStage('stage and unstage before first commit');
		await button(/^(暫存全部|Stage all)$/).click(); await idle();
		assert((await git(['diff', '--cached', '--name-only', '-z'])).includes('章節.txt'));
		await button(/^(取消全部暫存|Unstage all)$/).click(); await idle();
		assert.equal(await git(['diff', '--cached', '--name-only']), '');
		await button(/^(暫存全部|Stage all)$/).click(); await idle();
		receipt.checks.push('UI stages and unstages real Unicode paths before HEAD exists');

		setStage('commit exact message');
		const message = 'Native Unicode 漢字 commit';
		await panel.getByLabel(/^(提交訊息|Commit message)$/).fill(message);
		await button(/^(提交已暫存變更|Commit staged changes)$/).click(); await idle();
		assert.equal(await git(['log', '-1', '--format=%B']), message);
		assert.equal(await git(['status', '--porcelain']), '');
		receipt.checks.push('UI commit persisted exact message and staged bytes');

		setStage('working diff and history');
		await writeFile(join(workspace, '章節.txt'), 'second Unicode revision 漢字\n');
		await button(/^(重新整理|Refresh)$/).click(); await idle();
		await panel.getByRole('checkbox', { name: /^(選取 |Select )章節.txt$/ }).check();
		await button(/^(工作區差異|Worktree diff)$/).click(); await idle();
		assert((await panel.locator('textarea.git-output-viewer').inputValue()).includes('second Unicode revision'));
		await button(/^(Git 紀錄|Git log)$/).click(); await idle();
		assert((await panel.locator('textarea.git-output-viewer').inputValue()).includes(message));
		await button(/^(顯示 HEAD|Show HEAD)$/).click(); await idle();
		assert((await panel.locator('textarea.git-output-viewer').inputValue()).includes(message));
		assert.equal(await readFile(join(workspace, '章節.txt'), 'utf8'), 'second Unicode revision 漢字\n');
		assert.equal(await panel.locator('[role="alert"]').count(), 0);
		assert.deepEqual(receipt.pageErrors, []);
		receipt.checks.push('UI reads native diff/log/show without mutating unstaged Unicode file');
	}
);
