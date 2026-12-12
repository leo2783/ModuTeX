// SPDX-License-Identifier: Apache-2.0
// Original ModuTeX tests; licensing scope is recorded in ../../../LICENSING.md.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { validateVendorManifest } from '../../../scripts/vendor/vendor-manifest.mjs';

const validManifest = {
	schemaVersion: 1,
	artifacts: {
		'tectonic-windows-x64': {
			version: '0.17.0',
			archive: 'tectonic-0.17.0-x86_64-pc-windows-msvc.zip',
			url: 'https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-x86_64-pc-windows-msvc.zip',
			sha256: 'f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f',
			license: 'MIT',
			notice: 'vendor/notices/TECTONIC-NOTICE.md',
			provenance: 'https://github.com/tectonic-typesetting/tectonic/releases/tag/tectonic%400.17.0'
		}
	}
};

const clone = (value) => structuredClone(value);

test('accepts the reviewed Tectonic manifest', () => {
	assert.deepEqual(validateVendorManifest(validManifest), validManifest);
});

test('validates the checked-in manifest', async () => {
	const manifest = JSON.parse(
		await readFile(new URL('../../../vendor/vendor-lock.json', import.meta.url), 'utf8')
	);
	assert.deepEqual(manifest, validManifest);
	assert.deepEqual(validateVendorManifest(manifest), manifest);
});

test('rejects every Tectonic reviewed-evidence change explicitly', async (t) => {
	const mutations = {
		version: '0.17.1',
		archive: 'tectonic-alternate-0.17.0-x86_64-pc-windows-msvc.zip',
		url: 'https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.1/tectonic-0.17.1-x86_64-pc-windows-msvc.zip',
		provenance: 'https://github.com/tectonic-typesetting/tectonic/releases/tag/tectonic%400.17.1',
		sha256: 'b'.repeat(64)
	};
	for (const [field, value] of Object.entries(mutations)) {
		await t.test(field, () => {
			const manifest = clone(validManifest);
			manifest.artifacts['tectonic-windows-x64'][field] = value;
			assert.throws(
				() => validateVendorManifest(manifest),
				new RegExp(`tectonic-windows-x64: reviewed evidence mismatch for ${field}`)
			);
		});
	}
});

test('rejects unknown top-level and artifact fields', () => {
	const topLevel = clone(validManifest);
	topLevel.comment = 'not part of the reviewed schema';
	assert.throws(() => validateVendorManifest(topLevel), /unknown field "comment"/);

	const artifact = clone(validManifest);
	artifact.artifacts['tectonic-windows-x64'].checksum = 'sha256';
	assert.throws(() => validateVendorManifest(artifact), /unknown field "checksum"/);
});

test('rejects mutable and non-HTTPS artifact or provenance URLs', () => {
	for (const candidate of [
		'https://github.com/tectonic-typesetting/tectonic/releases/latest/download/tectonic.zip',
		'https://github.com/tectonic-typesetting/tectonic/releases/download/latest-v0.17.0/tectonic-0.17.0-x86_64-pc-windows-msvc.zip',
		'https://github.com/tectonic-typesetting/tectonic/archive/refs/heads/main.zip',
		'http://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-x86_64-pc-windows-msvc.zip'
	]) {
		const manifest = clone(validManifest);
		manifest.artifacts['tectonic-windows-x64'].url = candidate;
		assert.throws(() => validateVendorManifest(manifest), /immutable HTTPS URL/);
	}

	const manifest = clone(validManifest);
	manifest.artifacts['tectonic-windows-x64'].provenance =
		'https://github.com/tectonic-typesetting/tectonic/releases/latest';
	assert.throws(() => validateVendorManifest(manifest), /immutable HTTPS provenance URL/);
});

test('rejects malformed or uppercase SHA-256 values', () => {
	for (const candidate of ['0'.repeat(64), 'a'.repeat(63), 'A'.repeat(64)]) {
		const manifest = clone(validManifest);
		manifest.artifacts['tectonic-windows-x64'].sha256 = candidate;
		assert.throws(() => validateVendorManifest(manifest), /lowercase non-placeholder SHA-256/);
	}
});

test('rejects non-SPDX license identifiers', () => {
	for (const candidate of ['MIT License', 'Not-A-License']) {
		const manifest = clone(validManifest);
		manifest.artifacts['tectonic-windows-x64'].license = candidate;
		assert.throws(() => validateVendorManifest(manifest), /approved SPDX license identifier/);
	}
});

test('rejects archive and notice path traversal', () => {
	const archive = clone(validManifest);
	archive.artifacts['tectonic-windows-x64'].archive = '../tectonic.zip';
	assert.throws(() => validateVendorManifest(archive), /safe ZIP filename/);

	for (const candidate of [
		'../TECTONIC-NOTICE.md',
		'vendor/notices/../secrets.txt',
		'C:\\vendor\\notices\\TECTONIC-NOTICE.md'
	]) {
		const manifest = clone(validManifest);
		manifest.artifacts['tectonic-windows-x64'].notice = candidate;
		assert.throws(() => validateVendorManifest(manifest), /vendor\/notices/);
	}
});

test('requires exactly the approved artifact identifier', () => {
	const missing = clone(validManifest);
	delete missing.artifacts['tectonic-windows-x64'];
	assert.throws(() => validateVendorManifest(missing), /exactly: tectonic-windows-x64/);

	const extra = clone(validManifest);
	extra.artifacts.other = clone(validManifest.artifacts['tectonic-windows-x64']);
	assert.throws(() => validateVendorManifest(extra), /exactly: tectonic-windows-x64/);
});
