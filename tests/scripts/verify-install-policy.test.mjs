import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { verifyInstallPolicy } from '../../scripts/verify-install-policy.mjs';

const NPMRC = [
	'registry=https://registry.npmjs.org/', 'save-exact=true', 'strict-peer-deps=true', 'engine-strict=true',
	'allow-directory=root', 'allow-file=root', 'allow-git=none', 'allow-remote=none',
	'strict-allow-scripts=true', 'audit=true', 'audit-level=high', 'package-lock=true', 'fund=false', ''
].join('\n');

const json = (value) => `${JSON.stringify(value, null, '\t')}\n`;
const workspacePackage = (name = 'fixture-workspace') => ({ name, version: '1.0.0', private: true });
const rootPackage = () => ({
	name: 'policy-fixture', version: '1.0.0', private: true, packageManager: 'npm@11.19.1',
	engines: { node: '24.22.1', npm: '11.19.1' }, workspaces: ['packages/*'],
	dependencies: { 'fixture-workspace': '1.0.0' }, devDependencies: { esbuild: '0.28.1' },
	allowScripts: { 'esbuild@0.28.1': true }
});
const packageLock = () => ({
	name: 'policy-fixture', version: '1.0.0', lockfileVersion: 3, requires: true,
	packages: {
		'': { name: 'policy-fixture', version: '1.0.0', dependencies: { 'fixture-workspace': '1.0.0' }, devDependencies: { esbuild: '0.28.1' }, workspaces: ['packages/*'] },
		'node_modules/esbuild': { version: '0.28.1', resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.28.1.tgz', integrity: 'sha512-Zml4dHVyZQ==', hasInstallScript: true },
		'node_modules/fixture-workspace': { resolved: 'packages/workspace', link: true },
		'packages/workspace': { name: 'fixture-workspace', version: '1.0.0' }
	}
});

async function writeText(path, content) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content, 'utf8');
}
const writeJson = (path, value) => writeText(path, json(value));

async function withFixture(run) {
	const root = await mkdtemp(join(tmpdir(), 'modutex-install-policy-'));
	try {
		await writeText(join(root, '.npmrc'), NPMRC);
		await writeJson(join(root, 'package.json'), rootPackage());
		await writeJson(join(root, 'package-lock.json'), packageLock());
		await writeJson(join(root, 'packages/workspace/package.json'), workspacePackage());
		return await run(root);
	} finally { await rm(root, { recursive: true, force: true }); }
}

const verify = (root, options = {}) => verifyInstallPolicy({ root, checkRuntime: false, ...options });
function assertFails(result, pattern) {
	assert.equal(result.ok, false);
	assert.match(result.errors.join('\n'), pattern);
}

test('accepts the pinned registry, workspace, lockfile and reviewed install script', async () => {
	await withFixture(async (root) => {
		const result = await verify(root);
		assert.deepEqual(result.errors, []);
		assert.equal(result.ok, true);
		assert.deepEqual(result.lockfiles, ['package-lock.json']);
	});
});

test('generated build and review directories do not become install-policy inputs', async () => {
	await withFixture(async (root) => {
		for (const dir of ['.verification-artifacts/fixture', 'apps/desktop-tauri/target/debug', 'apps/frontend/dist-tauri', 'landing/.svelte-kit']) {
			await writeText(join(root, dir, 'pnpm-lock.yaml'), 'fixture');
			await writeText(join(root, dir, 'generated.js'), 'const generated = "pnpm";');
		}
		assert.equal((await verify(root)).ok, true);
		await writeText(join(root, 'packages/workspace/src/target/pnpm-lock.yaml'), 'unexpected source lock');
		assertFails(await verify(root), /exactly root package-lock.json must exist/);
	});
});

test('wildcard workspaces allow Rust-only directories but explicit missing manifests fail', async () => {
	await withFixture(async (root) => {
		await writeText(join(root, 'packages/native/Cargo.toml'), '[package]\nname = "native"\nversion = "0.1.0"\n');
		assert.equal((await verify(root)).ok, true);
		const manifest = rootPackage();
		manifest.workspaces.push('packages/missing');
		await writeJson(join(root, 'package.json'), manifest);
		assertFails(await verify(root), /packages\/missing\/package.json: cannot read manifest/);
	});
});

test('uses the declaring workspace as the base for a local dependency', async () => {
	await withFixture(async (root) => {
		await writeJson(join(root, 'packages/second/package.json'), workspacePackage('second-workspace'));
		const workspace = { ...workspacePackage(), dependencies: { 'second-workspace': 'file:../second' } };
		await writeJson(join(root, 'packages/workspace/package.json'), workspace);
		const lock = packageLock();
		lock.packages['packages/workspace'].dependencies = { 'second-workspace': 'file:../second' };
		lock.packages['packages/second'] = { name: 'second-workspace', version: '1.0.0' };
		await writeJson(join(root, 'package-lock.json'), lock);
		const result = await verify(root);
		assert.equal(result.ok, true, result.errors.join('\n'));
	});
});

test('requires the pinned Node and npm runtime', async () => {
	await withFixture(async (root) => {
		const npmRoot = join(root, 'runtime/node_modules/npm');
		const env = { npm_execpath: join(npmRoot, 'bin/npm-cli.js') };
		await writeJson(join(npmRoot, 'package.json'), { version: '11.19.1' });
		await writeText(env.npm_execpath, '');
		const valid = await verify(root, { checkRuntime: true, nodeVersion: 'v24.22.1', env });
		assert.equal(valid.ok, true, valid.errors.join('\n'));
		assertFails(await verify(root, { checkRuntime: true, nodeVersion: 'v24.22.0', env }), /Node\.js v24\.22\.1 required/);
		await writeJson(join(npmRoot, 'package.json'), { version: '11.19.0' });
		assertFails(await verify(root, { checkRuntime: true, nodeVersion: 'v24.22.1', env }), /npm 11\.19\.1 required; running 11\.19\.0/);
	});
});

test('rejects any second lockfile anywhere in the repository', async () => {
	await withFixture(async (root) => {
		await writeJson(join(root, 'packages/workspace/npm-shrinkwrap.json'), {});
		assertFails(await verify(root), /exactly root package-lock\.json must exist/);
	});
});

test('rejects stale pnpm instructions in executable documentation', async () => {
	await withFixture(async (root) => {
		await writeText(join(root, '.github/workflows/ci.yml'), 'run: pnpm install\n');
		await writeText(join(root, 'scripts/setup.sh'), 'pnpm run build\n');
		const result = await verify(root);
		assertFails(result, /.github\/workflows\/ci\.yml: stale pnpm reference is forbidden/);
		assert.match(result.errors.join('\n'), /scripts\/setup\.sh: stale pnpm reference is forbidden/);
	});
});

test('rejects scoped registries and committed credentials', async (t) => {
	for (const [name, line, pattern] of [
		['scoped registry', '@private:registry=https://registry.example/', /forbidden key @private:registry/],
		['auth token', '//registry.npmjs.org/:_authToken=secret', /forbidden key .*_authToken/],
		['proxy password', 'proxy=https://user:secret@proxy.example/', /credential-bearing proxy is forbidden/]
	]) {
		await t.test(name, () => withFixture(async (root) => {
			await writeText(join(root, '.npmrc'), `${NPMRC}${line}\n`);
			assertFails(await verify(root), pattern);
		}));
	}
});

test('rejects a root install lifecycle script', () => withFixture(async (root) => {
	await writeJson(join(root, 'package.json'), { ...rootPackage(), scripts: { postinstall: 'node scripts/postinstall.mjs' } });
	assertFails(await verify(root), /install lifecycle script postinstall is forbidden/);
}));

test('rejects install lifecycle scripts in first-party workspaces', () => withFixture(async (root) => {
	await writeJson(join(root, 'packages/workspace/package.json'), { ...workspacePackage(), scripts: { install: 'node setup.mjs' } });
	assertFails(await verify(root), /packages\/workspace\/package\.json: install lifecycle script install is forbidden/);
}));

test('rejects unpinned, remote and workspace-protocol direct dependencies', async (t) => {
	for (const [name, spec, pattern] of [
		['range', '^1.2.3', /not pinned exactly/],
		['Git URL', 'git+https://github.com/example/pkg.git', /remote\/Git dependency is forbidden/],
		['tarball URL', 'https://example.test/pkg.tgz', /remote\/Git dependency is forbidden/],
		['workspace protocol', 'workspace:*', /workspace protocol is not valid/]
	]) {
		await t.test(name, () => withFixture(async (root) => {
			const manifest = rootPackage();
			manifest.dependencies.unsafe = spec;
			await writeJson(join(root, 'package.json'), manifest);
			assertFails(await verify(root), pattern);
		}));
	}
});

test('rejects local dependencies outside the repository or outside declared workspaces', async (t) => {
	await t.test('repository escape', () => withFixture(async (root) => {
		const manifest = rootPackage();
		manifest.dependencies.unsafe = 'file:../../outside';
		await writeJson(join(root, 'package.json'), manifest);
		assertFails(await verify(root), /local dependency escapes repository/);
	}));
	await t.test('undeclared in-repository directory', () => withFixture(async (root) => {
		await mkdir(join(root, 'fixtures/local'), { recursive: true });
		const manifest = rootPackage();
		manifest.dependencies.unsafe = 'file:fixtures/local';
		await writeJson(join(root, 'package.json'), manifest);
		assertFails(await verify(root), /must target a declared workspace/);
	}));
	await t.test('workspace junction escape', async () => {
		const outside = await mkdtemp(join(tmpdir(), 'modutex-install-policy-outside-'));
		try {
			await writeJson(join(outside, 'package.json'), workspacePackage('escaped-workspace'));
			await withFixture(async (root) => {
				await symlink(outside, join(root, 'packages/escape'), 'junction');
				const manifest = { ...rootPackage(), workspaces: ['packages/workspace', 'packages/escape'] };
				await writeJson(join(root, 'package.json'), manifest);
				const lock = packageLock();
				lock.packages[''].workspaces = manifest.workspaces;
				lock.packages['packages/escape'] = { name: 'escaped-workspace', version: '1.0.0' };
				await writeJson(join(root, 'package-lock.json'), lock);
				assertFails(await verify(root), /packages\/escape\/package\.json: workspace resolves outside repository/);
			});
		} finally { await rm(outside, { recursive: true, force: true }); }
	});
});

test('rejects foreign registry URLs and missing integrity in the lockfile', async (t) => {
	for (const [name, mutate, pattern] of [
		['foreign URL', (l) => { l.packages['node_modules/esbuild'].resolved = 'https://packages.example/esbuild.tgz'; }, /registry package must use https:\/\/registry\.npmjs\.org\//],
		['missing integrity', (l) => { delete l.packages['node_modules/esbuild'].integrity; }, /registry package lacks valid SHA-512 integrity/]
	]) {
		await t.test(name, () => withFixture(async (root) => {
			const lock = packageLock(); mutate(lock);
			await writeJson(join(root, 'package-lock.json'), lock);
			assertFails(await verify(root), pattern);
		}));
	}
});

test('accepts bundled entries only when a verified registry parent covers their bytes', async (t) => {
	await t.test('verified parent', () => withFixture(async (root) => {
		const lock = packageLock();
		lock.packages['node_modules/esbuild/node_modules/bundled-helper'] = { version: '1.0.0', inBundle: true };
		await writeJson(join(root, 'package-lock.json'), lock);
		const result = await verify(root);
		assert.equal(result.ok, true, result.errors.join('\n'));
	}));
	await t.test('missing parent evidence', () => withFixture(async (root) => {
		const lock = packageLock();
		lock.packages['node_modules/missing-parent/node_modules/bundled-helper'] = { version: '1.0.0', inBundle: true };
		await writeJson(join(root, 'package-lock.json'), lock);
		assertFails(await verify(root), /bundled package lacks a registry parent with valid integrity/);
	}));
});

test('rejects manifest and lockfile dependency drift', () => withFixture(async (root) => {
	const manifest = rootPackage();
	manifest.devDependencies.esbuild = '0.28.2';
	manifest.allowScripts = { 'esbuild@0.28.1': true };
	await writeJson(join(root, 'package.json'), manifest);
	assertFails(await verify(root), /package-lock\.json: devDependencies differs for package\.json/);
}));

test('reconciles every lockfile install script with an exact allowScripts entry', async (t) => {
	for (const [name, mutate, pattern] of [
		['unreviewed script', (m) => { m.allowScripts = {}; }, /install script is not reviewed.*esbuild@0\.28\.1/],
		['stale policy entry', (m) => { m.allowScripts['unused@1.0.0'] = false; }, /does not match a lockfile install script: unused@1\.0\.0/],
		['unpinned policy identity', (m) => { m.allowScripts.esbuild = true; }, /allowScripts entry must pin package@version: esbuild/]
	]) {
		await t.test(name, () => withFixture(async (root) => {
			const manifest = rootPackage(); mutate(manifest);
			await writeJson(join(root, 'package.json'), manifest);
			assertFails(await verify(root), pattern);
		}));
	}
});
