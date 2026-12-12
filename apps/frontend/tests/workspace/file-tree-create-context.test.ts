import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createSvelteClientHarness, toPosixPath } from '../helpers/svelte-client-harness.ts';

const fileTreePath = toPosixPath(new URL('../../src/components/FileTree.svelte', import.meta.url));
const harness = await createSvelteClientHarness<{ FileTreeHarness: unknown }>({
	prefix: 'file-tree-create-context-',
	bundleName: 'file-tree-client.mjs',
	files: {
		'FileTreeHarness.svelte': `<script lang="ts">
	import FileTree from ${JSON.stringify(fileTreePath)};
	let { onCreate }: { onCreate: (parentPath?: string) => void } = $props();
</script>
<FileTree entries={[{ path: 'chapters/intro.tex', kind: 'file' }]} selected="chapters/intro.tex" disabled={false} onOpen={() => {}} onNewWorkspaceFile={onCreate} locale="en" />
`
	},
	entrySource: ({ filePath }) => `import { mount, unmount, flushSync, tick } from 'svelte';
import FileTreeHarness from ${JSON.stringify(filePath('FileTreeHarness.svelte'))};
export { mount, unmount, flushSync, tick, FileTreeHarness };
`
});
const { dom, client } = harness;
after(() => harness.dispose());

test('folder context action passes the workspace-relative parent path to file creation', async () => {
	const target = dom.window.document.getElementById('app');
	assert.ok(target);
	let createdIn: string | undefined;
	const instance = client.mount(client.FileTreeHarness, { target, props: { onCreate: (path: string) => { createdIn = path; } } });
	client.flushSync();
	try {
		const folder = target.querySelector<HTMLElement>('.tree-folder > summary');
		assert.ok(folder);
		folder.dispatchEvent(new dom.window.MouseEvent('contextmenu', {
			button: 2,
			bubbles: true,
			cancelable: true,
			clientX: 24,
			clientY: 32
		}));
		await new Promise((resolve) => setTimeout(resolve, 0));
		client.flushSync();
		const menu = target.querySelector<HTMLElement>('.file-context-menu');
		assert.ok(menu);
		const createAction = Array.from(menu.querySelectorAll('button')).find((button) => button.textContent?.includes('Create file in this folder'));
		assert.ok(createAction);
		createAction.click();
		client.flushSync();
		assert.equal(createdIn, 'chapters');
		assert.equal(target.querySelector('.file-context-menu'), null, 'the context menu closes after selection');
	} finally {
		await client.unmount(instance);
	}
});
