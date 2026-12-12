import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectAssetProvenance } from '../../../scripts/licensing/frontend-asset-origins.mjs';
import { repoRoot as realRepoRoot, tryLinkOrJunction, withTempDir } from './helpers.mjs';

const FONT_NAMES = [
	'KaTeX_AMS-Regular.woff2', 'KaTeX_Caligraphic-Bold.woff2', 'KaTeX_Caligraphic-Regular.woff2',
	'KaTeX_Fraktur-Bold.woff2', 'KaTeX_Fraktur-Regular.woff2', 'KaTeX_Main-Bold.woff2',
	'KaTeX_Main-BoldItalic.woff2', 'KaTeX_Main-Italic.woff2', 'KaTeX_Main-Regular.woff2',
	'KaTeX_Math-BoldItalic.woff2', 'KaTeX_Math-Italic.woff2', 'KaTeX_SansSerif-Bold.woff2',
	'KaTeX_SansSerif-Italic.woff2', 'KaTeX_SansSerif-Regular.woff2', 'KaTeX_Script-Regular.woff2',
	'KaTeX_Size1-Regular.woff2', 'KaTeX_Size2-Regular.woff2', 'KaTeX_Size3-Regular.woff2',
	'KaTeX_Size4-Regular.woff2', 'KaTeX_Typewriter-Regular.woff2'
];

const WORKER_CONTENT = `/**\n * @licstart The following is the entire license notice for the\n * JavaScript code in this page\n *\n * Copyright 2024 Mozilla Foundation\n *\n * Licensed under the Apache License, Version 2.0 (the "License");\n * @licend\n */\nexport function pdfWorker() { return "worker"; }\n`;

async function withFixture(fn) {
	return withTempDir('modutex-asset-fixture-', async (root) => {
		const dist = path.join(root, 'apps/frontend/dist-tauri');
		const distAssets = path.join(dist, 'assets');
		const pdfjsDir = path.join(root, 'node_modules/pdfjs-dist');
		const mathliveDir = path.join(root, 'node_modules/mathlive');
		const mathliveFontsDir = path.join(mathliveDir, 'fonts');
		const pmDir = path.join(root, 'node_modules/prosemirror-view');
		await Promise.all([
			mkdir(distAssets, { recursive: true }),
			mkdir(path.join(pdfjsDir, 'build'), { recursive: true }),
			mkdir(mathliveFontsDir, { recursive: true }),
			mkdir(path.join(pmDir, 'style'), { recursive: true }),
			mkdir(path.join(root, 'docs/licensing'), { recursive: true }),
			mkdir(path.join(root, 'LICENSES'), { recursive: true }),
			mkdir(path.join(root, 'apps/frontend'), { recursive: true })
		]);

		await Promise.all([
			writeFile(path.join(pdfjsDir, 'package.json'), JSON.stringify({ name: 'pdfjs-dist', version: '6.2.108', license: 'Apache-2.0' })),
			writeFile(path.join(pdfjsDir, 'build/pdf.worker.mjs'), WORKER_CONTENT),
			writeFile(path.join(mathliveDir, 'package.json'), JSON.stringify({ name: 'mathlive', version: '0.110.0', license: 'MIT' })),
			writeFile(path.join(mathliveDir, 'mathlive-fonts.css'), '/* mathlive-fonts.css */'),
			writeFile(path.join(pmDir, 'package.json'), JSON.stringify({ name: 'prosemirror-view', version: '1.41.9', license: 'MIT' })),
			writeFile(path.join(pmDir, 'style/prosemirror.css'), '.ProseMirror { word-wrap: break-word; }')
		]);

		const realMathliveFontsDir = path.join(realRepoRoot, 'node_modules/mathlive/fonts');
		const fontBuffers = new Map();
		const emittedFontPaths = new Map();
		let cssFontRules = '';
		for (const name of FONT_NAMES) {
			const bytes = await readFile(path.join(realMathliveFontsDir, name));
			fontBuffers.set(name, bytes);
			await writeFile(path.join(mathliveFontsDir, name), bytes);
			if (name === 'KaTeX_Size3-Regular.woff2') {
				cssFontRules += `@font-face{font-family:KaTeX_Size3;src:url(data:font/woff2;base64,${bytes.toString('base64')})format("woff2")}`;
			} else {
				const base = name.replace(/\.woff2$/, '');
				const emittedFilename = `${base}-H1234567.woff2`;
				const emittedPath = path.join(distAssets, emittedFilename);
				emittedFontPaths.set(name, emittedPath);
				await writeFile(emittedPath, bytes);
				cssFontRules += `@font-face{font-family:${base.split('-')[0]};src:url(./${emittedFilename})format("woff2")}`;
			}
		}
		cssFontRules += ':root{--ML__static-fonts:true}';

		const emittedWorkerPath = path.join(distAssets, 'pdf.worker-CLesOks4.mjs');
		const mathliveCssPath = path.join(distAssets, 'mathlive-fonts-Bk27eonZ.css');
		const pmCssPath = path.join(distAssets, 'SourceView-ByzV39G-.css');
		const [metaSrc, oflSrc, noticeSrc] = await Promise.all([
			readFile(path.join(realRepoRoot, 'docs/licensing/frontend-font-metadata.json'), 'utf8'),
			readFile(path.join(realRepoRoot, 'LICENSES/OFL-1.1.txt'), 'utf8'),
			readFile(path.join(realRepoRoot, 'apps/frontend/THIRD_PARTY_NOTICES.md'), 'utf8')
		]);
		const installedOflPath = path.join(mathliveDir, 'OFL.txt');
		const repoOflPath = path.join(root, 'LICENSES/OFL-1.1.txt');
		const metaPath = path.join(root, 'docs/licensing/frontend-font-metadata.json');
		const srcNoticesPath = path.join(root, 'apps/frontend/THIRD_PARTY_NOTICES.md');
		const distNoticesPath = path.join(dist, 'THIRD_PARTY_NOTICES.md');
		await Promise.all([
			writeFile(emittedWorkerPath, WORKER_CONTENT),
			writeFile(mathliveCssPath, cssFontRules),
			writeFile(pmCssPath, '.ProseMirror{position:relative;word-wrap:break-word}'),
			writeFile(metaPath, metaSrc),
			writeFile(repoOflPath, oflSrc),
			writeFile(installedOflPath, oflSrc),
			writeFile(srcNoticesPath, noticeSrc),
			writeFile(distNoticesPath, noticeSrc)
		]);

		return fn({
			root, dist, distAssets, emittedWorkerPath, workerContent: WORKER_CONTENT,
			fontBuffers, emittedFontPaths, mathliveCssPath, pmCssPath, mathliveDir,
			mathliveFontsDir, installedOflPath, repoOflPath, metaPath, srcNoticesPath,
			distNoticesPath, metaSrc, oflSrc, noticeSrc
		});
	});
}

async function expectFontDeclUnresolved(f, predicate, message) {
	const result = await collectAssetProvenance(f.root);
	assert.equal(result.fontEmbeddedDeclarations, null);
	const matcher = typeof predicate === 'string' ? (u) => u.kind === predicate : predicate;
	assert.ok(result.unresolved.some(matcher), message);
	return result;
}

test('installed package junction outside repository is rejected before reading its sources', async () => {
	await withFixture(async ({ root }) => {
		await withTempDir('modutex-outside-package-', async (outside) => {
			await writeFile(path.join(outside, 'package.json'), JSON.stringify({ name: 'pdfjs-dist', version: '6.2.108' }));
			const installed = path.join(root, 'node_modules/pdfjs-dist');
			await rename(installed, installed + '.original');
			await symlink(outside, installed, process.platform === 'win32' ? 'junction' : 'dir');
			await assert.rejects(() => collectAssetProvenance(root), /SOURCE_OUTSIDE_REPOSITORY/);
		});
	});
});

for (const [label, makeText] of [
	['jointly truncated repo and installed font licenses with adjusted notices fail canonical hash and are rejected', (ofl) => ofl.slice(0, 300)],
	['jointly appended terms to repo and installed font licenses with adjusted notices fail canonical hash and are rejected', (ofl) => ofl + '\n\nADDITIONAL NON-STANDARD RESTRICTION: COMMERCIAL REDISTRIBUTION FORBIDDEN.\n'],
	['jointly replaced MIT text under OFL.txt with adjusted notices fails canonical hash and is rejected', () => 'Copyright (c) Arno Gourdol. Permission is hereby granted, free of charge (MIT)...']
]) {
	test(label, async () => {
		await withFixture(async (f) => {
			const nextText = makeText(f.oflSrc);
			await writeFile(f.repoOflPath, nextText);
			await writeFile(f.installedOflPath, nextText);
			const fullNotices = (await readFile(f.srcNoticesPath, 'utf8')).replace(/\r\n/g, '\n');
			const sourceBody = f.oflSrc.replace(/\r\n/g, '\n').trim();
			assert.ok(fullNotices.includes(sourceBody), 'fixture must contain the original body before replacing it');
			const adjusted = fullNotices.replace(sourceBody, nextText.replace(/\r\n/g, '\n').trim());
			await writeFile(f.srcNoticesPath, adjusted);
			await writeFile(f.distNoticesPath, adjusted);
			await expectFontDeclUnresolved(f, 'tampered-or-mismatched-font-license-text', label);
		});
	});
}

test('legitimate canonical OFL body passes with allowed CRLF and LF newline normalization across copies', async () => {
	await withFixture(async (f) => {
		await writeFile(f.repoOflPath, f.oflSrc.replace(/\r?\n/g, '\r\n') + '\r\n');
		await writeFile(f.installedOflPath, '  \n' + f.oflSrc.replace(/\r\n/g, '\n') + '\n  ');
		const result = await collectAssetProvenance(f.root);
		assert.equal(result.verdict, 'asset-evidence-only-not-license-clearance');
		assert.ok(result.fontEmbeddedDeclarations);
		assert.equal(result.fontEmbeddedDeclarations.auditedFontCount, 20);
		assert.equal(result.fontEmbeddedDeclarations.oflTextIncludedInSourceNotice, true);
		assert.equal(result.fontEmbeddedDeclarations.oflTextIncludedInEmittedNotice, true);
		assert.equal(result.fontEmbeddedDeclarations.installedLicenseAgreesWithRepoLicense, true);
		assert.ok(!result.unresolved.some((u) => u.kind === 'tampered-or-mismatched-font-license-text'));
	});
});

test('legitimate fixture passes full evidence collection without clearance overclaims', async () => {
	await withFixture(async ({ root, fontBuffers }) => {
		const result = await collectAssetProvenance(root);
		assert.equal(result.verdict, 'asset-evidence-only-not-license-clearance');
		assert.equal(result.unresolved.length, 0);
		assert.ok(result.pdfWorker);
		assert.equal(result.pdfWorker.byteMatch, true);
		assert.equal(result.pdfWorker.licenseNoticeHeaderPresent, true);
		assert.equal(result.pdfWorker.package, 'pdfjs-dist');
		assert.equal(result.pdfWorker.version, '6.2.108');
		assert.equal(result.fonts.length, 20);
		assert.ok(result.fonts.every((f) => f.byteMatch === true && f.licenseStatus === 'hash-and-notice-evidence-verified' && f.version === '0.110.0'));
		const fileFonts = result.fonts.filter((f) => f.sourceType === 'emitted-file');
		const inlineFonts = result.fonts.filter((f) => f.sourceType === 'css-inline-base64');
		assert.equal(fileFonts.length, 19);
		assert.equal(inlineFonts.length, 1);
		assert.equal(inlineFonts[0].originalFilename, 'KaTeX_Size3-Regular.woff2');
		assert.equal(inlineFonts[0].bytes, fontBuffers.get('KaTeX_Size3-Regular.woff2').length);
		assert.ok(result.cssSources.length >= 2);
		for (const pkg of ['prosemirror-view', 'mathlive']) {
			const src = result.cssSources.find((c) => c.identifiedSource === pkg);
			assert.ok(src);
			assert.equal(src.byteMatch, false);
			assert.equal(src.byteMatchNotice, 'transformed-by-build-pipeline-bytes-not-identical-to-source');
		}
	});
});

test('tampered PDF worker bytes are reported as unresolved evidence mismatch', async () => {
	await withFixture(async ({ root, emittedWorkerPath, workerContent }) => {
		await writeFile(emittedWorkerPath, workerContent + '\n// tampered bytes');
		const result = await collectAssetProvenance(root);
		assert.equal(result.pdfWorker, null);
		const mismatch = result.unresolved.find((u) => u.kind === 'tampered-or-mismatched-pdf-worker');
		assert.ok(mismatch);
		assert.notEqual(mismatch.emittedSha256, mismatch.installedSha256);
	});
});

test('tampered font file and tampered inline base64 font are flagged as unresolved', async () => {
	await withFixture(async ({ root, emittedFontPaths, mathliveCssPath, fontBuffers }) => {
		await writeFile(emittedFontPaths.get('KaTeX_AMS-Regular.woff2'), Buffer.from('corrupted-font-content'));
		const currentCss = (await readFile(mathliveCssPath)).toString('utf8');
		const validB64 = fontBuffers.get('KaTeX_Size3-Regular.woff2').toString('base64');
		await writeFile(mathliveCssPath, currentCss.replace(validB64, Buffer.from('corrupted-inline-bytes').toString('base64')));
		const result = await collectAssetProvenance(root);
		assert.ok(result.unresolved.some((u) => u.kind === 'tampered-or-unknown-font'));
		assert.ok(result.unresolved.some((u) => u.kind === 'tampered-or-unknown-inline-font'));
		assert.ok(result.unresolved.some((u) => u.kind === 'missing-emitted-font' && u.originalFilename === 'KaTeX_AMS-Regular.woff2'));
		assert.ok(result.unresolved.some((u) => u.kind === 'missing-emitted-font' && u.originalFilename === 'KaTeX_Size3-Regular.woff2'));
	});
});

test('missing emitted worker and deleted font files are detected and reported', async () => {
	await withFixture(async ({ root, emittedWorkerPath, emittedFontPaths }) => {
		await rm(emittedWorkerPath);
		await rm(emittedFontPaths.get('KaTeX_Caligraphic-Bold.woff2'));
		const result = await collectAssetProvenance(root);
		assert.ok(result.unresolved.some((u) => u.kind === 'missing-emitted-pdf-worker'));
		assert.ok(result.unresolved.some((u) => u.kind === 'missing-emitted-font-file'));
		assert.ok(result.unresolved.some((u) => u.kind === 'missing-emitted-font' && u.originalFilename === 'KaTeX_Caligraphic-Bold.woff2'));
	});
});

test('path traversal in CSS URL and external dist path are rejected', async () => {
	await withFixture(async ({ root, distAssets }) => {
		await writeFile(path.join(distAssets, 'malicious.css'), '@font-face{font-family:Hack;src:url("../../../../../outside.woff2")}');
		await assert.rejects(collectAssetProvenance(root), /SOURCE_OUTSIDE_REPOSITORY/);
		await assert.rejects(collectAssetProvenance(root, '../../outside-dist'), /DIST_OUTSIDE_REPOSITORY/);
	});
});

test('symlink containment rejects outside links and artifact symlinks', async () => {
	await withFixture(async ({ root, distAssets }) => {
		const outsideTarget = path.join(os.tmpdir(), 'outside-symlink-target.woff2');
		await writeFile(outsideTarget, 'outside-font');
		const linked = await tryLinkOrJunction(outsideTarget, path.join(distAssets, 'symlink-font.woff2'));
		if (linked) await assert.rejects(collectAssetProvenance(root), /SYMLINK_OUTSIDE_REPOSITORY|SYMLINK_ARTIFACT/);
	});
});

test('bundled embedded declarations evidence is verified when metadata and full OFL notices are present in source and emitted notices', async () => {
	await withFixture(async ({ root }) => {
		const result = await collectAssetProvenance(root);
		assert.equal(result.verdict, 'asset-evidence-only-not-license-clearance');
		assert.ok(result.fontEmbeddedDeclarations);
		assert.equal(result.fontEmbeddedDeclarations.auditedFontCount, 20);
		assert.equal(result.fontEmbeddedDeclarations.distinctName13Declarations, 12);
		assert.equal(result.fontEmbeddedDeclarations.oflTextIncludedInSourceNotice, true);
		assert.equal(result.fontEmbeddedDeclarations.oflTextIncludedInEmittedNotice, true);
		assert.ok(result.fonts.every((f) => f.licenseStatus === 'hash-and-notice-evidence-verified'));
		assert.ok(!result.unresolved.some((u) => u.kind.startsWith('font-')));
	});
});

for (const [name, mutate, expected] of [
	['tampered font metadata hash or entry count is detected and reported as unresolved evidence', async (f) => { const m = JSON.parse(f.metaSrc); m.fonts[0].sha256 = '0'.repeat(64); await writeFile(f.metaPath, JSON.stringify(m)); }, 'font-metadata-hash-mismatch'],
	['absent or incomplete OFL text in emitted notices is flagged as unresolved font-notices-missing-ofl-text', async (f) => { await writeFile(f.distNoticesPath, '# Third-party notices\nIncomplete\n'); }, 'font-notices-missing-ofl-text'],
	['missing docs/licensing/frontend-font-metadata.json file is detected and fail-closed unresolved', async (f) => { await rm(f.metaPath); }, 'missing-font-metadata'],
	['missing LICENSES/OFL-1.1.txt file is detected and fail-closed unresolved', async (f) => { await rm(f.repoOflPath); }, 'missing-ofl-license-file'],
	['missing source or emitted THIRD_PARTY_NOTICES.md is detected and fail-closed unresolved', async (f) => { await rm(f.distNoticesPath); }, 'missing-emitted-notices-file'],
	['missing installed mathlive font is detected by bidirectional equality check', async (f) => { const n = 'KaTeX_Caligraphic-Bold.woff2'; await rm(path.join(f.mathliveFontsDir, n)); await rm(f.emittedFontPaths.get(n)); }, 'font-metadata-hash-mismatch'],
	['duplicate font path in metadata.fonts is rejected without Map overwrite and flagged as unresolved', async (f) => { const m = JSON.parse(f.metaSrc); m.fonts[1].path = m.fonts[0].path; await writeFile(f.metaPath, JSON.stringify(m)); }, (u) => u.kind === 'font-metadata-corrupted' || u.kind === 'font-metadata-duplicate-path'],
	['duplicate font hash in metadata.fonts is rejected and flagged as unresolved', async (f) => { const m = JSON.parse(f.metaSrc); m.fonts[1].sha256 = m.fonts[0].sha256; await writeFile(f.metaPath, JSON.stringify(m)); }, 'font-metadata-corrupted'],
	['extra font entry in metadata.fonts (21 entries) is detected as invalid entry count', async (f) => { const m = JSON.parse(f.metaSrc); m.fonts.push({ ...structuredClone(m.fonts[0]), path: 'node_modules/mathlive/fonts/KaTeX_Extra-Regular.woff2', sha256: '1'.repeat(64) }); await writeFile(f.metaPath, JSON.stringify(m)); }, (u) => u.kind === 'font-metadata-entry-count-invalid' && u.count === 21],
	['extra installed font in mathlive/fonts directory causes bidirectional equality check to fail', async (f) => { await writeFile(path.join(f.mathliveFontsDir, 'KaTeX_Extra-Regular.woff2'), Buffer.from('extra-font-data-for-mathlive')); }, 'font-metadata-hash-mismatch'],
	['empty OFL license file (0 bytes) fails closed and does not pass substring check', async (f) => { await writeFile(f.repoOflPath, ''); }, 'font-notices-missing-ofl-text'],
	['whitespace-only OFL text fails closed and is flagged as font-notices-missing-ofl-text', async (f) => { await writeFile(f.repoOflPath, '   \n\t  \r\n'); }, 'font-notices-missing-ofl-text'],
	['empty metadata file (0 bytes) is flagged as font-metadata-corrupted', async (f) => { await writeFile(f.metaPath, ''); }, 'font-metadata-corrupted'],
	['empty metadata object {} with missing fonts property is flagged as font-metadata-entry-count-invalid', async (f) => { await writeFile(f.metaPath, '{}'); }, 'font-metadata-entry-count-invalid'],
	['tampered installed font license text does not match repo license and is flagged as tampered-or-mismatched-font-license-text', async (f) => { await writeFile(f.installedOflPath, f.oflSrc.replace('SIL OPEN FONT LICENSE Version 1.1', 'TAMPERED MODIFIED FONT LICENSE Version 1.1')); }, 'tampered-or-mismatched-font-license-text'],
	['truncated installed font license text fails complete agreement and is flagged as tampered-or-mismatched-font-license-text', async (f) => { await writeFile(f.installedOflPath, f.oflSrc.slice(0, 300)); }, 'tampered-or-mismatched-font-license-text'],
	['extra content appended to installed font license text fails agreement and is flagged as tampered-or-mismatched-font-license-text', async (f) => { await writeFile(f.installedOflPath, f.oflSrc + '\n\nADDITIONAL NON-STANDARD RESTRICTION: CANNOT BE REDISTRIBUTED COMMERCIALLY.\n'); }, 'tampered-or-mismatched-font-license-text'],
	['arbitrary matching snippets in installed license fail complete agreement and are flagged as tampered-or-mismatched-font-license-text', async (f) => { await writeFile(f.installedOflPath, 'SIL OPEN FONT LICENSE Version 1.1\nPREAMBLE\nPERMISSION & CONDITIONS\nTERMINATION\n'); }, 'tampered-or-mismatched-font-license-text'],
	['empty installed font license file fails complete agreement and is flagged as tampered-or-mismatched-font-license-text', async (f) => { await writeFile(f.installedOflPath, ''); }, 'tampered-or-mismatched-font-license-text'],
	['tampered repo OFL license file fails agreement with installed license and is flagged as tampered-or-mismatched-font-license-text', async (f) => { await writeFile(f.repoOflPath, f.oflSrc + '\n// tampered repo-level license text\n'); }, 'tampered-or-mismatched-font-license-text']
]) {
	test(name, async () => {
		await withFixture(async (f) => {
			await mutate(f);
			await expectFontDeclUnresolved(f, expected, name);
		});
	});
}

test('empty, non-object, null, or non-string metadata fields are flagged as font-metadata-corrupted', async () => {
	await withFixture(async (f) => {
		for (const raw of ['null', '123', 'true', '"a-string"']) {
			await writeFile(f.metaPath, raw);
			await expectFontDeclUnresolved(f, 'font-metadata-corrupted', `Must report font-metadata-corrupted for ${raw}`);
		}
		const validMeta = JSON.parse(f.metaSrc);
		const mutators = [
			(m) => { m.fonts[0].path = ''; },
			(m) => { m.fonts[0].sha256 = ''; },
			(m) => { m.fonts[0].names['13'] = []; },
			(m) => { m.fonts[0].names['13'] = ['']; },
			(m) => { m.fonts[0].path = 123; },
			(m) => { m.fonts[0].path = null; },
			(m) => { m.fonts[0].sha256 = null; },
			(m) => { m.fonts[0].sha256 = 12345; },
			(m) => { m.fonts[0].names = null; },
			(m) => { m.fonts[0].names = 'not-an-object'; },
			(m) => { m.fonts[0].names['13'] = null; },
			(m) => { m.fonts[0].names['13'] = 'not-an-array'; },
			(m) => { m.fonts[0].names['13'] = [null]; },
			(m) => { m.fonts[0].names['13'] = [1234]; },
			(m) => { m.fonts[0].names['13'] = [{ text: 'decl' }]; }
		];
		for (const mutate of mutators) {
			const copy = structuredClone(validMeta);
			mutate(copy);
			await writeFile(f.metaPath, JSON.stringify(copy));
			await expectFontDeclUnresolved(f, 'font-metadata-corrupted', 'corrupted metadata variant');
		}
	});
});

test('canonical notices and exact embedded font evidence do not require a standalone npm OFL filename', async () => {
	await withFixture(async (f) => {
		await rm(f.installedOflPath);
		const result = await collectAssetProvenance(f.root);
		assert.equal(result.fontEmbeddedDeclarations.installedLicenseAgreesWithRepoLicense, null);
		assert.equal(result.fontEmbeddedDeclarations.auditedFontCount, 20);
		assert.equal(result.verdict, 'asset-evidence-only-not-license-clearance');
		assert.equal(result.unresolved.length, 0);
		assert.ok(result.fonts.every((font) => font.licenseStatus === 'hash-and-notice-evidence-verified'));
	});
});

for (const location of ['fonts', 'package']) {
	test(`a directory named OFL.txt at ${location} is not accepted as a license file`, async () => {
		await withFixture(async (f) => {
			await rm(f.installedOflPath);
			await mkdir(location === 'fonts' ? f.installedOflPath : path.join(f.mathliveDir, 'OFL.txt'));
			const result = await collectAssetProvenance(f.root);
			assert.equal(result.fonts.length, 20);
			assert.ok(result.fonts.every((font) => font.licenseStatus === 'hash-and-notice-evidence-verified'));
			assert.equal(result.fontEmbeddedDeclarations.installedLicenseAgreesWithRepoLicense, null);
			assert.equal(result.unresolved.length, 0);
		});
	});
}

for (const [label, file, content] of [
	['LICENSE.txt containing package MIT text is never accepted as trusted OFL resource', 'LICENSE.txt', 'Copyright (c) Arno Gourdol. Permission is hereby granted (MIT)...'],
	['README mentioning OFL is never accepted as trusted OFL resource', 'README.md', '# MathLive\nThis package uses KaTeX fonts under SIL Open Font License 1.1.\n']
]) {
	test(label, async () => {
		await withFixture(async (f) => {
			await rm(f.installedOflPath);
			await rm(f.repoOflPath);
			await writeFile(path.join(f.mathliveDir, file), content);
			const result = await expectFontDeclUnresolved(f, 'missing-ofl-license-file', label);
			assert.ok(result.fonts.every((font) => font.licenseStatus === 'provenance-unverified'));
		});
	});
}

test('bounded inputs reject empty, whitespace, non-string rootDirectory and distDirectory', async () => {
	await withFixture(async ({ root }) => {
		for (const bad of ['', '   ', null, undefined, 12345]) {
			await assert.rejects(() => collectAssetProvenance(bad), TypeError);
		}
		for (const bad of ['', '   ', null]) {
			await assert.rejects(() => collectAssetProvenance(root, bad), TypeError);
		}
	});
});

for (const [label, prefix, outsideFile, fallbackName, targetInFixture] of [
	[
		'containment rejects installed font license resource symlink or junction pointing outside repository',
		'modutex-outside-license-', 'OUTSIDE_OFL.txt', 'OFL.txt',
		(f) => ({ target: f.installedOflPath, content: f.oflSrc })
	],
	[
		'containment rejects font metadata path symlink or junction escaping outside repository',
		'modutex-outside-font-', 'outside-font.woff2', 'KaTeX_AMS-Regular.woff2',
		(f) => ({ target: path.join(f.root, JSON.parse(f.metaSrc).fonts[0].path), content: Buffer.from('outside-font-bytes') })
	]
]) {
	test(label, async () => {
		await withFixture(async (f) => {
			await withTempDir(prefix, async (outsideDir) => {
				const { target, content } = targetInFixture(f);
				const outsidePath = path.join(outsideDir, outsideFile);
				await writeFile(outsidePath, content);
				await rm(target);
				const outsideFontsDir = path.join(outsideDir, 'fonts');
				await mkdir(outsideFontsDir, { recursive: true });
				await writeFile(path.join(outsideFontsDir, fallbackName), content);
				let linked = await tryLinkOrJunction(outsidePath, target);
				if (!linked && process.platform === 'win32') {
					await rename(f.mathliveFontsDir, f.mathliveFontsDir + '.original');
					try { await symlink(outsideFontsDir, f.mathliveFontsDir, 'junction'); linked = true; } catch { linked = false; }
				}
				assert.ok(linked, 'Unsupported coverage: neither symlink nor junction could be created');
				await assert.rejects(() => collectAssetProvenance(f.root), /SOURCE_OUTSIDE_REPOSITORY/);
			});
		});
	});
}
