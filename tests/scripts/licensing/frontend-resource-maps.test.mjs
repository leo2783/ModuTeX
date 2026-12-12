import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inventoryFrontend } from '../../../scripts/licensing/frontend-artifacts.mjs';
import { digest, withTempDir, writeEntryWithMap } from './helpers.mjs';

async function withResourceTree(fn) {
	return withTempDir('resource-maps-root-', async (root) => {
		const dist = path.join(root, 'apps/frontend/dist-tauri');
		await Promise.all([
			mkdir(path.join(dist, 'assets'), { recursive: true }),
			mkdir(path.join(root, 'node_modules/test-pkg'), { recursive: true }),
			mkdir(path.join(root, 'packages/document-core/src'), { recursive: true })
		]);
		await writeFile(path.join(root, 'node_modules/test-pkg/package.json'), JSON.stringify({ name: 'test-pkg', version: '1.0.0', license: 'MIT' }), 'utf8');
		await writeFile(path.join(root, 'node_modules/test-pkg/LICENSE'), 'MIT License\n', 'utf8');
		return fn({ root, dist });
	});
}

async function setupResource(root, dist, { emittedFiles, sourceName, sourceBytes, wrapper, script }) {
	for (const [name, bytes] of Object.entries(emittedFiles)) {
		await writeFile(path.join(dist, 'assets', name), bytes);
	}
	await writeFile(path.join(root, 'packages/document-core/src', sourceName), sourceBytes);
	await writeEntryWithMap(dist, 'entry.js', script, [`../../../packages/document-core/src/${sourceName}?url`], [wrapper]);
	return inventoryFrontend(root);
}

for (const [title, name, bytesStr, script, wrapper] of [
	[
		'valid worker URL records matching bytes and awaits compiler evidence before closure',
		'worker.js', 'worker-thread-byte-content-123',
		'const workerUrl = "/assets/worker.js";\nexport default workerUrl;\n',
		'export default "__VITE_ASSET__worker123__";'
	],
	[
		'resourceTrace deduplicates equivalent normalized URL spellings resolving to the same emitted file',
		'logo.png', 'dedup-logo-content-bytes',
		'const u1 = "/assets/logo.png";\nconst u2 = "./assets/logo.png";\nconst u3 = "assets/logo.png";\nexport const logo = u1;\n',
		'export default "__VITE_ASSET__logo123__";'
	]
]) {
	test(title, async () => {
		await withResourceTree(async ({ root, dist }) => {
			const assetBytes = Buffer.from(bytesStr);
			const sourceName = name === 'worker.js' ? 'worker.ts' : name;
			const result = await setupResource(root, dist, {
				emittedFiles: { [name]: assetBytes }, sourceName, sourceBytes: assetBytes, wrapper, script
			});
			assert.equal(result.verdict, 'inventory-only-not-license-clearance');
			const mapped = result.sources.find((s) => s.path === `packages/document-core/src/${sourceName}`);
			assert.ok(mapped?.generatedResources?.length === 1);
			const res = mapped.generatedResources[0];
			assert.equal(res.kind, 'vite-url-module');
			assert.equal(res.emitted, `apps/frontend/dist-tauri/assets/${name}`);
			assert.equal(res.resourceSha256, digest(assetBytes));
			assert.equal(res.wrapperSha256, digest(Buffer.from(wrapper)));
			assert.ok(result.unresolved.some((u) => u.kind === 'url-resource-unverified'));
		});
	});
}

for (const [title, spec] of [
	[
		'resource bytes mismatch leaves url-resource-unverified',
		{
			emittedFiles: { 'res.png': Buffer.from('corrupted-or-different-emitted-bytes') },
			sourceName: 'res.png', sourceBytes: Buffer.from('expected-source-bytes'),
			wrapper: 'export default "__VITE_ASSET__res123__";', script: 'const url = "/assets/res.png";\n',
			expectNoGenerated: true
		}
	],
	[
		'absent script reference to emitted asset leaves url-resource-unverified',
		{
			emittedFiles: { 'orphan.png': Buffer.from('orphan-asset-bytes') },
			sourceName: 'orphan.png', sourceBytes: Buffer.from('orphan-asset-bytes'),
			wrapper: 'export default "__VITE_ASSET__orphan123__";', script: 'const unrelated = "hello world";\n'
		}
	],
	[
		'escaped URL, query string, backslash or external protocol in script leaves url-resource-unverified',
		{
			emittedFiles: { 'secure.png': Buffer.from('security-asset-bytes') },
			sourceName: 'secure.png', sourceBytes: Buffer.from('security-asset-bytes'),
			wrapper: 'export default "__VITE_ASSET__secure123__";',
			script: 'const u1="https://external-cdn.com/assets/secure.png";const u2="//cdn.com/assets/secure.png";const u3="/assets/secure.png?v=123";const u4="/assets/secure.png#hash";const u5="..\\\\..\\\\outside.png";\n'
		}
	],
	[
		'unrecognized Vite wrapper export string format leaves url-resource-unverified',
		{
			emittedFiles: { 'item.png': Buffer.from('unrecognized-wrapper-bytes') },
			sourceName: 'item.png', sourceBytes: Buffer.from('unrecognized-wrapper-bytes'),
			wrapper: 'export const itemUrl = "/assets/item.png";', script: 'const u = "/assets/item.png";\n'
		}
	],
	[
		'resourceTrace leaves ambiguous different real emitted files with identical bytes as unverified',
		{
			emittedFiles: { 'theme-light.png': Buffer.from('identical-bytes-in-two-distinct-files'), 'theme-dark.png': Buffer.from('identical-bytes-in-two-distinct-files') },
			sourceName: 'theme.png', sourceBytes: Buffer.from('identical-bytes-in-two-distinct-files'),
			wrapper: 'export default "__VITE_ASSET__theme123__";',
			script: 'const u1 = "/assets/theme-light.png";\nconst u2 = "/assets/theme-dark.png";\nexport const theme = u1;\n',
			expectNoGenerated: true
		}
	]
]) {
	test(title, async () => {
		await withResourceTree(async ({ root, dist }) => {
			const result = await setupResource(root, dist, spec);
			const target = `packages/document-core/src/${spec.sourceName}`;
			assert.ok(result.unresolved.find((u) => u.kind === 'url-resource-unverified' && u.source === target));
			if (spec.expectNoGenerated) {
				assert.equal(result.sources.find((s) => s.path === target)?.generatedResources, undefined);
			}
		});
	});
}
