import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { digest, repoRoot as root } from './helpers.mjs';

const normalizeEol = (str) => str.replace(/\r\n/g, '\n').trim();
const EXPECTED_FONTS = [
	'KaTeX_AMS-Regular.woff2', 'KaTeX_Caligraphic-Bold.woff2', 'KaTeX_Caligraphic-Regular.woff2',
	'KaTeX_Fraktur-Bold.woff2', 'KaTeX_Fraktur-Regular.woff2', 'KaTeX_Main-Bold.woff2',
	'KaTeX_Main-BoldItalic.woff2', 'KaTeX_Main-Italic.woff2', 'KaTeX_Main-Regular.woff2',
	'KaTeX_Math-BoldItalic.woff2', 'KaTeX_Math-Italic.woff2', 'KaTeX_SansSerif-Bold.woff2',
	'KaTeX_SansSerif-Italic.woff2', 'KaTeX_SansSerif-Regular.woff2', 'KaTeX_Script-Regular.woff2',
	'KaTeX_Size1-Regular.woff2', 'KaTeX_Size2-Regular.woff2', 'KaTeX_Size3-Regular.woff2',
	'KaTeX_Size4-Regular.woff2', 'KaTeX_Typewriter-Regular.woff2'
];

const loadMetadata = async () => JSON.parse(await readFile(path.join(root, 'docs/licensing/frontend-font-metadata.json'), 'utf8'));

test('every installed font file binds byte-for-byte to metadata with matching SHA256 and exact count', async () => {
	const metadata = await loadMetadata();
	assert.equal(metadata.schemaVersion, 1);
	assert.equal(metadata.verdict, 'embedded-declarations-only-not-independent-clearance');
	assert.equal(metadata.method, 'fontTools TTFont actual WOFF2 name table, IDs 0/13/14');

	const installedFontDir = path.join(root, 'node_modules/mathlive/fonts');
	const installedWoff2 = (await readdir(installedFontDir)).filter((name) => name.endsWith('.woff2')).sort();
	assert.equal(installedWoff2.length, 20);
	assert.equal(metadata.fonts.length, 20);

	const seenPaths = new Set();
	const seenHashes = new Set();
	const metadataByBasename = new Map();
	for (const entry of metadata.fonts) {
		assert.ok(entry.path && !seenPaths.has(entry.path));
		seenPaths.add(entry.path);
		assert.ok(entry.sha256 && !seenHashes.has(entry.sha256));
		seenHashes.add(entry.sha256);
		metadataByBasename.set(path.basename(entry.path), entry);
	}

	for (const filename of installedWoff2) {
		const fullPath = path.join(installedFontDir, filename);
		const fileStat = await stat(fullPath);
		assert.ok(fileStat.isFile() && fileStat.size > 0);
		const record = metadataByBasename.get(filename);
		assert.ok(record);
		assert.equal(record.path, `node_modules/mathlive/fonts/${filename}`);
		assert.equal(digest(await readFile(fullPath)), record.sha256);
	}
	for (const expected of EXPECTED_FONTS) assert.ok(metadataByBasename.has(expected));
});

test('mandatory name table declarations (IDs 0, 13, 14) are non-empty and well-formed in every font entry', async () => {
	const metadata = await loadMetadata();
	for (const entry of metadata.fonts) {
		const base = path.basename(entry.path);
		assert.ok(entry.names, `names object missing in ${base}`);
		const [name0, name13, name14] = [entry.names['0'], entry.names['13'], entry.names['14']];
		assert.ok(Array.isArray(name0) && name0.some((v) => v.includes('Khan Academy') || v.includes('Design Science')));
		assert.ok(Array.isArray(name13) && name13.some((v) => v.includes('SIL Open Font License, Version 1.1') && v.includes('Reserved Font Name')));
		assert.ok(Array.isArray(name14) && name14.length > 0 && name14.every((v) => v === 'http://scripts.sil.org/OFL'));
	}
});

test('THIRD_PARTY_NOTICES.md preserves exact shipped font notice sections and full official OFL text', async () => {
	const metadata = await loadMetadata();
	const noticesContent = await readFile(path.join(root, 'apps/frontend/THIRD_PARTY_NOTICES.md'), 'utf8');
	const normalizedNotices = normalizeEol(noticesContent);
	const normalizedOfl = normalizeEol(await readFile(path.join(root, 'LICENSES/OFL-1.1.txt'), 'utf8'));

	assert.match(noticesContent, /^### MathLive bundled KaTeX fonts$/m);
	assert.ok(noticesContent.includes("they are not covered by MathLive's code-only MIT notice or by a project Apache license"));
	assert.ok(noticesContent.includes('docs/licensing/frontend-font-metadata.json'));

	const uniqueName13 = new Set(metadata.fonts.flatMap((font) => font.names['13']));
	assert.equal(uniqueName13.size, 12);
	for (const decl of uniqueName13) assert.ok(normalizedNotices.includes(normalizeEol(decl)));
	assert.ok(normalizedNotices.includes(normalizedOfl));
});
