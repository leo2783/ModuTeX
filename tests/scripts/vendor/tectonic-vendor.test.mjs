import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
	TECTONIC_EXECUTABLE_SHA256, TECTONIC_EXECUTABLE_SIZE, TECTONIC_NOTICE_SHA256, TECTONIC_LICENSE_SHA256,
	installTectonicArchive, inspectTectonicZipBuffer, verifyPeAmd64, verifyPackagedTectonicResources, verifyTectonicInstallation
} from '../../../scripts/vendor/tectonic-vendor.mjs';
import { createProvenanceRecord } from '../../../scripts/vendor/vendor-artifact.mjs';

const repositoryRoot = new URL('../../..', import.meta.url);
const vendorManifest = JSON.parse(await readFile(new URL('../../../vendor/vendor-lock.json', import.meta.url), 'utf8'));
const tectonicEntry = vendorManifest.artifacts['tectonic-windows-x64'];
const tectonicArchivePath = (dir) => join(dir, tectonicEntry.archive);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const unixMode = (mode) => (mode << 16) >>> 0;

async function tempDir(context, prefix) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	context.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const writeTectonicProvenance = (dir, record = createProvenanceRecord('tectonic-windows-x64', tectonicEntry, 'explicit-archive', '2026-09-30T00:00:00.000Z')) =>
	writeFile(join(dir, `${tectonicEntry.archive}.provenance.json`), `${JSON.stringify(record, null, 2)}\n`);

const crcTable = Array.from({ length: 256 }, (_, i) => {
	let v = i;
	for (let b = 0; b < 8; b += 1) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
	return v >>> 0;
});
const crc32 = (bytes) => {
	let v = 0xffffffff;
	for (const b of bytes) v = crcTable[(v ^ b) & 0xff] ^ (v >>> 8);
	return (v ^ 0xffffffff) >>> 0;
};

const createPe = (machine = 0x8664) => {
	const b = Buffer.alloc(512);
	b.write('MZ', 0, 'ascii'); b.writeUInt32LE(0x80, 0x3c); b.write('PE\0\0', 0x80, 'binary');
	b.writeUInt16LE(machine, 0x84); b.writeUInt16LE(1, 0x86); b.writeUInt16LE(0xf0, 0x94);
	b.writeUInt16LE(0x2022, 0x96); b.writeUInt16LE(0x20b, 0x98);
	return b;
};

const createZip = (entries) => {
	const localParts = [], centralParts = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, 'utf8');
		const data = Buffer.from(entry.data), method = entry.method ?? 8;
		const compressed = method === 0 ? data : deflateRawSync(data);
		const checksum = entry.crc32 ?? crc32(data), flags = entry.flags ?? 0x0800;
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8); local.writeUInt32LE(checksum, 14); local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
		localParts.push(local, name, compressed);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6);
		central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10); central.writeUInt32LE(checksum, 16);
		central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(entry.externalAttributes ?? unixMode(0o100644), 38); central.writeUInt32LE(offset, 42);
		centralParts.push(central, name);
		offset += local.length + name.length + compressed.length;
	}
	const centralDirectory = Buffer.concat(centralParts), end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralDirectory.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...localParts, centralDirectory, end]);
};

const policyFor = (exe) => ({ executableName: 'tectonic.exe', executableSize: exe.length, executableSha256: sha256(exe) });

async function createRetainedVendorCopy(vendorRoot) {
	const tectonicRoot = join(vendorRoot, 'tectonic'), exeRoot = join(tectonicRoot, 'windows-x64'), noticeRoot = join(vendorRoot, 'notices');
	await mkdir(exeRoot, { recursive: true }); await mkdir(noticeRoot);
	await writeFile(join(tectonicRoot, 'VERSION'), '0.17.0\n');
	await copyFile(new URL('../../../vendor/tectonic/windows-x64/tectonic.exe', import.meta.url), join(exeRoot, 'tectonic.exe'));
	await copyFile(new URL('../../../vendor/notices/TECTONIC-LICENSE.txt', import.meta.url), join(noticeRoot, 'TECTONIC-LICENSE.txt'));
	await copyFile(new URL('../../../vendor/notices/TECTONIC-NOTICE.md', import.meta.url), join(noticeRoot, 'TECTONIC-NOTICE.md'));
	return { tectonicRoot };
}

test('accepts one reviewed deflated PE32+ AMD64 executable and returns its exact bytes', () => {
	const exe = createPe();
	const result = inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe }]), policyFor(exe));
	assert.deepEqual(result.executable, exe);
	assert.equal(result.entryCount, 1);
	assert.equal(result.machine, 'AMD64');
	assert.equal(result.sha256, sha256(exe));
});

test('rejects unsafe Windows paths before inventory acceptance', () => {
	const exe = createPe();
	for (const name of ['/tectonic.exe', '\\tectonic.exe', 'C:\\tectonic.exe', '..\\tectonic.exe', 'safe/../tectonic.exe', 'tectonic.exe:payload', 'CON', 'aux.txt', 'tectonic.exe.', 'tectonic.exe ', Buffer.from('tectonic.exe\0payload', 'binary')]) {
		assert.throws(() => inspectTectonicZipBuffer(createZip([{ name, data: exe }]), policyFor(exe)), /unsafe ZIP entry path/, String(name));
	}
});

test('rejects case-insensitive duplicate entry names', () => {
	const exe = createPe();
	assert.throws(() => inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe }, { name: 'TECTONIC.EXE', data: exe }]), policyFor(exe)), /duplicate-case ZIP entry/);
});

test('rejects symbolic-link and Windows reparse entries', () => {
	const exe = createPe();
	assert.throws(() => inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe, externalAttributes: unixMode(0o120777) }]), policyFor(exe)), /symbolic-link ZIP entry/);
	assert.throws(() => inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe, externalAttributes: (unixMode(0o100644) | 0x0400) >>> 0 }]), policyFor(exe)), /Windows reparse ZIP entry/);
});

test('rejects every unreviewed executable, DLL, and additional archive entry', () => {
	const exe = createPe();
	for (const name of ['helper.exe', 'payload.dll', 'README.txt']) {
		assert.throws(() => inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe }, { name, data: Buffer.from('unreviewed') }]), policyFor(exe)), /unreviewed ZIP inventory/, name);
	}
});

test('rejects corrupt content and a non-AMD64 PE without writing it', () => {
	const exe = createPe();
	assert.throws(() => inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe, crc32: (crc32(exe) + 1) >>> 0 }]), policyFor(exe)), /CRC-32 mismatch/);
	assert.throws(() => inspectTectonicZipBuffer(createZip([{ name: 'tectonic.exe', data: exe }]), { ...policyFor(exe), executableSha256: sha256(Buffer.from('wrong executable digest')) }), /Tectonic executable SHA-256 mismatch/);
	assert.throws(() => verifyPeAmd64(createPe(0x014c)), /PE machine is not AMD64/);
});

test('archive SHA-256 mismatch fails before the retained installation can change', async (context) => {
	const dir = await tempDir(context, 'modutex-tectonic-archive-mismatch-');
	const archive = tectonicArchivePath(dir);
	await writeFile(archive, Buffer.from('unverified archive bytes'));
	await writeTectonicProvenance(dir);
	await assert.rejects(installTectonicArchive(archive), /tectonic-windows-x64: SHA-256 mismatch/);
	assert.equal((await verifyTectonicInstallation(repositoryRoot)).executable.sha256, TECTONIC_EXECUTABLE_SHA256);
});

test('installer requires the Issue #40 provenance sidecar before reading the archive', async (context) => {
	const dir = await tempDir(context, 'modutex-tectonic-no-provenance-');
	const archive = tectonicArchivePath(dir);
	await writeFile(archive, Buffer.from('unverified archive bytes'));
	await assert.rejects(installTectonicArchive(archive), /tectonic-windows-x64: exact provenance metadata filename required/);
});

test('installer rejects provenance URL, archive-name, and SHA drift on the production path', async (context) => {
	for (const [field, value] of [
		['version', '0.17.1'], ['url', 'https://github.com/attacker/tectonic/releases/download/forged.zip'],
		['archive', 'tectonic-0.17.0-forged.zip'], ['sha256', '0'.repeat(64)], ['provenance', 'https://github.com/attacker/tectonic/releases/tag/forged']
	]) {
		const dir = await tempDir(context, `modutex-tectonic-provenance-${field}-`);
		await writeFile(tectonicArchivePath(dir), Buffer.from('unverified archive bytes'));
		const record = createProvenanceRecord('tectonic-windows-x64', tectonicEntry, 'explicit-archive', '2026-09-30T00:00:00.000Z');
		record[field] = value;
		await writeTectonicProvenance(dir, record);
		await assert.rejects(installTectonicArchive(tectonicArchivePath(dir)), /tectonic-windows-x64: cache provenance metadata does not match the reviewed manifest/, `provenance ${field} drift`);
	}
});

test('installer rejects a non-manifest archive filename before cache verification', async (context) => {
	const dir = await tempDir(context, 'modutex-tectonic-wrong-name-');
	const archive = join(dir, 'tectonic-forged.zip');
	await writeFile(archive, Buffer.from('unverified archive bytes'));
	await assert.rejects(installTectonicArchive(archive), /Tectonic archive filename mismatch/);
});

test('installer rejects a junction at the cached archive path before extraction', async (context) => {
	const cacheDir = await tempDir(context, 'modutex-tectonic-archive-junction-');
	const targetDir = await tempDir(context, 'modutex-tectonic-archive-junction-target-');
	await writeTectonicProvenance(cacheDir);
	await symlink(targetDir, tectonicArchivePath(cacheDir), 'junction');
	await assert.rejects(installTectonicArchive(tectonicArchivePath(cacheDir)), /tectonic-windows-x64: archive must be a regular file inside the selected directory/);
});

test('retained installation has exact inventory, version, notices, PE identity, and hashes', async () => {
	const report = await verifyTectonicInstallation(repositoryRoot);
	assert.equal(report.version, '0.17.0');
	assert.equal(report.files, 2);
	assert.equal(report.executable.bytes, TECTONIC_EXECUTABLE_SIZE);
	assert.equal(report.executable.sha256, TECTONIC_EXECUTABLE_SHA256);
	assert.equal(report.executable.machine, 'AMD64');
	assert.equal(report.notices.noticeSha256, TECTONIC_NOTICE_SHA256);
	assert.equal(report.notices.licenseSha256, TECTONIC_LICENSE_SHA256);
});

test('retained verifier rejects a junction in the executable path', async (context) => {
	const root = await tempDir(context, 'modutex-tectonic-link-');
	const linkedDir = await tempDir(context, 'modutex-tectonic-link-target-');
	const tectonicRoot = join(root, 'vendor/tectonic');
	await mkdir(tectonicRoot, { recursive: true });
	await writeFile(join(tectonicRoot, 'VERSION'), '0.17.0\n');
	await writeFile(join(linkedDir, 'tectonic.exe'), createPe());
	await symlink(linkedDir, join(tectonicRoot, 'windows-x64'), 'junction');
	await assert.rejects(verifyTectonicInstallation(root), /symbolic link is not allowed/);
});

test('packaged resource verifier rejects a junction at the vendor boundary', async (context) => {
	const resourcesRoot = await tempDir(context, 'modutex-tectonic-packaged-link-');
	const targetRoot = await tempDir(context, 'modutex-tectonic-packaged-target-');
	await createRetainedVendorCopy(join(targetRoot, 'vendor'));
	await symlink(join(targetRoot, 'vendor'), join(resourcesRoot, 'vendor'), 'junction');
	await assert.rejects(verifyPackagedTectonicResources(resourcesRoot), /Tectonic vendor directory must be a regular directory/);
});

test('packaged verifier accepts an exact retained tree and rejects extra Tectonic files', async (context) => {
	const resourcesRoot = await tempDir(context, 'modutex-tectonic-packaged-');
	const { tectonicRoot } = await createRetainedVendorCopy(join(resourcesRoot, 'vendor'));
	assert.equal((await verifyPackagedTectonicResources(resourcesRoot)).executable.sha256, TECTONIC_EXECUTABLE_SHA256);
	await writeFile(join(tectonicRoot, 'unexpected.dll'), Buffer.from('unreviewed'));
	await assert.rejects(verifyPackagedTectonicResources(resourcesRoot), /Tectonic retained inventory mismatch/);
});

test('reviewed executable constants are not placeholders', async () => {
	assert.match(TECTONIC_EXECUTABLE_SHA256, /^[0-9a-f]{64}$/);
	assert.notEqual(TECTONIC_EXECUTABLE_SHA256, '0'.repeat(64));
	assert.ok(TECTONIC_EXECUTABLE_SIZE > 50_000_000);
	assert.equal(sha256(await readFile(new URL('../../../vendor/notices/TECTONIC-NOTICE.md', import.meta.url))), TECTONIC_NOTICE_SHA256);
	assert.equal(sha256(await readFile(new URL('../../../vendor/notices/TECTONIC-LICENSE.txt', import.meta.url))), TECTONIC_LICENSE_SHA256);
});

test('staged Tectonic executable is the reviewed raw blob with a path-scoped binary rule', () => {
	const p = 'vendor/tectonic/windows-x64/tectonic.exe';
	const listing = spawnSync('git', ['ls-files', '--stage', '--', p], { encoding: 'utf8' });
	assert.equal(listing.status, 0, listing.stderr);
	assert.match(listing.stdout, /^100644 [0-9a-f]{40} 0\tvendor\/tectonic\/windows-x64\/tectonic\.exe\r?\n$/);
	const staged = spawnSync('git', ['show', `:${p}`], { encoding: null, maxBuffer: 64 * 1024 * 1024 });
	assert.equal(staged.status, 0, staged.stderr?.toString());
	assert.equal(staged.stdout.length, TECTONIC_EXECUTABLE_SIZE);
	assert.equal(sha256(staged.stdout), TECTONIC_EXECUTABLE_SHA256);
	const attribute = spawnSync('git', ['check-attr', 'text', '--', p], { encoding: 'utf8' });
	assert.equal(attribute.status, 0, attribute.stderr);
	assert.equal(attribute.stdout.trim(), `${p}: text: unset`);
});
