import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { verifyTauriPackage } from '../../scripts/verify-tauri-package.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const TARGET_TRIPLE = 'x86_64-pc-windows-msvc';
const SOURCE_LOCK_PATH = 'apps/desktop-tauri/Cargo.lock';
const SOURCE_EXE_PATH = 'apps/desktop-tauri/target/release/modutex-desktop-tauri.exe';
const SOURCE_FILES = [
	'apps/desktop-tauri/Cargo.toml', 'apps/desktop-tauri/Cargo.lock',
	'apps/desktop-tauri/LICENSE', 'apps/desktop-tauri/NOTICE',
	'vendor/vendor-lock.json', 'vendor/notices/TECTONIC-LICENSE.txt', 'vendor/notices/TECTONIC-NOTICE.md'
];

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

function makePe(machine = 0x8664) {
	const bytes = Buffer.alloc(512);
	bytes.write('MZ', 0, 'ascii');
	bytes.writeUInt32LE(0x80, 0x3c);
	Buffer.from([0x50, 0x45, 0, 0]).copy(bytes, 0x80);
	bytes.writeUInt16LE(machine, 0x84);
	return bytes;
}

async function makeFixture(t, options = {}) {
	const temporary = await mkdtemp(join(tmpdir(), 'modutex-tauri-package-'));
	t.after(() => rm(temporary, { recursive: true, force: true }));
	const [sourceRoot, distributionRoot, inputRoot] = ['source', 'distribution', 'inputs'].map((d) => join(temporary, d));
	await Promise.all([sourceRoot, distributionRoot, inputRoot].map((d) => mkdir(d, { recursive: true })));
	for (const rel of SOURCE_FILES) {
		const dst = join(sourceRoot, ...rel.split('/'));
		await mkdir(dirname(dst), { recursive: true });
		await copyFile(join(ROOT, ...rel.split('/')), dst);
	}

	const cargoToml = await readFile(join(sourceRoot, 'apps/desktop-tauri/Cargo.toml'), 'utf8');
	const packageName = /^name\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];
	const packageVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];
	assert.equal(packageName, 'modutex-desktop-tauri');
	assert.ok(packageVersion);

	const hostBytes = makePe(options.machine ?? 0x8664);
	const sourceIdentity = {
		sourceGitCommit: 'a'.repeat(40), cargoLockPath: SOURCE_LOCK_PATH,
		cargoLockSha256: hash(await readFile(join(sourceRoot, SOURCE_LOCK_PATH))),
		exePath: SOURCE_EXE_PATH, exeSha256: hash(hostBytes), timestamp: '2026-10-18T00:00:00.000Z'
	};
	const sourceIdentityPath = join(inputRoot, 'source-identity.json');
	await writeFile(sourceIdentityPath, jsonBytes(sourceIdentity));

	const payloads = new Map(), roles = new Map(), expectedHashes = new Map();
	const addPayload = (p, bytes, role, h = hash(bytes)) => { payloads.set(p, bytes); roles.set(p, role); expectedHashes.set(p, h); };
	addPayload('ModuTeX.exe', hostBytes, 'host-executable');
	addPayload('LICENSE', await readFile(join(sourceRoot, 'apps/desktop-tauri/LICENSE')), 'license');
	addPayload('NOTICE', await readFile(join(sourceRoot, 'apps/desktop-tauri/NOTICE')), 'notice');

	const vendors = [], runtimePaths = ['ModuTeX.exe'];
	const sbomComponents = [{
		id: packageName, name: packageName, version: packageVersion, license: 'Apache-2.0',
		files: ['ModuTeX.exe'], licenseFiles: ['LICENSE'], noticeFiles: ['NOTICE']
	}];

	if (options.fixtureThirdParty === true) {
		addPayload('third-party/fixture-license.txt', Buffer.from('Test fixture only: explicit license document.\n'), 'third-party-license');
		addPayload('third-party/fixture-notice.txt', Buffer.from('Test fixture only: explicit third-party notice.\n'), 'third-party-notice');
		sbomComponents.push({
			id: 'fixture-dependency', name: 'Fixture-only dependency', version: '1.0.0-test', license: 'LicenseRef-TestFixture',
			files: ['ModuTeX.exe'], licenseFiles: ['third-party/fixture-license.txt'], noticeFiles: ['third-party/fixture-notice.txt']
		});
	}

	if (options.fixtureTectonic === true) {
		const entry = JSON.parse(await readFile(join(sourceRoot, 'vendor/vendor-lock.json'), 'utf8')).artifacts['tectonic-windows-x64'];
		const binaryPath = 'vendor/tectonic/windows-x64/tectonic.exe', versionPath = 'vendor/tectonic/VERSION';
		const licensePath = 'vendor/notices/TECTONIC-LICENSE.txt', noticePath = 'vendor/notices/TECTONIC-NOTICE.md';
		addPayload(binaryPath, makePe(), 'vendor-executable', entry.sha256);
		addPayload(versionPath, Buffer.from(`${entry.version}\n`), 'runtime-file');
		addPayload(licensePath, await readFile(join(sourceRoot, ...licensePath.split('/'))), 'third-party-license');
		addPayload(noticePath, await readFile(join(sourceRoot, ...noticePath.split('/'))), 'third-party-notice');
		runtimePaths.push(binaryPath, versionPath);
		vendors.push({ artifact: 'tectonic-windows-x64', binaryPath, versionPath, targetTriple: options.vendorTargetTriple ?? TARGET_TRIPLE, licensePath, noticePath });
		sbomComponents.push({
			id: 'tectonic-windows-x64', name: 'Tectonic', version: entry.version, license: entry.license,
			files: [binaryPath, versionPath], licenseFiles: [licensePath], noticeFiles: [noticePath]
		});
	}

	const runtimeFiles = runtimePaths.map((p) => ({ path: p, size: payloads.get(p).length, sha256: expectedHashes.get(p) })).sort((a, b) => a.path.localeCompare(b.path));
	addPayload('runtime-inventory.json', jsonBytes({ schemaVersion: 1, targetTriple: TARGET_TRIPLE, files: options.runtimeFiles ?? runtimeFiles }), 'runtime-inventory');
	addPayload('sbom.json', jsonBytes({
		format: 'modutex-tauri-sbom-v1', schemaVersion: 1, targetTriple: TARGET_TRIPLE,
		source: { sourceGitCommit: sourceIdentity.sourceGitCommit, cargoLockSha256: sourceIdentity.cargoLockSha256 },
		components: sbomComponents
	}), 'sbom');

	for (const [p, bytes] of payloads) {
		const dst = join(distributionRoot, ...p.split('/'));
		await mkdir(dirname(dst), { recursive: true });
		await writeFile(dst, bytes);
	}

	const manifest = {
		format: 'modutex-tauri-package-closure', schemaVersion: 1, targetTriple: TARGET_TRIPLE,
		hostExecutable: 'ModuTeX.exe', runtimeInventory: 'runtime-inventory.json', sbom: 'sbom.json',
		files: [...payloads.entries()].map(([p, b]) => ({ path: p, size: b.length, sha256: expectedHashes.get(p), role: roles.get(p) })).sort((a, b) => a.path.localeCompare(b.path)),
		vendors
	};
	const manifestPath = join(inputRoot, 'tauri-package-manifest.json');
	await writeFile(manifestPath, jsonBytes(manifest));
	return {
		temporary, sourceRoot, distributionRoot, sourceIdentity, sourceIdentityPath, manifest, manifestPath,
		options: { distributionRoot, manifestPath, sourceRoot, sourceIdentityPath, vendorManifestPath: join(sourceRoot, 'vendor/vendor-lock.json') }
	};
}

async function rewriteBytes(fixture, p, bytes) {
	await writeFile(join(fixture.distributionRoot, ...p.split('/')), bytes);
	const row = fixture.manifest.files.find((item) => item.path === p);
	row.size = bytes.length; row.sha256 = hash(bytes);
	await writeFile(fixture.manifestPath, jsonBytes(fixture.manifest));
}
const rewritePayload = (fixture, p, value) => rewriteBytes(fixture, p, jsonBytes(value));

test('accepts an explicit extracted Windows x64 package tied to current source identity evidence', async (t) => {
	const fixture = await makeFixture(t);
	const report = await verifyTauriPackage(fixture.options);
	assert.equal(report.status, 'verified');
	assert.equal(report.targetTriple, TARGET_TRIPLE);
	assert.equal(report.sourceGitCommit, fixture.sourceIdentity.sourceGitCommit);
	assert.equal(report.cargoLockSha256, fixture.sourceIdentity.cargoLockSha256);
	assert.equal(report.hostExecutable.machine, 'AMD64');
	assert.equal(report.runtimeFiles, 1);
	assert.equal(report.vendors.length, 0);
});

test('requires explicit third-party license and notice references rather than assigning host Apache terms', async (t) => {
	const fixture = await makeFixture(t, { fixtureThirdParty: true });
	const report = await verifyTauriPackage(fixture.options);
	assert.equal(report.status, 'verified');
	assert.equal(report.sbomComponents, 2);
	const sbom = JSON.parse(await readFile(join(fixture.distributionRoot, 'sbom.json'), 'utf8'));
	sbom.components[1].noticeFiles = [];
	await rewritePayload(fixture, 'sbom.json', sbom);
	await assert.rejects(verifyTauriPackage(fixture.options), /SBOM notice document inventory/);
});

test('rejects x86 PE executables even when the explicit hashes agree', async (t) => {
	const fixture = await makeFixture(t, { machine: 0x014c });
	await assert.rejects(verifyTauriPackage(fixture.options), /not AMD64 PE/);
});

test('rejects missing, modified, and unexpected package payloads', async (t) => {
	for (const [name, mutate, pattern] of [
		['missing expected file', (f) => rm(join(f.distributionRoot, 'NOTICE')), /distribution file inventory: missing file \(NOTICE\)/],
		['modified host executable', (f) => writeFile(join(f.distributionRoot, 'ModuTeX.exe'), Buffer.concat([makePe(), Buffer.from([1])])), /source-identity executable hash/],
		['unexpected executable', (f) => writeFile(join(f.distributionRoot, 'extra.exe'), makePe()), /distribution file inventory: unexpected file \(extra.exe\)/]
	]) {
		await t.test(name, async (t) => {
			const fixture = await makeFixture(t);
			await mutate(fixture);
			await assert.rejects(verifyTauriPackage(fixture.options), pattern);
		});
	}
});

test('rejects runtime/SBOM drift and source identity mismatches', async (t) => {
	await t.test('runtime inventory omits an expected runtime file', async (t) => {
		const fixture = await makeFixture(t, { runtimeFiles: [] });
		await assert.rejects(verifyTauriPackage(fixture.options), /runtime inventory: missing file \(ModuTeX.exe\)/);
	});
	await t.test('SBOM source does not match the source-identity proof', async (t) => {
		const fixture = await makeFixture(t);
		const sbom = JSON.parse(await readFile(join(fixture.distributionRoot, 'sbom.json'), 'utf8'));
		sbom.source.cargoLockSha256 = 'b'.repeat(64);
		await rewritePayload(fixture, 'sbom.json', sbom);
		await assert.rejects(verifyTauriPackage(fixture.options), /SBOM: source commit or Cargo.lock hash/);
	});
	await t.test('source identity Cargo.lock hash differs from the supplied source tree', async (t) => {
		const fixture = await makeFixture(t);
		fixture.sourceIdentity.cargoLockSha256 = 'b'.repeat(64);
		await writeFile(fixture.sourceIdentityPath, jsonBytes(fixture.sourceIdentity));
		await assert.rejects(verifyTauriPackage(fixture.options), /Cargo.lock SHA-256 does not match/);
	});
});

test('rejects host license or notice bytes that do not match the Tauri source scope', async (t) => {
	const fixture = await makeFixture(t);
	await rewriteBytes(fixture, 'NOTICE', Buffer.from('Modified NOTICE\n'));
	await assert.rejects(verifyTauriPackage(fixture.options), /NOTICE bytes do not match/);
});

test('rejects Electron, Draw.io, legacy, orchestration, cache, and source leakage', async (t) => {
	for (const p of ['electron.exe', 'vendor/drawio/app.js', 'legacy/host.exe', '.github/workflows/tauri-ci.yml', 'cache/old.exe', 'src/lib.rs']) {
		await t.test(p, async (t) => {
			const fixture = await makeFixture(t);
			const dst = join(fixture.distributionRoot, ...p.split('/'));
			await mkdir(dirname(dst), { recursive: true });
			await writeFile(dst, 'unexpected');
			await assert.rejects(verifyTauriPackage(fixture.options), /forbidden runtime\/source artifact path/);
		});
	}
});

test('rejects junction or symlink traversal outside the extracted distribution', async (t) => {
	const fixture = await makeFixture(t);
	const outside = join(fixture.temporary, 'outside');
	await mkdir(outside);
	await writeFile(join(outside, 'escaped.exe'), makePe());
	await symlink(outside, join(fixture.distributionRoot, 'external-link'), process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(verifyTauriPackage(fixture.options), /symbolic link or reparse point|escapes the distribution root/);
});

test('validates bundled-engine target and pinned vendor hash without copying a real engine', async (t) => {
	await t.test('rejects a non-Windows-x64 target declaration', async (t) => {
		const fixture = await makeFixture(t, { fixtureTectonic: true, vendorTargetTriple: 'aarch64-pc-windows-msvc' });
		await assert.rejects(verifyTauriPackage(fixture.options), /vendor target triple mismatch/);
	});
	await t.test('rejects synthetic engine bytes against the reviewed Tectonic digest', async (t) => {
		const fixture = await makeFixture(t, { fixtureTectonic: true });
		await assert.rejects(verifyTauriPackage(fixture.options), /packaged Tectonic resources failed verification|SHA-256 mismatch/);
	});
});

test('uses the actual source vendor manifest and rejects malformed manifest input', async (t) => {
	const fixture = await makeFixture(t);
	const vendorPath = join(fixture.sourceRoot, 'vendor/vendor-lock.json');
	await writeFile(vendorPath, jsonBytes({ ...JSON.parse(await readFile(vendorPath, 'utf8')), unreviewed: true }));
	await assert.rejects(verifyTauriPackage(fixture.options), /vendor manifest validation failed/);
});
