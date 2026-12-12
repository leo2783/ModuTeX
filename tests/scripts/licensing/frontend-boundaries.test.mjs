import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectFrontendBoundaries } from '../../../scripts/licensing/frontend-boundaries.mjs';
import { ensureWrite, withTempDir } from './helpers.mjs';

const TINY_PNG_BUFFER = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
	'base64'
);

async function withBoundaryTree(files, fn) {
	return withTempDir('boundary-test-', async (root) => {
		await Promise.all([
			mkdir(path.join(root, 'apps/frontend/src'), { recursive: true }),
			mkdir(path.join(root, 'packages/document-core/src'), { recursive: true }),
			mkdir(path.join(root, 'packages/frontend-contracts/src'), { recursive: true }),
			mkdir(path.join(root, 'docs/licensing'), { recursive: true })
		]);
		await Promise.all([
			writeFile(path.join(root, 'apps/frontend/tsconfig.json'), JSON.stringify({
				compilerOptions: {
					target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', baseUrl: '.',
					paths: { '@doc/*': ['../../packages/frontend-contracts/src/*'], '@contract/*': ['../../packages/frontend-contracts/src/*'] }
				}
			})),
			writeFile(path.join(root, 'docs/licensing/frontend-origin.json'), JSON.stringify({ bundledDocuments: { files: [] }, generated: [] })),
			writeFile(path.join(root, 'apps/frontend/vite.config.ts'), 'export default { plugins: [] };\n')
		]);
		for (const [rel, content] of Object.entries(files)) {
			await ensureWrite(path.join(root, rel), content);
		}
		return fn(root);
	});
}

test('CSS scanner preserves escaped and quoted URLs while ignoring comments and strings', async () => {
	await withBoundaryTree({
		'apps/frontend/src/ab.png': TINY_PNG_BUFFER,
		'apps/frontend/src/styles.css': '/* url(missing-comment.png) */\n.a { content: "url(missing-string.png)"; background: url(\\61 b.png); }\n.b { background: URL("ab.png"); }\n.c { background: url( ab.png ); }\n'
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		assert.deepEqual(result.references.filter((i) => i.path.endsWith('styles.css')).map((i) => i.specifier), ['ab.png', 'ab.png', 'ab.png']);
		assert.deepEqual(result.findings, []);
	});
});

test('frontend boundary inspector: accepted local TS, Svelte, and template dynamic imports produce zero findings', async () => {
	await withBoundaryTree({
		'packages/frontend-contracts/src/model.ts': 'export interface Doc { id: string; }\n',
		'packages/frontend-contracts/src/api.ts': 'export const version = "1.0.0";\n',
		'apps/frontend/src/utils.ts': 'export function helper() { return true; }\n',
		'apps/frontend/src/main.ts': `import { helper } from './utils';\nimport type { Doc } from '@contract/model';\nimport { version } from '@contract/api';\nexport async function run() { const mod = await import('./utils'); return { helper, version, mod }; }\n`,
		'apps/frontend/src/Component.svelte': `<script lang="ts">\n  import { helper } from './utils';\n  const promise = import('./utils');\n</script>\n{#await import('./utils')}<p>Loading...</p>{:then res}<p>Ready</p>{/await}\n<style>@import './theme.css'; .box { background: url('./bg.png'); }</style>\n`,
		'apps/frontend/src/theme.css': '.theme { color: red; }\n',
		'apps/frontend/src/bg.png': TINY_PNG_BUFFER
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		assert.equal(result.verdict, 'static-boundary-evidence-only');
		assert.deepEqual(result.findings, []);
	});
});

for (const [title, files, kind, expected] of [
	[
		'frontend boundary inspector: finds reference-outside-new-frontend for legacy imports and re-exports',
		{
			'legacy/src/old.ts': 'export const oldVal = 42;\nexport const oldHelper = () => "legacy";\n',
			'apps/frontend/src/bad-legacy.ts': `import { oldVal } from '../../../legacy/src/old';\nexport { oldVal };\n`,
			'apps/frontend/src/reexport-legacy.ts': `export { oldHelper } from '../../../legacy/src/old';\n`
		},
		'reference-outside-new-frontend',
		[['apps/frontend/src/bad-legacy.ts', 'legacy/src/old.ts'], ['apps/frontend/src/reexport-legacy.ts', 'legacy/src/old.ts']]
	],
	[
		'frontend boundary inspector: detects negative Svelte template dynamic import into legacy and re-export into legacy',
		{
			'legacy/src/legacy-module.ts': 'export const legacyData = "forbidden";\n',
			'apps/frontend/src/NegativeAwait.svelte': `<script lang="ts">export { legacyData } from '../../../legacy/src/legacy-module';</script>\n{#await import('../../../legacy/src/legacy-module')}<p>Loading...</p>{:then mod}<p>{mod.legacyData}</p>{/await}\n`
		},
		'reference-outside-new-frontend',
		[['apps/frontend/src/NegativeAwait.svelte', 'legacy/src/legacy-module.ts'], ['apps/frontend/src/NegativeAwait.svelte', 'legacy/src/legacy-module.ts']]
	],
	[
		'frontend boundary inspector: detects legacy reference via tsconfig paths alias',
		{
			'legacy/src/compat.ts': 'export const compat = true;\n',
			'apps/frontend/tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', baseUrl: '.', paths: { '@legacy/*': ['../../legacy/src/*'] } } }),
			'apps/frontend/src/alias-test.ts': `import { compat } from '@legacy/compat';\nexport { compat };\n`
		},
		'reference-outside-new-frontend',
		[['apps/frontend/src/alias-test.ts', 'legacy/src/compat.ts']]
	],
	[
		'frontend boundary inspector: detects legacy type-only import as reference-outside-new-frontend',
		{
			'legacy/src/types.ts': 'export interface LegacyType { x: number; }\n',
			'apps/frontend/src/type-ref.ts': `export type Foo = import('../../../legacy/src/types').LegacyType;\n`
		},
		'reference-outside-new-frontend',
		[['apps/frontend/src/type-ref.ts', 'legacy/src/types.ts']]
	],
	[
		'frontend boundary inspector: detects computed module references in TS and Svelte',
		{
			'apps/frontend/src/dynamic-computed.ts': `const modName = './utils';\nexport const loader = import(modName);\n`,
			'apps/frontend/src/svelte-computed.svelte': `<script>const name = './utils'; const p = import(name);</script>\n`
		},
		'computed-module-reference',
		[['apps/frontend/src/dynamic-computed.ts', 'dynamic-import'], ['apps/frontend/src/svelte-computed.svelte', 'dynamic-import']]
	],
	[
		'frontend boundary inspector: handles raw license declared data vs unlisted or non-raw import',
		{
			'docs/licenses/MIT.txt': 'MIT License Text\n',
			'docs/licenses/UNLISTED.txt': 'Other License Text\n',
			'docs/licensing/frontend-origin.json': JSON.stringify({ bundledDocuments: { files: ['docs/licenses/MIT.txt'] }, generated: [] }),
			'apps/frontend/src/valid-raw.ts': `import mitLicense from '../../../docs/licenses/MIT.txt?raw';\nexport default mitLicense;\n`,
			'apps/frontend/src/invalid-non-raw.ts': `import mitLicense from '../../../docs/licenses/MIT.txt';\nexport default mitLicense;\n`,
			'apps/frontend/src/invalid-unlisted.ts': `import unlisted from '../../../docs/licenses/UNLISTED.txt?raw';\nexport default unlisted;\n`
		},
		'reference-outside-new-frontend',
		[['apps/frontend/src/invalid-non-raw.ts', 'docs/licenses/MIT.txt'], ['apps/frontend/src/invalid-unlisted.ts', 'docs/licenses/UNLISTED.txt']]
	],
	[
		'frontend boundary inspector: flags vite-alias-review-required when alias is defined in vite.config.ts',
		{
			'apps/frontend/vite.config.ts': `import { defineConfig } from 'vite';\nexport default defineConfig({ resolve: { alias: { '@custom': '/some/custom/path' } } });\n`
		},
		'vite-alias-review-required',
		[['apps/frontend/vite.config.ts', 'Resolve plugin/config aliases independently before clearance']]
	],
	[
		'frontend boundary inspector: rejects dynamic new URL with import.meta.url as computed module reference',
		{
			'apps/frontend/src/dynamic-url.ts': `const dynamicPath = './worker.js';\nnew URL(dynamicPath, import.meta.url);\n`,
			'apps/frontend/src/DynamicUrl.svelte': `<script>const dynamicPath = './worker.js'; new URL(dynamicPath, import.meta.url);</script>\n`
		},
		'computed-module-reference',
		[['apps/frontend/src/dynamic-url.ts', 'asset-url'], ['apps/frontend/src/DynamicUrl.svelte', 'asset-url']]
	],
	[
		'frontend boundary inspector: rejects forbidden paths in new URL with import.meta.url',
		{
			'legacy/src/forbidden.js': 'export const forbidden = true;\n',
			'apps/frontend/src/forbidden-url.ts': `new URL('../../../legacy/src/forbidden.js', import.meta.url);\n`,
			'apps/frontend/src/ForbiddenUrl.svelte': `<script>new URL('../../../legacy/src/forbidden.js', import.meta.url);</script>\n`
		},
		'reference-outside-new-frontend',
		[['apps/frontend/src/forbidden-url.ts', 'legacy/src/forbidden.js'], ['apps/frontend/src/ForbiddenUrl.svelte', 'legacy/src/forbidden.js']]
	]
]) {
	test(title, async () => {
		await withBoundaryTree(files, async (root) => {
			const result = await inspectFrontendBoundaries(root);
			const matched = result.findings.filter((f) => f.kind === kind);
			assert.equal(matched.length, expected.length);
			for (const [p, detail] of expected) {
				assert.ok(matched.some((f) => f.path === p && f.detail === detail));
			}
		});
	});
}

test('frontend boundary inspector: detects source symlinks using actual filesystem symlink or directory junction', async () => {
	await withBoundaryTree({ 'apps/frontend/src/sub/target.ts': 'export const x = 1;\n' }, async (root) => {
		const targetDir = path.join(root, 'apps/frontend/src/sub');
		const linkPath = path.join(root, 'apps/frontend/src/link-entry');
		try { await symlink('sub/target.ts', linkPath, 'file'); } catch { await symlink(targetDir, linkPath, 'junction'); }
		const result = await inspectFrontendBoundaries(root);
		const linkFinding = result.findings.find((f) => f.kind === 'source-symlink');
		assert.ok(linkFinding);
		assert.equal(linkFinding.path, 'apps/frontend/src/link-entry');
		assert.equal(linkFinding.detail, 'Source links require explicit review');
	});
});

test('frontend boundary inspector: detects malformed Svelte with source-parse-error', async () => {
	await withBoundaryTree({ 'apps/frontend/src/broken.svelte': `<script>\n  let a = \n</script>\n<div unclosed>` }, async (root) => {
		const parseError = (await inspectFrontendBoundaries(root)).findings.find((f) => f.kind === 'source-parse-error');
		assert.ok(parseError);
		assert.equal(parseError.path, 'apps/frontend/src/broken.svelte');
	});
});

test('frontend boundary inspector: detects unresolved and external module references', async () => {
	await withBoundaryTree({
		'apps/frontend/src/ext.ts': `import 'https://example.com/cdn.js';\nimport '/absolute/root/import.js';\nimport 'completely-non-existent-pkg-xyz-987';\n`
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		const ext = result.findings.filter((f) => f.kind === 'external-module-reference');
		const unres = result.findings.filter((f) => f.kind === 'unresolved-module-reference');
		assert.equal(ext.length, 2);
		assert.ok(ext.some((f) => f.detail === 'https://example.com/cdn.js'));
		assert.ok(ext.some((f) => f.detail === '/absolute/root/import.js'));
		assert.equal(unres.length, 1);
		assert.equal(unres[0].detail, 'completely-non-existent-pkg-xyz-987');
	});
});

test('frontend boundary inspector: flags unresolved-glob-expansion for Vite import.meta.glob in TS and Svelte', async () => {
	await withBoundaryTree({
		'apps/frontend/src/utils.ts': 'export const answer = 42;\n',
		'apps/frontend/src/glob-caller.ts': `import { answer } from './utils';\nexport const modules = import.meta.glob('./features/*.ts');\nexport { answer };\n`,
		'apps/frontend/src/GlobComponent.svelte': `<script lang="ts">import { answer } from './utils'; const svelteModules = import.meta.glob('./components/*.svelte');</script>\n<p>{answer}</p>{#each Object.keys(import.meta.glob('./sub/*.ts')) as p}<span>{p}</span>{/each}\n`
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		const globs = result.findings.filter((f) => f.kind === 'unresolved-glob-expansion');
		assert.equal(globs.length, 3);
		assert.ok(globs.some((f) => f.path === 'apps/frontend/src/glob-caller.ts' && f.detail === './features/*.ts'));
		assert.ok(globs.some((f) => f.path === 'apps/frontend/src/GlobComponent.svelte' && f.detail === './components/*.svelte'));
		assert.ok(globs.some((f) => f.path === 'apps/frontend/src/GlobComponent.svelte' && f.detail === './sub/*.ts'));
		assert.ok(result.references.some((r) => r.path === 'apps/frontend/src/glob-caller.ts' && r.specifier === './utils'));
		assert.ok(result.references.some((r) => r.path === 'apps/frontend/src/GlobComponent.svelte' && r.specifier === './utils'));
	});
});

test('frontend boundary inspector: ignores comments, strings, and property lookalikes for import.meta.glob', async () => {
	await withBoundaryTree({
		'apps/frontend/src/utils.ts': 'export const answer = 42;\n',
		'apps/frontend/src/negative-controls.ts': `import { answer } from './utils';\n// import.meta.glob('./forbidden/*.ts')\n/* import.meta.glob('./legacy/*.ts') */\nconst dummyString = "import.meta.glob('./fake/*.ts')";\nconst fakeObject = { 'import.meta.glob': true, glob: (p: string) => p }; fakeObject.glob('./fake/*.ts');\nconst customMeta = { import: { meta: { glob: (p: string) => p } } }; customMeta.import.meta.glob('./nested/*.ts');\nexport { answer, dummyString }; const u = import.meta.url; export { u };\n`,
		'apps/frontend/src/NegativeComponent.svelte': `<script lang="ts">import { answer } from './utils';\n// import.meta.glob('./script-comment/*.ts')\nconst str = 'import.meta.glob("./fake/*.svelte")'; const metaUrl = import.meta.url;</script>\n<!-- import.meta.glob('./template-comment/*.svelte') -->\n<div>{str} - {answer} - {metaUrl}</div>\n`
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		assert.deepEqual(result.findings, []);
	});
});

test('frontend boundary inspector treats only statically import.meta-rooted URLs as build assets and ignores runtime URLs', async () => {
	await withBoundaryTree({
		'apps/frontend/src/worker.js': 'export default 1;\n',
		'apps/frontend/src/urls.ts': `const runtimePath = '/workspace/file.tex'; new URL(runtimePath); new URL('./worker.js', window.location.href); new URL('./worker.js', import.meta.url);\n`,
		'apps/frontend/src/Urls.svelte': `<script>const runtimePath = '/workspace/file.tex'; new URL(runtimePath); new URL('./worker.js', location.href); new URL('./worker.js', import.meta.url);</script>\n`
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		assert.deepEqual(result.references.filter((i) => i.kind === 'asset-url').map((i) => i.specifier), ['./worker.js', './worker.js']);
		assert.deepEqual(result.findings, []);
	});
});

test('frontend boundary inspector resolves bare relative asset URLs from import.meta.url', async () => {
	const assetName = 'modutex_document_core_bg.wasm';
	const sourcePath = 'apps/frontend/src/features/document-core/generated/modutex_document_core.js';
	await withBoundaryTree({
		[`apps/frontend/src/features/document-core/generated/${assetName}`]: 'wasm fixture',
		[sourcePath]: `const wasm = new URL("${assetName}", import.meta.url);\n`
	}, async (root) => {
		const result = await inspectFrontendBoundaries(root);
		assert.deepEqual(result.references.filter((i) => i.path === sourcePath), [{ path: sourcePath, specifier: assetName, kind: 'asset-url' }]);
		assert.deepEqual(result.findings, []);
	});
});
