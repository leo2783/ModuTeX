import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SourceDocument, parseSource } from '../../src/features/document-core/core.ts';
import { ParserClient, type ParserTransport } from '../../src/features/parser/client.ts';
import { ParserEngine, type ParserRequest } from '../../src/features/parser/engine.ts';

test('parser schedules the latest projection immediately after real engine patch acknowledgements', () => {
	const requests: ParserRequest[] = [];
	const engine = new ParserEngine();
	const published: number[] = [];
	let terminated = false;
	const transport: ParserTransport = {
		onmessage: null, onerror: null,
		postMessage(request) { requests.push(request); },
		terminate() { terminated = true; }
	};
	const original = SourceDocument.open(new TextEncoder().encode('Alpha'));
	const client = new ParserClient(transport, original, projection => published.push(projection.version), () => assert.fail('engine failed'));
	const acknowledge = () => {
		const request = requests.shift();
		assert.ok(request);
		transport.onmessage?.(new MessageEvent('message', { data: engine.handle(request) }));
		return request.kind;
	};
	try {
		assert.equal(acknowledge(), 'reset');
		assert.equal(acknowledge(), 'parse');
		assert.deepEqual(published, [0]);
		const firstPatch = [{ from: original.length, to: original.length, insert: ' one' }];
		const first = original.apply({ expectedVersion: original.version, patches: firstPatch }).document;
		client.update(original, first, firstPatch);
		const secondPatch = [{ from: first.length, to: first.length, insert: ' two' }];
		const second = first.apply({ expectedVersion: first.version, patches: secondPatch }).document;
		client.update(first, second, secondPatch);
		assert.equal(requests.length, 1, 'one in-flight patch, without starting parallel parse work');
		assert.equal(acknowledge(), 'patch');
		assert.equal(acknowledge(), 'patch');
		assert.equal(requests[0]?.kind, 'parse', 'no timer or extra event turn required');
		assert.equal(acknowledge(), 'parse');
		assert.deepEqual(published, [0, second.version]);
		assert.equal(requests.length, 0);
	} finally { client.dispose(); }
	assert.equal(terminated, true);
});

test('a rejected patch leaves the last accepted document and version available for parsing', () => {
	const bytes = new TextEncoder().encode('Alpha');
	for (const version of [0, 1, 255, 65536, 2 ** 32]) {
		for (const insert of ['', 'x', '𠀀', '\r\n']) {
			const documentId = 'worker-version';
			const source = SourceDocument.openAt(bytes, documentId, version);
			const engine = new ParserEngine();
			assert.equal(engine.handle({ kind: 'reset', seq: 1, documentId, version, bytes }).kind, 'ack');
			const patches = [{ from: 0, to: 0, insert }];
			const next = source.apply({ expectedVersion: version, patches }).document;
			const patch = { kind: 'patch', seq: 2, documentId, expectedVersion: version, patches } as const;
			assert.equal(engine.handle({ ...patch, version: next.version + 1 }).kind, 'error');
			const parse = (seq: number, version: number) => engine.handle({ kind: 'parse', seq, documentId, version });
			assert.deepEqual(parse(3, version), { kind: 'projection', seq: 3, projection: parseSource(source) });
			assert.equal(engine.handle({ ...patch, seq: 4, version: next.version }).kind, 'ack');
			assert.deepEqual(parse(5, next.version), { kind: 'projection', seq: 5, projection: parseSource(next) });
		}
	}
});
