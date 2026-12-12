import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { consumeFrontendBuildEvidence } from '../../../scripts/licensing/verify-frontend-origin.mjs';
import { digest, inventoryFrontend } from '../../../scripts/licensing/frontend-artifacts.mjs';
import { withTempDir, writeEntryWithMap } from './helpers.mjs';

async function withOriginFixture(options, fn) {
	const { evidence = true, mapContent } = options ?? {};
	return withTempDir('modutex-build-evidence-', async (root) => {
		const dist = path.join(root, 'apps/frontend/dist-tauri');
		const sourcePath = 'node_modules/example/NOTICE.txt';
		const source = 'Example license text\n';
		const code = 'export default "Example license text";\n';
		const frontend = { dependencies: { svelte: '3.0.0' }, devDependencies: { vite: '1.0.0', '@sveltejs/vite-plugin-svelte': '2.0.0' } };
		const packages = [
			{ role: 'vite', name: 'vite', version: '1.0.0', pinField: 'devDependencies.vite', dependencies: { rollup: '4.0.0' } },
			{ role: 'bundler', name: 'rollup', version: '4.0.0', pinField: null },
			{ role: 'svelte-plugin', name: '@sveltejs/vite-plugin-svelte', version: '2.0.0', pinField: 'devDependencies.@sveltejs/vite-plugin-svelte' },
			{ role: 'svelte', name: 'svelte', version: '3.0.0', pinField: 'dependencies.svelte' }
		];
		await Promise.all([
			mkdir(dist, { recursive: true }),
			mkdir(path.join(root, 'docs/licensing'), { recursive: true }),
			mkdir(path.join(root, 'docs/retired'), { recursive: true }),
			mkdir(path.join(root, 'node_modules/example'), { recursive: true }),
			mkdir(path.join(root, 'apps/frontend'), { recursive: true })
		]);
		const frontendBytes = Buffer.from(JSON.stringify(frontend));
		const lock = { lockfileVersion: 3, packages: {} };
		for (const item of packages) {
			const pkgPath = path.join(root, 'node_modules', item.name, 'package.json');
			await mkdir(path.dirname(pkgPath), { recursive: true });
			await writeFile(pkgPath, JSON.stringify({ name: item.name, version: item.version, ...(item.dependencies ? { dependencies: item.dependencies } : {}) }));
			lock.packages[`node_modules/${item.name}`] = { name: item.name, version: item.version };
		}
		const lockBytes = Buffer.from(JSON.stringify(lock));
		await Promise.all([
			writeFile(path.join(root, sourcePath), source),
			writeFile(path.join(root, 'node_modules/example/package.json'), JSON.stringify({ name: 'example', version: '1.2.3', license: 'MIT' })),
			writeFile(path.join(root, 'node_modules/example/LICENSE'), 'MIT terms\n'),
			writeFile(path.join(root, 'docs/retired/NOTICE.txt'), 'Not shipped\n'),
			writeFile(path.join(root, 'docs/licensing/frontend-origin.json'), JSON.stringify({ bundledDocuments: { files: ['docs/retired/NOTICE.txt'] } })),
			writeFile(path.join(root, 'apps/frontend/package.json'), frontendBytes),
			writeFile(path.join(root, 'package-lock.json'), lockBytes),
			writeEntryWithMap(dist, 'index.js', code, ['../../../node_modules/example/NOTICE.txt?raw'], [mapContent ?? source])
		]);
		const compilers = await Promise.all(packages.map(async (item) => {
			const packagePath = `node_modules/${item.name}/package.json`;
			return {
				kind: 'npm', role: item.role, name: item.name, version: item.version,
				packagePath, packageSha256: digest(await readFile(path.join(root, packagePath))),
				pinPath: item.pinField ? 'apps/frontend/package.json' : null, pinField: item.pinField,
				pinSha256: item.pinField ? digest(frontendBytes) : null,
				lockPath: 'package-lock.json', lockKey: path.posix.dirname(packagePath), lockSha256: digest(lockBytes)
			};
		}));
		const evidencePath = path.join(dist, 'frontend-build-evidence.json');
		if (evidence) {
			await writeFile(evidencePath, JSON.stringify({
				schemaVersion: 1, compilers,
				outputs: [{
					path: 'index.js', kind: 'chunk', sha256: digest(Buffer.from(code)),
					modules: [{ id: `${sourcePath}?raw`, sourcePath, sourceSha256: digest(Buffer.from(source)), codeSha256: digest(Buffer.from(code)), renderedLength: code.length, raw: true, style: false, wasm: false, virtual: false }]
				}]
			}));
		}
		const readEv = async () => JSON.parse(await readFile(evidencePath, 'utf8'));
		const writeEv = (ev) => writeFile(evidencePath, JSON.stringify(ev));
		const inv = () => inventoryFrontend(root, 'apps/frontend/dist-tauri');
		return fn({ root, dist, sourcePath, code, source, readEv, writeEv, inv });
	});
}

function graphModule(id, sourcePath, source, code, flags = {}) {
	return {
		id, sourcePath,
		sourceSha256: sourcePath === null ? null : digest(Buffer.from(source)),
		codeSha256: code === null ? null : digest(Buffer.from(code)),
		renderedLength: null, raw: false, style: false, wasm: false,
		virtual: sourcePath === null && id.startsWith('\0'),
		...flags
	};
}

for (const [title, opts, mutate, expectedKinds] of [
	['missing build evidence remains a finding', { evidence: false }, () => {}, ['frontend-build-evidence-missing']],
	['changed input source invalidates evidence and preserves the source-content finding', {}, ({ root, sourcePath }) => writeFile(path.join(root, sourcePath), 'Altered license text\n'), ['frontend-build-evidence-invalid', 'source-content-unverified']],
	['changed output bytes invalidate the recorded output hash', {}, ({ dist }) => writeFile(path.join(dist, 'index.js'), 'export default "tampered";\n'), ['frontend-build-evidence-invalid']],
	['stale compiler source invalidates evidence', {}, ({ root }) => appendFile(path.join(root, 'node_modules/vite/package.json'), ' '), ['frontend-build-evidence-invalid']],
	['stale npm lock invalidates evidence', {}, async ({ root }) => { const p = path.join(root, 'package-lock.json'); const lock = JSON.parse(await readFile(p, 'utf8')); lock.unrelatedChange = true; await writeFile(p, JSON.stringify(lock)); }, ['frontend-build-evidence-invalid']]
]) {
	test(title, async () => {
		await withOriginFixture(opts, async (f) => {
			await mutate(f);
			const artifacts = await f.inv();
			assert.equal((await consumeFrontendBuildEvidence(f.root, artifacts)).verified, false);
			for (const kind of expectedKinds) assert.ok(artifacts.unresolved.some((i) => i.kind === kind), kind);
		});
	});
}

test('only graph-traced raw documents ship; retired manifest entries are excluded', async () => {
	await withOriginFixture({}, async ({ root, sourcePath, inv }) => {
		const artifacts = await inv();
		assert.equal((await consumeFrontendBuildEvidence(root, artifacts)).verified, true);
		assert.deepEqual(artifacts.bundledDocuments.map((i) => i.path), [sourcePath]);
		assert.ok(!artifacts.bundledDocuments.some((i) => i.path.includes('retired')));
	});
});

test('source-content mismatch resolves only with a verified generated transform for that output', async () => {
	await withOriginFixture({ mapContent: 'transformed map content\n' }, async ({ root, sourcePath, inv }) => {
		const artifacts = await inv();
		assert.ok(artifacts.unresolved.some((i) => i.kind === 'source-content-unverified'));
		assert.equal((await consumeFrontendBuildEvidence(root, artifacts)).verified, true);
		assert.ok(!artifacts.unresolved.some((i) => i.kind === 'source-content-unverified'));
		assert.ok(artifacts.resolved.some((i) => i.finding.kind === 'source-content-unverified' && i.finding.source === sourcePath && i.evidence.kind === 'verified-generated-transform'));
	});
});

test('Rolldown facade evidence fills an otherwise empty no-map script graph', async () => {
	await withOriginFixture({}, async ({ root, dist, readEv, writeEv, inv }) => {
		const sourcePath = 'node_modules/example/facade.js', text = 'export default 1;\n';
		await writeFile(path.join(root, sourcePath), text);
		await mkdir(path.join(dist, 'assets'), { recursive: true });
		await writeFile(path.join(dist, 'assets/facade.js'), text);
		const ev = await readEv();
		ev.outputs.push({ path: 'assets/facade.js', kind: 'chunk', sha256: digest(Buffer.from(text)), modules: [graphModule(sourcePath, sourcePath, text, text)], facadeModuleId: sourcePath });
		await writeEv(ev);

		const artifacts = await inv();
		assert.ok(artifacts.unresolved.some((i) => i.kind === 'script-without-source-map' && i.path === 'apps/frontend/dist-tauri/assets/facade.js'));
		assert.equal((await consumeFrontendBuildEvidence(root, artifacts)).verified, true);
		assert.ok(!artifacts.unresolved.some((i) => i.kind === 'script-without-source-map' && i.path === 'apps/frontend/dist-tauri/assets/facade.js'));
		assert.ok(artifacts.resolved.some((i) => i.finding.path === 'apps/frontend/dist-tauri/assets/facade.js' && i.evidence.kind === 'verified-script-module-graph'));

		ev.outputs.at(-1).facadeModuleId = 'node_modules/example/NOTICE.txt';
		await writeEv(ev);
		const stale = await inv();
		assert.equal((await consumeFrontendBuildEvidence(root, stale)).verified, false);
		assert.ok(stale.unresolved.some((i) => i.kind === 'frontend-build-evidence-invalid'));
	});
});

test('compiler virtual modules require captured transformed code to resolve no-map scripts', async () => {
	await withOriginFixture({}, async ({ root, dist, readEv, writeEv, inv }) => {
		const output = '/* compiler runtime chunk */\n';
		await mkdir(path.join(dist, 'assets'), { recursive: true });
		await writeFile(path.join(dist, 'assets/runtime.js'), output);
		const ev = await readEv();
		const runtime = graphModule('\0rolldown/runtime.js', null, null, 'function __runtime() { return 1; }\n', { renderedLength: 154 });
		ev.outputs.push({ path: 'assets/runtime.js', kind: 'chunk', sha256: digest(Buffer.from(output)), modules: [runtime] });
		await writeEv(ev);

		const artifacts = await inv();
		assert.equal((await consumeFrontendBuildEvidence(root, artifacts)).verified, true);
		assert.ok(!artifacts.unresolved.some((i) => i.kind === 'script-without-source-map' && i.path === 'apps/frontend/dist-tauri/assets/runtime.js'));

		runtime.codeSha256 = null;
		await writeEv(ev);
		const missing = await inv();
		assert.equal((await consumeFrontendBuildEvidence(root, missing)).verified, true);
		assert.ok(missing.unresolved.some((i) => i.kind === 'frontend-build-transform-unverified' && i.id === '\0rolldown/runtime.js'));
		assert.ok(missing.unresolved.some((i) => i.kind === 'script-without-source-map' && i.path === 'apps/frontend/dist-tauri/assets/runtime.js'));
	});
});

test('Vite URL resources resolve only through compiler graph and exact emitted-byte evidence', async () => {
	await withOriginFixture({}, async ({ root, dist, readEv, writeEv, inv }) => {
		const sourcePath = 'node_modules/pdfjs-dist/build/pdf.worker.mjs';
		const source = Buffer.from('/* @licstart PDF.js license @licend */\nworker();\n');
		const output = 'export default "./assets/pdf.worker-test.mjs";\n';
		const emittedPath = 'apps/frontend/dist-tauri/assets/pdf.worker-test.mjs';
		await mkdir(path.dirname(path.join(root, sourcePath)), { recursive: true });
		await mkdir(path.join(dist, 'assets'), { recursive: true });
		await Promise.all([
			writeFile(path.join(root, 'node_modules/pdfjs-dist/package.json'), JSON.stringify({ name: 'pdfjs-dist', version: '6.2.108', license: 'Apache-2.0' })),
			writeFile(path.join(root, 'node_modules/pdfjs-dist/LICENSE'), 'Apache license terms\n'),
			writeFile(path.join(root, sourcePath), source),
			writeEntryWithMap(dist, 'index.js', output, ['../../../' + sourcePath + '?url'], ['export default "__VITE_ASSET__worker__";\n']),
			writeFile(path.join(root, emittedPath), source)
		]);
		const ev = await readEv();
		const script = ev.outputs.find((i) => i.path === 'index.js');
		script.sha256 = digest(Buffer.from(output));
		script.modules = [graphModule(`${sourcePath}?url`, sourcePath, source.toString('utf8'), output)];
		ev.outputs.push({ path: 'assets/pdf.worker-test.mjs', kind: 'asset', sha256: digest(source), modules: [], sourceFile: { path: sourcePath, sha256: digest(source) } });
		await writeEv(ev);

		const pdfWorker = { emittedPath, installedSourcePath: sourcePath, package: 'pdfjs-dist', version: '6.2.108', declaredLicense: 'Apache-2.0', sha256: digest(source), installedSha256: digest(source), bytes: source.length, byteMatch: true, licenseNoticeHeaderPresent: true };
		const artifacts = await inv();
		assert.ok(artifacts.unresolved.some((i) => i.kind === 'url-resource-unverified' && i.source === sourcePath));
		assert.equal((await consumeFrontendBuildEvidence(root, artifacts, { pdfWorker })).verified, true);
		assert.ok(!artifacts.unresolved.some((i) => i.kind === 'url-resource-unverified' && i.source === sourcePath));
		assert.ok(artifacts.resolved.some((i) => i.finding.kind === 'url-resource-unverified' && i.evidence.kind === 'verified-url-resource-byte-trace' && i.evidence.resourcePath === emittedPath));

		const unmatched = await inv();
		await consumeFrontendBuildEvidence(root, unmatched, { pdfWorker: { ...pdfWorker, byteMatch: false } });
		assert.ok(unmatched.unresolved.some((i) => i.kind === 'url-resource-unverified' && i.source === sourcePath));

		await writeFile(path.join(root, emittedPath), 'tampered worker bytes');
		const tampered = await inv();
		assert.equal((await consumeFrontendBuildEvidence(root, tampered, { pdfWorker })).verified, false);
		assert.ok(tampered.unresolved.some((i) => i.kind === 'frontend-build-evidence-invalid'));
	});
});

test('verified CSS module graph does not require a nonexistent CSS source map', async () => {
	await withOriginFixture({}, async ({ root, dist, readEv, writeEv, inv }) => {
		const sourcePath = 'node_modules/example/style.css', source = '.example { color: red; }\n', output = '.example{color:red}';
		await writeFile(path.join(root, sourcePath), source);
		await writeFile(path.join(dist, 'style.css'), output);
		const ev = await readEv();
		ev.outputs.push({ path: 'style.css', kind: 'css', sha256: digest(Buffer.from(output)), modules: [graphModule(sourcePath, sourcePath, source, '', { style: true })] });
		await writeEv(ev);

		const artifacts = await inv();
		assert(artifacts.unresolved.some((i) => i.path === 'apps/frontend/dist-tauri/style.css'));
		assert.equal((await consumeFrontendBuildEvidence(root, artifacts)).verified, true);
		assert(!artifacts.unresolved.some((i) => i.path === 'apps/frontend/dist-tauri/style.css'));
		await writeFile(path.join(dist, 'style.css'), output + 'body{display:none}');
		assert.equal((await consumeFrontendBuildEvidence(root, await inv())).verified, false);
	});
});
