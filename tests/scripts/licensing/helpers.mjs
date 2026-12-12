// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const repoRoot = path.resolve(import.meta.dirname, '../../..');
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function withTempDir(prefix, fn) {
	const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function writeEntryWithMap(dist, entryName, code, sources, sourcesContent) {
	await writeFile(path.join(dist, entryName), code, 'utf8');
	await writeFile(
		path.join(dist, `${entryName}.map`),
		JSON.stringify({ version: 3, sources, sourcesContent }),
		'utf8'
	);
}

export async function tryLinkOrJunction(targetFile, linkPath, fallbackDirTarget, fallbackDirLink) {
	try {
		await symlink(targetFile, linkPath, 'file');
		return true;
	} catch (err) {
		if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
	}
	if (!fallbackDirTarget || !fallbackDirLink) return false;
	try {
		await symlink(fallbackDirTarget, fallbackDirLink, process.platform === 'win32' ? 'junction' : 'dir');
		return true;
	} catch (err) {
		if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
		return false;
	}
}

export async function ensureWrite(filePath, content) {
	await mkdir(path.dirname(filePath), { recursive: true });
	await writeFile(filePath, content);
}
