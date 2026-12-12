import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
	createProvenanceRecord,
	downloadVerifiedArtifact,
	hashFileSha256,
	verifyArchiveDirectory,
	verifyCachedArtifact
} from '../../../scripts/vendor/vendor-artifact.mjs';

const node = process.execPath;
const cli = fileURLToPath(new URL('../../../scripts/verify-vendor.mjs', import.meta.url));

const fixtureEntry = async (archive, bytes) => ({
	version: '1.2.3',
	archive,
	url: 'https://github.com/example/vendor/releases/download/v1.2.3/vendor-1.2.3.zip',
	sha256: await hashFileSha256(bytes),
	license: 'MIT',
	notice: 'vendor/notices/EXAMPLE.md',
	provenance: 'https://github.com/example/vendor/releases/tag/v1.2.3'
});

async function temporaryDirectory(t, prefix) {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

test('rejects a deliberate byte-level hash mismatch without leaking its directory', async (t) => {
	const directory = await temporaryDirectory(t, 'modutex-vendor-mismatch-');
	const archive = 'tectonic-0.17.0-x86_64-pc-windows-msvc.zip';
	await writeFile(join(directory, archive), Buffer.from('deliberately wrong archive bytes'));

	await assert.rejects(
		verifyArchiveDirectory('tectonic-windows-x64', {
			archive,
			sha256: 'f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f'
		}, directory),
		(error) => {
			assert.match(error.message, /tectonic-windows-x64: SHA-256 mismatch/);
			assert.doesNotMatch(error.message, new RegExp(directory.replaceAll('\\', '\\\\')));
			return true;
		}
	);
});

test('offline cache rehashes bytes and rejects tampering after provenance was recorded', async (t) => {
	const cacheDirectory = await temporaryDirectory(t, 'modutex-vendor-cache-');
	const archive = 'vendor-1.2.3.zip';
	const original = Buffer.from('verified fixture bytes');
	const fixturePath = join(cacheDirectory, archive);
	await writeFile(fixturePath, original);
	const entry = await fixtureEntry(archive, fixturePath);
	await writeFile(
		join(cacheDirectory, `${archive}.provenance.json`),
		`${JSON.stringify(createProvenanceRecord('example', entry, 'explicit-archive', '2026-08-13T00:00:00.000Z'), null, 2)}\n`
	);

	await writeFile(fixturePath, Buffer.from('tampered fixture bytes'));
	await assert.rejects(
		verifyCachedArtifact('example', entry, cacheDirectory),
		/example: SHA-256 mismatch/
	);
});

test('offline cache rejects provenance drift even when archive bytes still match', async (t) => {
	const cacheDirectory = await temporaryDirectory(t, 'modutex-vendor-provenance-');
	const archive = 'vendor-1.2.3.zip';
	const fixturePath = join(cacheDirectory, archive);
	await writeFile(fixturePath, Buffer.from('unchanged fixture bytes'));
	const entry = await fixtureEntry(archive, fixturePath);
	const record = createProvenanceRecord(
		'example',
		entry,
		'explicit-archive',
		'2026-08-13T00:00:00.000Z'
	);
	record.url = 'https://github.com/example/vendor/releases/download/v9.9.9/vendor-9.9.9.zip';
	await writeFile(
		join(cacheDirectory, `${archive}.provenance.json`),
		`${JSON.stringify(record, null, 2)}\n`
	);
	await assert.rejects(
		verifyCachedArtifact('example', entry, cacheDirectory),
		/example: cache provenance metadata does not match the reviewed manifest/
	);
});

test('download mode refuses a partial cache instead of silently replacing it', async (t) => {
	const cacheDirectory = await temporaryDirectory(t, 'modutex-vendor-partial-');
	const archive = 'vendor-1.2.3.zip';
	const fixturePath = join(cacheDirectory, archive);
	await writeFile(fixturePath, Buffer.from('partial cache bytes'));
	const entry = await fixtureEntry(archive, fixturePath);
	await assert.rejects(
		downloadVerifiedArtifact('example', entry, cacheDirectory),
		/example: partial cache state requires manual removal/
	);
});

test('rejects wrong-case archive filenames', async (t) => {
	const directory = await temporaryDirectory(t, 'modutex-vendor-path-');
	const bytes = Buffer.from('fixture archive bytes');
	const expectedArchive = 'vendor-1.2.3.zip';
	const wrongCase = 'VENDOR-1.2.3.ZIP';
	await writeFile(join(directory, wrongCase), bytes);
	const entry = await fixtureEntry(expectedArchive, join(directory, wrongCase));
	await assert.rejects(
		verifyArchiveDirectory('example', entry, directory),
		/example: exact archive filename required/
	);
});

test('rejects archive junctions', async (t) => {
	const bytes = Buffer.from('fixture archive bytes');
	const expectedArchive = 'vendor-1.2.3.zip';
	const targetDirectory = await temporaryDirectory(t, 'modutex-vendor-target-');
	const target = join(targetDirectory, expectedArchive);
	await writeFile(target, bytes);
	const entry = await fixtureEntry(expectedArchive, target);
	const linkDirectory = await temporaryDirectory(t, 'modutex-vendor-link-');
	await symlink(targetDirectory, join(linkDirectory, expectedArchive), 'junction');
	await assert.rejects(
		verifyArchiveDirectory('example', entry, linkDirectory),
		/example: archive must be a regular file inside the selected directory/
	);
});

test('CLI mismatch exits nonzero and never prints the absolute archive directory', async (t) => {
	const directory = await temporaryDirectory(t, 'modutex-vendor-cli-');
	await writeFile(join(directory, 'tectonic-0.17.0-x86_64-pc-windows-msvc.zip'), Buffer.from('wrong'));
	const result = spawnSync(node, [cli, '--archive-dir', directory, '--artifact', 'tectonic-windows-x64'], {
		encoding: 'utf8'
	});
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /tectonic-windows-x64: SHA-256 mismatch/);
	assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(directory.replaceAll('\\', '\\\\')));
});

test('CLI rejects ambiguous and incomplete directory modes', async (t) => {
	const directory = await temporaryDirectory(t, 'modutex-vendor-cli-options-');
	await mkdir(join(directory, 'archives'));
	const ambiguous = spawnSync(node, [cli, '--archive-dir', join(directory, 'archives'), '--download'], {
		encoding: 'utf8'
	});
	assert.notEqual(ambiguous.status, 0);
	assert.match(ambiguous.stderr, /--download requires --cache-dir/);

	const missing = spawnSync(node, [cli, '--artifact', 'tectonic-windows-x64'], { encoding: 'utf8' });
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /at least one verification directory is required/);
});

test('CLI never reflects an absolute path passed as an invalid option or artifact', async () => {
	const sensitivePath = join(tmpdir(), 'private-vendor-location');
	const invalidOption = spawnSync(node, [cli, sensitivePath], { encoding: 'utf8' });
	assert.notEqual(invalidOption.status, 0);
	assert.doesNotMatch(invalidOption.stderr, new RegExp(sensitivePath.replaceAll('\\', '\\\\')));

	const invalidArtifact = spawnSync(
		node,
		[cli, '--cache-dir', tmpdir(), '--artifact', sensitivePath],
		{ encoding: 'utf8' }
	);
	assert.notEqual(invalidArtifact.status, 0);
	assert.doesNotMatch(invalidArtifact.stderr, new RegExp(sensitivePath.replaceAll('\\', '\\\\')));
});
