import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inventoryFrontend } from '../../../scripts/licensing/frontend-artifacts.mjs';
import { digest, withTempDir, writeEntryWithMap } from './helpers.mjs';

async function withPkgTree(fn) {
	return withTempDir('package-containment-root-', async (root) => {
		const dist = path.join(root, 'apps/frontend/dist-tauri');
		await mkdir(dist, { recursive: true });
		return fn({ root, dist });
	});
}

test('internal regular package.json and license evidence are accepted with valid hashes', async () => {
	await withPkgTree(async ({ root, dist }) => {
		const pkgDir = path.join(root, 'node_modules/internal-pkg');
		await mkdir(pkgDir, { recursive: true });
		const manifest = JSON.stringify({ name: 'internal-pkg', version: '1.0.0', license: 'MIT' }, null, 2);
		const license = 'MIT License\nCopyright (c) 2026 ModuTex\n';
		const source = 'export const msg = "ok";\n';
		await writeFile(path.join(pkgDir, 'package.json'), manifest, 'utf8');
		await writeFile(path.join(pkgDir, 'LICENSE'), license, 'utf8');
		await writeFile(path.join(pkgDir, 'index.js'), source, 'utf8');
		await writeEntryWithMap(dist, 'index.js', 'const msg = "ok";\n', ['../../../node_modules/internal-pkg/index.js'], [source]);

		const result = await inventoryFrontend(root);
		assert.equal(result.verdict, 'inventory-only-not-license-clearance');
		assert.equal(result.packages.length, 1);
		const [pkg] = result.packages;
		assert.equal(pkg.name, 'internal-pkg');
		assert.equal(pkg.version, '1.0.0');
		assert.equal(pkg.declaredLicense, 'MIT');
		assert.equal(pkg.manifestSha256, digest(Buffer.from(manifest)));
		assert.equal(pkg.documents.length, 1);
		assert.equal(pkg.documents[0].path, 'node_modules/internal-pkg/LICENSE');
		assert.equal(pkg.documents[0].text, license);
		assert.equal(pkg.documents[0].sha256, digest(Buffer.from(license)));
	});
});

test('directory named LICENSE is ignored from documents and reported as missing-license-documents', async () => {
	await withPkgTree(async ({ root, dist }) => {
		const pkgDir = path.join(root, 'node_modules/dir-as-license');
		await mkdir(path.join(pkgDir, 'LICENSE'), { recursive: true });
		const source = 'export const test = true;\n';
		await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dir-as-license', version: '1.0.0', license: 'MIT' }), 'utf8');
		await writeFile(path.join(pkgDir, 'index.js'), source, 'utf8');
		await writeFile(path.join(pkgDir, 'LICENSE/nested.txt'), 'nested content\n', 'utf8');
		await writeEntryWithMap(dist, 'index.js', 'const test = true;\n', ['../../../node_modules/dir-as-license/index.js'], [source]);

		const result = await inventoryFrontend(root);
		assert.equal(result.verdict, 'inventory-only-not-license-clearance');
		assert.equal(result.packages.length, 1);
		assert.equal(result.packages[0].name, 'dir-as-license');
		assert.deepEqual(result.packages[0].documents, []);
		assert.ok(result.unresolved.find((u) => u.kind === 'missing-license-documents' && u.path === 'node_modules/dir-as-license'));
	});
});

for (const [title, pkgName, escapedFile, extPrefix, expectedRel] of [
	[
		'license-file link escaping repository is rejected with PACKAGE_FILE_OUTSIDE_REPOSITORY',
		'escaped-license-pkg', 'LICENSE', 'package-containment-ext-license-',
		'node_modules/escaped-license-pkg/LICENSE'
	],
	[
		'manifest path symlink or directory junction escaping repository is rejected with PACKAGE_FILE_OUTSIDE_REPOSITORY',
		'escaped-pkg', 'package.json', 'package-containment-ext-pkg-',
		'node_modules/escaped-pkg/package.json'
	]
]) {
	test(title, async () => {
		await withTempDir(extPrefix, async (externalDir) => {
			await withPkgTree(async ({ root, dist }) => {
				const externalTargetDir = escapedFile === 'LICENSE' ? path.join(externalDir, 'sub') : externalDir;
				await mkdir(externalTargetDir, { recursive: true });
				await writeFile(
					path.join(externalTargetDir, escapedFile),
					escapedFile === 'LICENSE' ? 'External proprietary license\n' : JSON.stringify({ name: pkgName, version: '9.9.9' }),
					'utf8'
				);
				const pkgDir = path.join(root, 'node_modules', pkgName);
				await mkdir(pkgDir, { recursive: true });
				if (escapedFile !== 'package.json') {
					await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version: '1.0.0' }), 'utf8');
				}
				const source = 'export const val = 123;\n';
				await writeFile(path.join(pkgDir, 'index.js'), source, 'utf8');
				const linkPath = path.join(pkgDir, escapedFile);
				try {
					await symlink(path.join(externalTargetDir, escapedFile), linkPath, 'file');
				} catch {
					await symlink(externalTargetDir, linkPath, 'junction');
				}
				await writeEntryWithMap(dist, 'index.js', 'const val = 123;\n', [`../../../node_modules/${pkgName}/index.js`], [source]);
				await assert.rejects(
					() => inventoryFrontend(root),
					(error) => error instanceof Error && error.message === `PACKAGE_FILE_OUTSIDE_REPOSITORY: ${expectedRel}`
				);
			});
		});
	});
}
