// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSvelteClientHarness } from '../helpers/svelte-client-harness.ts';
import type { CodeDraft } from '../../src/features/code/source.ts';

const harness = await createSvelteClientHarness<{ CodePanel: unknown }>({
	prefix: 'svelte-code-panel-',
	componentUrl: new URL('../../src/features/code/CodePanel.svelte', import.meta.url),
	exportName: 'CodePanel',
	bundleName: 'code-panel-client.mjs'
});
const { dom, client } = harness;
test.after(() => harness.dispose());

test('CodePanel inserts verbatim block, rejects forbidden end delimiter, and supports edit/Escape/Ctrl+Enter', async () => {
	const target = dom!.window.document.getElementById('app')!;
	target.innerHTML = '';
	const inserted: string[] = [];
	const applied: CodeDraft[] = [];
	let closed = 0;

	const instance = client.mount(client.CodePanel, {
		target,
		props: {
			active: true,
			initialDraft: { code: 'const x = 1;', language: 'javascript' },
			sessionKey: 'session-1',
			editing: false,
			locale: 'en',
			onInsert: (src: string) => inserted.push(src),
			onApply: (draft: CodeDraft) => applied.push(draft),
			onClose: () => {
				closed++;
			}
		}
	});
	client.flushSync();
	await client.tick();

	try {
		const textarea = target.querySelector('#code-source-input') as HTMLTextAreaElement;
		assert.ok(textarea);
		assert.equal(textarea.value, 'const x = 1;');

		// Forbidden delimiter must show alert and not call onInsert
		textarea.value = 'bad \\end{verbatim} code';
		textarea.dispatchEvent(new dom!.window.Event('input', { bubbles: true }));
		client.flushSync();

		const confirmBtn = target.querySelector('.btn-confirm') as HTMLButtonElement;
		confirmBtn.click();
		client.flushSync();
		assert.equal(inserted.length, 0);
		assert.match(target.querySelector('[role="alert"]')?.textContent ?? '', /\\end\{verbatim\}/);

		// Valid code with Ctrl+Enter inserts lstlisting source
		textarea.value = 'print("ok")';
		textarea.dispatchEvent(new dom!.window.Event('input', { bubbles: true }));
		client.flushSync();
		textarea.dispatchEvent(
			new dom!.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })
		);
		client.flushSync();
		assert.equal(inserted.length, 1);
		assert.match(inserted[0]!, /\\begin\{lstlisting\}/);
		assert.match(inserted[0]!, /print\("ok"\)/);

		// Escape triggers onClose
		textarea.dispatchEvent(
			new dom!.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
		);
		client.flushSync();
		assert.equal(closed, 1);
	} finally {
		await client.unmount(instance);
	}
});
