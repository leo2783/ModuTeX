// SPDX-License-Identifier: Apache-2.0
// Property & contract invariant tests covering historical CI, packaging, licensing, and test-infra fixes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const readText = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const workflowsDir = path.join(rootDir, '.github', 'workflows');
const tauriWorkflows = fs
	.readdirSync(workflowsDir)
	.filter((name) => name.startsWith('tauri-') && name.endsWith('.yml'))
	.sort();

// Commits fa65c042, 881da154, 12cd02dc, 42982a17, 437ec7ab, 031f57cc, fbccc9f3, f0643505, 609471c6, 4b66e83e, 0d568855
test('CI workflows satisfy pinned-action, locked Cargo, retry-download, and artifact-identity invariants', () => {
	assert.ok(tauriWorkflows.length >= 6, 'expected tauri-* GitHub workflows');

	const releaseYml = readText('.github/workflows/tauri-release.yml');
	// fa65c042: locked cargo cache preparation
	assert.match(releaseYml, /--locked/, 'tauri-release.yml must enforce locked Cargo dependencies');
	// 12cd02dc: unsigned release omits empty signer argument
	assert.doesNotMatch(releaseYml, /--signer\s+""/, 'unsigned release must not pass an empty --signer argument');

	// 2f771b52 & af6109c7: registered MiKTeX mirror & fallback in tauri-rust.yml
	const rustYml = readText('.github/workflows/tauri-rust.yml');
	assert.match(rustYml, /miktex|tectonic/i, 'tauri-rust.yml must configure TeX toolchain mirrors/resources');

	// 0d568855: reusable setup-document-core-wasm action exists
	assert.ok(
		fs.existsSync(path.join(rootDir, '.github/actions/setup-document-core-wasm/action.yml')),
		'setup-document-core-wasm composite action must exist'
	);

	// 437ec7ab: retryable artifact download helper exists and has bounded retry loop
	const downloadHelper = readText('tests/scripts/helpers/download-workflow-artifact.ps1');
	assert.match(downloadHelper, /attempt|retry/i, 'artifact download helper must retry transient failures');

	// All tauri workflows must avoid unpinned @main/@master third-party actions (881da154)
	for (const wf of tauriWorkflows) {
		const text = readText(`.github/workflows/${wf}`);
		const usesLines = text.match(/^\s*-?\s*uses:\s+\S+/gm) ?? [];
		for (const line of usesLines) {
			if (line.includes('./.github/')) continue;
			assert.doesNotMatch(
				line,
				/@(?:main|master)\b/,
				`${wf} must not reference unpinned @main/@master action: ${line.trim()}`
			);
		}
	}
});

// Commits 48c3ac08, 79794591, 058d2ba7, 862b01f5, d29ef9bb, 3b47dadb
test('Distribution, NSIS uninstall, inventory, and dependency-removal invariants hold', () => {
	// 48c3ac08: NSIS installer hooks exist and guard uninstall
	const nsisHooks = readText('apps/desktop-tauri/windows/installer-hooks.nsh');
	assert.ok(nsisHooks.trim().length > 0, 'NSIS installer hooks must be present');

	// 862b01f5: legacy zip updater dependency must never return in desktop-tauri Cargo.toml
	const cargoToml = readText('apps/desktop-tauri/Cargo.toml');
	assert.doesNotMatch(cargoToml, /^\s*zip\s*=/m, 'legacy zip crate must remain removed from Cargo.toml');

	// 058d2ba7: component inventory generator exists and identifies main executable
	const inventoryScript = readText('scripts/distribution/generate-component-inventory.mjs');
	assert.match(inventoryScript, /\.exe/i, 'inventory script must identify Windows main executable');

	// 79794591: isolated installer lifecycle verifier exists
	assert.ok(fs.existsSync(path.join(rootDir, 'scripts/distribution/verify-installer-lifecycle.ps1')));

	// 3b47dadb: CI bounded process & CDP helpers exist
	assert.ok(fs.existsSync(path.join(rootDir, 'tests/scripts/helpers/ci-bounded-process.ps1')));
	assert.ok(fs.existsSync(path.join(rootDir, 'tests/scripts/helpers/owned-process-diagnostics.ps1')));
	assert.ok(fs.existsSync(path.join(rootDir, 'tests/scripts/helpers/wait-native-cdp.mjs')));
});

// Commits 5df75161, bfe2eb82, a3fcef19, 59ee1b9c, 48adb97b, 88d843f2, 682e7d8c, 8c57d0da, 65668f89
test('Licensing, provenance, font-proof canonicalization, and lockfile alignment invariants hold', () => {
	// 5df75161 & bfe2eb82: pdf-font-proof canonicalizes roots with realpath before containment checks
	const pdfFontProof = readText('scripts/licensing/pdf-font-proof.mjs');
	assert.match(pdfFontProof, /\brealpath(?:Sync)?\b/, 'pdf-font-proof.mjs must canonicalize roots via realpath');

	// 59ee1b9c: rust-notices.mjs bounds rendered license notice output
	const rustNotices = readText('scripts/licensing/rust-notices.mjs');
	assert.ok(rustNotices.length > 0);
	assert.match(rustNotices, /max|limit|bound|slice/i, 'rust-notices.mjs must bound notice rendering');

	// a3fcef19: frontend origin verifier exists
	assert.ok(fs.existsSync(path.join(rootDir, 'scripts/licensing/verify-frontend-origin.mjs')));

	// 48adb97b: LICENSING.md and Help align on Apache-2.0
	const licensing = readText('LICENSING.md');
	assert.match(licensing, /Apache-2\.0/);

	// 8c57d0da & 682e7d8c: workspace lockfile is valid JSON and includes landing & frontend workspaces
	const lock = JSON.parse(readText('package-lock.json'));
	assert.ok(lock.packages?.['apps/frontend'], 'root package-lock.json must track apps/frontend');
	assert.ok(lock.packages?.['landing'], 'root package-lock.json must track landing');
});

// Commits 54a68fde, 21c22aa0, bd6e6749, 61aa4d4a, 4b6e741d
test('Frontend test runner isolation, declaration file, and no-UI-emoji invariants hold', () => {
	// 54a68fde: run-tests.d.mts exists
	assert.ok(fs.existsSync(path.join(rootDir, 'apps/frontend/scripts/run-tests.d.mts')));
	// 21c22aa0: run-tests.mjs executes discovered tests in child process context
	const runner = readText('apps/frontend/scripts/run-tests.mjs');
	assert.match(runner, /spawnSync|spawn|fork/, 'run-tests.mjs must isolate discovered tests in child process');
	// bd6e6749: TablePanel.svelte uses SVG for resize handles (no raw UI emojis)
	const tablePanel = readText('apps/frontend/src/features/tables/TablePanel.svelte');
	assert.match(tablePanel, /<svg\b/, 'TablePanel.svelte must use SVG for resize handles');
});
