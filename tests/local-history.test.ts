import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalHistory } from '../src/main/history/localHistory';
import { HistoryService } from '../src/main/history/historyService';
import { Session } from '../src/main/session/session';
import type { SessionClient } from '../src/main/session/sessionClient';
import { SessionHistory } from '../src/main/session/sessionHistory';
import type { SessionInteraction } from '../src/main/session/sessionInteraction';
import {
	historyLimits,
	type HistoryContent,
	type HistoryToken,
	type HistoryVersion
} from '../src/shared/history';
import type { NidoEvent } from '../src/shared/types';

const content = (text: string): HistoryContent => ({
	text,
	endOfLine: text.endsWith('\n'),
	fileformat: 'unix'
});

async function fixture(context: TestContext): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-time-machine-')));
	context.after(() =>
		rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
	);
	return root;
}

test('a final history flush takes a fresh snapshot after an in-flight capture', async (context) => {
	const root = await fixture(context);
	const path = join(root, 'notes.txt');
	await writeFile(path, 'saved text\n');
	const session = await Session.create(root, () => {});
	const store = new LocalHistory(join(root, 'history'));
	const service = new HistoryService(store);
	const sampled = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const record = store.record.bind(store);
	store.record = async (file, value, kind) => {
		if (kind === 'draft' && value.text === 'background draft\n') {
			sampled.resolve();
			await release.promise;
		}
		return record(file, value, kind);
	};
	try {
		await session.openFile('notes.txt');
		await session.client.request('nvim_buf_set_lines', [0, 0, -1, false, ['background draft']]);
		const background = service.capture(session);
		try {
			assert.equal(
				await Promise.race([
					sampled.promise.then(() => true),
					background.then(() => false)
				]),
				true
			);
			await session.client.request('nvim_buf_set_lines', [0, 0, -1, false, ['final draft']]);
			const flushed = service.flush(session);
			release.resolve();
			await flushed;
		} finally {
			release.resolve();
			await background;
		}
		const versions = await store.list(path);
		assert.equal((await store.version(path, versions[0].id)).text, 'final draft\n');
	} finally {
		await session.stop();
	}
});

test('a final history flush drains more than one batch of edited files', async (context) => {
	const root = await fixture(context);
	const session = await Session.create(root, () => {});
	const store = new LocalHistory(join(root, 'history'));
	const service = new HistoryService(store);
	try {
		await session.client.request('nvim_exec_lua', [
			`for i = 1, 9 do
				local buffer = vim.api.nvim_create_buf(true, false)
				vim.api.nvim_buf_set_name(buffer, vim.fn.getcwd() .. '/note-' .. i .. '.txt')
				vim.api.nvim_buf_set_lines(buffer, 0, -1, false, {'draft ' .. i})
				vim.api.nvim_set_current_buf(buffer)
			end`,
			[]
		]);
		await service.flush(session);
		for (let index = 1; index <= 9; index++) {
			const path = join(root, `note-${index}.txt`);
			const [draft] = await store.list(path);
			assert.equal(draft?.kind, 'draft', path);
			assert.equal((await store.version(path, draft.id)).text, `draft ${index}\n`);
		}
	} finally {
		await session.stop();
	}
});

test('local history serializes concurrent revisions, avoids duplicate writes and survives restart', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, '日本語 notes.txt');
	const store = new LocalHistory(directory);
	const versions = await Promise.all(
		['one\n', 'two\n', 'three\n'].map((text) => store.record(file, content(text), 'draft'))
	);
	assert.equal((await store.list(file)).length, 3);
	const historyPath = join(directory, (await readdir(directory))[0]);
	const before = await stat(historyPath);
	assert.equal((await store.record(file, content('three\n'), 'draft')).id, versions[2].id);
	assert.equal((await stat(historyPath)).mtimeMs, before.mtimeMs);
	const restarted = new LocalHistory(directory);
	assert.deepEqual(
		(await restarted.list(file)).map((version) => version.id),
		versions.toReversed().map((version) => version.id)
	);
	assert.equal((await restarted.version(file, versions[0].id)).text, 'one\n');
	assert.equal('text' in (await restarted.list(file))[0], false);
});

test('recorded history lists contain only committed retained metadata in transaction order', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, 'notes.txt');
	const store = new LocalHistory(directory, {
		versions: 2,
		// Reserve the escaped path separately so the same revisions fit under long temp roots.
		historyBytes: 1700 + Buffer.byteLength(JSON.stringify(file)),
		totalBytes: 10000,
		files: 200
	});
	const lists = await Promise.all(
		['first\n', 'second\n', 'third\n'].map((text) =>
			store.recordAndList(file, content(text), 'draft')
		)
	);
	assert.deepEqual(
		lists.map((list) => list.length),
		[1, 2, 2]
	);
	assert.equal(lists[1][1].id, lists[0][0].id);
	assert.equal(lists[2][1].id, lists[1][0].id);
	assert.ok(lists.flat().every((version) => !('text' in version)));
	assert.deepEqual(await new LocalHistory(directory).list(file), lists[2]);

	// Escaped content exceeds the byte budget before the revision count limit.
	const retained = await store.recordAndList(file, content('\u0001'.repeat(240)), 'draft');
	assert.equal(retained.length, 1);
	assert.deepEqual(await new LocalHistory(directory).list(file), retained);
});

test('history lists read existing revisions once and still detect external changes and corruption', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, 'notes.txt');
	const store = new LocalHistory(directory);
	const value = { ...content('current\n'), path: file, buffer: 1, tick: 1, modified: false };
	await store.record(file, content('previous\n'), 'saved');
	await store.record(file, value, 'saved');
	const historyPath = join(directory, (await readdir(directory))[0]);
	const before = await stat(historyPath);
	const service = new HistoryService(store);
	const session = { historyCurrent: async () => value } as unknown as Session;
	let parsed = 0;
	const parse = JSON.parse;
	const mocked = context.mock.method(JSON, 'parse', (...args: Parameters<typeof JSON.parse>) => {
		parsed++;
		return parse(...args);
	});
	const listed = await service.list(session);
	mocked.mock.restore();
	assert.equal(parsed, 0, 'history this store just wrote must be reused without parsing');
	assert.equal(listed.versions.length, 2);
	assert.equal((await stat(historyPath)).mtimeMs, before.mtimeMs);
	assert.ok(listed.versions.every((version) => !('text' in version)));

	const external = await new LocalHistory(directory).record(
		file,
		content('external revision\n'),
		'saved'
	);
	assert.ok((await service.list(session)).versions.some((version) => version.id === external.id));
	const valid = await readFile(historyPath, 'utf8');
	await writeFile(historyPath, '{interrupted');
	await assert.rejects(service.list(session), SyntaxError);
	assert.equal(await readFile(historyPath, 'utf8'), '{interrupted');
	await writeFile(historyPath, valid);
	assert.equal((await service.list(session)).versions.length, 4);
});

test('repeated captures reuse validated history and re-encode only the new revision', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, 'large.txt');
	const store = new LocalHistory(directory);
	const base = 'x'.repeat(200_000);
	for (let i = 0; i < 10; i++) await store.record(file, content(`${i}${base}`), 'draft');
	let parsed = 0;
	let encodedBytes = 0;
	const parse = JSON.parse;
	const stringify = JSON.stringify;
	try {
		JSON.parse = (...args: Parameters<typeof JSON.parse>) => {
			parsed++;
			return parse(...args);
		};
		JSON.stringify = (value, replacer, space) => {
			const result = stringify(value, replacer as never, space);
			if (typeof result === 'string') encodedBytes += result.length;
			return result;
		};
		for (let i = 0; i < 5; i++) await store.record(file, content(`edit ${i}${base}`), 'draft');
	} finally {
		JSON.parse = parse;
		JSON.stringify = stringify;
	}
	assert.equal(parsed, 0, 'captures must not re-read history this store wrote');
	assert.ok(encodedBytes < 6 * base.length, `encoded ${encodedBytes} characters for 5 captures`);

	// Another writer changes the file: the next capture must see its revision.
	const external = await new LocalHistory(directory).record(file, content('external\n'), 'saved');
	await store.record(file, content('after\n'), 'draft');
	const ids = (await store.list(file)).map(({ id }) => id);
	assert.ok(ids.includes(external.id));
	assert.equal(ids.length, 17);
	assert.deepEqual(await new LocalHistory(directory).list(file), await store.list(file));
});

test('a failed history list write preserves committed revisions and permits retry', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, 'notes.txt');
	const store = new LocalHistory(directory);
	const original = await store.record(file, content('original\n'), 'saved');
	const historyPath = join(directory, (await readdir(directory))[0]);
	const before = await readFile(historyPath, 'utf8');
	const value = { ...content('edited\n'), path: file, buffer: 1, tick: 2, modified: true };
	const service = new HistoryService(store);
	const session = { historyCurrent: async () => value } as unknown as Session;
	const internal = store as unknown as {
		write: (...args: unknown[]) => Promise<void>;
	};
	const originalWrite = internal.write.bind(store);
	internal.write = async () => {
		throw new Error('simulated write failure');
	};
	await assert.rejects(service.list(session), /simulated write failure/);
	assert.equal(await readFile(historyPath, 'utf8'), before);
	internal.write = originalWrite;
	const retried = await service.list(session);
	assert.equal(retried.versions.length, 2);
	assert.equal(retried.versions[1].id, original.id);
	assert.equal((await store.version(file, retried.versions[0].id)).text, value.text);
});

test('history retention bounds per-file revisions and total disk usage without touching unrelated files', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const limits = { versions: 3, historyBytes: 1800, totalBytes: 2400, files: 2 };
	const store = new LocalHistory(directory, limits);
	const first = join(root, 'first.txt');
	for (let i = 0; i < 8; i++)
		await store.record(first, content(`${i}${'x'.repeat(250)}\n`), 'draft');
	assert.ok((await store.list(first)).length <= 3);
	await writeFile(join(directory, 'keep.txt'), 'unrelated');
	await store.record(join(root, 'second.txt'), content('second\n'), 'saved');
	await store.record(join(root, 'third.txt'), content('third\n'), 'saved');
	const files = (await readdir(directory)).filter((name) => name.endsWith('.json'));
	assert.ok(files.length <= limits.files);
	const sizes = await Promise.all(
		files.map(async (name) => (await stat(join(directory, name))).size)
	);
	assert.ok(sizes.every((size) => size <= limits.historyBytes));
	assert.ok(sizes.reduce((sum, size) => sum + size, 0) <= limits.totalBytes);
	assert.equal(await readFile(join(directory, 'keep.txt'), 'utf8'), 'unrelated');
	assert.equal((await store.list(join(root, 'third.txt'))).length, 1);
	assert.equal((await store.list(first)).length, 0);
});

test('history retention skips files another Nido process already pruned', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const limits = { versions: 3, historyBytes: 1800, totalBytes: 2400, files: 2 };
	// Two Nido processes share one history folder, and each indexes it once.
	const other = new LocalHistory(directory, limits);
	await other.record(join(root, 'first.txt'), content('first\n'), 'saved');
	await other.record(join(root, 'second.txt'), content('second\n'), 'saved');
	const store = new LocalHistory(directory, limits);
	assert.equal(await store.has(join(root, 'first.txt')), true);
	// The other process prunes the oldest file, which this one still has in its index.
	await other.record(join(root, 'third.txt'), content('third\n'), 'saved');
	assert.equal(await other.has(join(root, 'first.txt')), false);
	for (const name of ['fourth.txt', 'fifth.txt']) {
		await store.record(join(root, name), content(`${name}\n`), 'saved');
		assert.equal((await store.list(join(root, name))).length, 1);
	}
});

test('history retention budgets escaped JSON and UTF-8 exactly and preserves history on overflow', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, '日本語 "notes".txt');
	const original = new LocalHistory(directory);
	const first = await original.record(file, content('日本語\\\t\r\n'), 'saved');
	const historyPath = join(directory, (await readdir(directory))[0]);
	const saved = await readFile(historyPath, 'utf8');
	const bytes = Buffer.byteLength(saved);
	const exact = new LocalHistory(directory, {
		versions: 20,
		historyBytes: bytes,
		totalBytes: bytes,
		files: 200
	});
	const second = await exact.record(file, content('日本語\\\t\r\n'), 'draft');
	assert.equal(second.id, first.id, 'an identical revision fits the exact byte limit');
	const replacement = await exact.record(file, content('別の語\\\t\r\n'), 'draft');
	assert.equal((await stat(historyPath)).size, bytes);
	assert.deepEqual(
		(await exact.list(file)).map(({ id }) => id),
		[replacement.id]
	);
	assert.equal((await exact.version(file, replacement.id)).text, '別の語\\\t\r\n');
	const before = await readFile(historyPath, 'utf8');
	await assert.rejects(
		exact.record(file, content('\u0001'.repeat(bytes)), 'draft'),
		/storage is full/
	);
	assert.equal(await readFile(historyPath, 'utf8'), before);
	assert.deepEqual(await new LocalHistory(directory).list(file), await exact.list(file));
});

test('history retention serializes large revisions once while discarding the oldest versions', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const file = join(root, 'large.txt');
	const store = new LocalHistory(directory, { ...historyLimits, historyBytes: 8 * 1024 * 1024 });
	const versions: HistoryVersion[] = [];
	for (let i = 0; i < 8; i++) {
		versions.push(await store.record(file, content(`${i}${'x'.repeat(800_000)}`), 'draft'));
	}
	const stringify = JSON.stringify;
	let serializedBytes = 0;
	let latest: HistoryVersion;
	const started = performance.now();
	try {
		JSON.stringify = (value, replacer, space) => {
			const result = stringify(value, replacer as never, space);
			if (typeof result === 'string') serializedBytes += Buffer.byteLength(result);
			return result;
		};
		latest = await store.record(file, content('\u0001'.repeat(800_000)), 'draft');
	} finally {
		JSON.stringify = stringify;
	}
	context.diagnostic(JSON.stringify({ serializedBytes, recordMs: performance.now() - started }));
	if (!process.env.NIDO_PERFORMANCE_BASELINE) {
		assert.ok(
			serializedBytes < 12 * 1024 * 1024,
			`encoded ${serializedBytes} bytes for an 8 MiB history`
		);
	}
	const remaining = await store.list(file);
	assert.deepEqual(
		remaining.map(({ id }) => id),
		[
			latest.id,
			...versions
				.slice(-4)
				.reverse()
				.map(({ id }) => id)
		]
	);
	assert.equal((await store.version(file, latest.id)).text, '\u0001'.repeat(800_000));
	const historyPath = join(directory, (await readdir(directory))[0]);
	assert.ok((await stat(historyPath)).size <= 8 * 1024 * 1024);
	assert.deepEqual(await new LocalHistory(directory).list(file), remaining);
});

test('damaged history is reported and preserved instead of overwritten', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const store = new LocalHistory(directory);
	const file = join(root, 'notes.txt');
	await store.record(file, content('original\n'), 'saved');
	const historyPath = join(directory, (await readdir(directory))[0]);
	await writeFile(historyPath, '{interrupted');
	await assert.rejects(store.record(file, content('new\n'), 'draft'), SyntaxError);
	assert.equal(await readFile(historyPath, 'utf8'), '{interrupted');
});

for (const original of ['', '\n']) {
	test(`Time Machine restores ${JSON.stringify(original)} without changing its final newline`, async (context) => {
		const root = await fixture(context);
		const file = join(root, 'ending.txt');
		await writeFile(file, original);
		const session = await Session.create(root, () => {});
		const service = new HistoryService(new LocalHistory(join(root, 'history')));
		try {
			await session.openFile('ending.txt');
			const initial = await session.historyCurrent();
			assert.equal(initial.text, original);
			assert.equal(initial.endOfLine, original.endsWith('\n'));
			assert.deepEqual(
				await session.historySnapshots([
					[
						initial.buffer,
						initial.tick,
						initial.fileformat,
						initial.endOfLine,
						initial.path
					]
				]),
				[]
			);
			const version = (await service.list(session)).versions[0];
			await session.input('gg0Cchanged<Esc>');
			await session.inputMode();
			const preview = await service.preview(session, file, version.id);
			assert.equal(preview.identical, false);
			await service.restore(session, file, version.id, preview.token);
			assert.equal((await session.historyCurrent()).text, original);
			assert.equal(await readFile(file, 'utf8'), original);
			await session.input('u');
			await session.inputMode();
			assert.equal(await session.client.request('nvim_get_current_line', []), 'changed');
			await session.input('<C-r>');
			await session.inputMode();
			await session.save();
			assert.equal(await readFile(file, 'utf8'), original);
		} finally {
			await session.stop();
		}
	});
}

test('saving a restored Time Machine version preserves its missing final newline', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'no-newline.txt');
	await writeFile(file, 'without final newline');
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		await session.openFile('no-newline.txt');
		const original = await service.list(session);
		await session.input('ccupdated<Esc>');
		await session.inputMode();
		await session.save();
		const updated = await readFile(file, 'utf8');

		const preview = await service.preview(session, original.path, original.versions[0].id);
		await service.restore(session, original.path, original.versions[0].id, preview.token);
		await session.save();
		assert.equal(await readFile(file, 'utf8'), 'without final newline');

		await session.input('u');
		await session.inputMode();
		await session.save();
		assert.equal(await readFile(file, 'utf8'), updated);

		await session.input('<C-r>');
		await session.inputMode();
		await session.save();
		assert.equal(await readFile(file, 'utf8'), 'without final newline');
	} finally {
		await session.stop();
	}
});

test('undo and redo of a Time Machine restoration preserve each version’s line endings', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'notes.txt');
	const original = 'first\r\nsecond\r\n';
	const earlier = 'earlier\ntext\n';
	await writeFile(file, original);
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		const version = await service.store.record(file, content(earlier), 'saved');
		await session.openFile('notes.txt');
		const preview = await service.preview(session, file, version.id);
		await service.restore(session, file, version.id, preview.token);
		await session.save();
		assert.equal(await readFile(file, 'utf8'), earlier);

		await session.input('u');
		await session.inputMode();
		await session.save();
		assert.equal(await readFile(file, 'utf8'), original);

		await session.input('<C-r>');
		await session.inputMode();
		await session.save();
		assert.equal(await readFile(file, 'utf8'), earlier);
	} finally {
		await session.stop();
	}
});

for (const [original, earlier] of [
	['original\n', ''],
	['original', 'earlier\n']
]) {
	test(`Time Machine undo and redo preserve the final newline with fixendofline off (${JSON.stringify(original)})`, async (context) => {
		const root = await fixture(context);
		const file = join(root, 'notes.txt');
		await writeFile(file, original);
		const session = await Session.create(root, () => {});
		const service = new HistoryService(new LocalHistory(join(root, 'history')));
		try {
			const version = await service.store.record(file, content(earlier), 'saved');
			await session.openFile('notes.txt');
			await session.setLineEnding('LF');
			const preview = await service.preview(session, file, version.id);
			await service.restore(session, file, version.id, preview.token);
			await session.save();
			assert.equal(await readFile(file, 'utf8'), earlier);

			await session.input('u');
			await session.save();
			assert.equal(await readFile(file, 'utf8'), original);

			await session.input('<C-r>');
			await session.save();
			assert.equal(await readFile(file, 'utf8'), earlier);
		} finally {
			await session.stop();
		}
	});
}

test('an empty file preview token permits restoring a nonempty version', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'empty.txt');
	await writeFile(file, '');
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		const previous = await service.store.record(file, content('previous\n'), 'saved');
		await session.openFile('empty.txt');
		await service.list(session);
		const preview = await service.preview(session, file, previous.id);
		await service.restore(session, file, previous.id, preview.token);
		assert.equal((await session.historyCurrent()).text, 'previous\n');
		assert.equal(await readFile(file, 'utf8'), '');
	} finally {
		await session.stop();
	}
});

for (const [original, target] of [
	['', '\n'],
	['\n', '']
]) {
	test(`Time Machine distinguishes ${JSON.stringify(original)} from ${JSON.stringify(target)} during restoration`, async (context) => {
		const root = await fixture(context);
		const file = join(root, 'blank.txt');
		await writeFile(file, original);
		const session = await Session.create(root, () => {});
		const service = new HistoryService(new LocalHistory(join(root, 'history')));
		try {
			const previous = await service.store.record(file, content(target), 'saved');
			await session.openFile('blank.txt');
			await service.list(session);
			const preview = await service.preview(session, file, previous.id);
			assert.equal(preview.identical, false);
			await service.restore(session, file, previous.id, preview.token);
			const restored = await session.historyCurrent();
			assert.equal(restored.text, target);
			assert.equal(restored.endOfLine, target.endsWith('\n'));
			assert.equal(
				(await service.store.version(file, (await service.list(session)).versions[0].id))
					.text,
				target
			);
			await session.save();
			assert.equal(await readFile(file, 'utf8'), target);
		} finally {
			await session.stop();
		}
	});
}

test('deleting all lines records a truly empty draft that restores to zero bytes', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'deleted.txt');
	await writeFile(file, 'original\n');
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		await session.openFile('deleted.txt');
		await session.input('ggdG');
		await session.inputMode();
		assert.equal((await session.historyCurrent()).text, '');
		const version = (await service.list(session)).versions[0];
		await session.input('ichanged<Esc>');
		await session.inputMode();
		const preview = await service.preview(session, file, version.id);
		await service.restore(session, file, version.id, preview.token);
		await session.save();
		assert.equal(await readFile(file, 'utf8'), '');
	} finally {
		await session.stop();
	}
});

test('undoing an empty-file restoration preserves the original newline when saving', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'undo-empty.txt');
	await writeFile(file, 'original\n');
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		const empty = await service.store.record(file, content(''), 'saved');
		await session.openFile('undo-empty.txt');
		await service.list(session);
		const preview = await service.preview(session, file, empty.id);
		await service.restore(session, file, empty.id, preview.token);
		await session.input('u');
		await session.inputMode();
		await session.save();
		assert.equal(await readFile(file, 'utf8'), 'original\n');
		await session.input('<C-r>');
		await session.inputMode();
		await session.save();
		assert.equal(await readFile(file, 'utf8'), '');
	} finally {
		await session.stop();
	}
});

test('unsaved drafts survive a new Neovim session and restore without writing the file, with native undo', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'notes.txt');
	await writeFile(file, 'original\nsecond\n');
	let session = await Session.create(root, () => {});
	const directory = join(root, 'history');
	let service = new HistoryService(new LocalHistory(directory));
	try {
		await session.openFile('notes.txt');
		await session.input('gg0Cunsaved draft<Esc>');
		await session.inputMode();
		await service.capture(session);
		const history = await service.list(session);
		const draft = history.versions.find((version) => version.kind === 'draft')!;
		assert.ok(draft);
		assert.equal(
			history.versions.some((version) => version.kind === 'saved'),
			true
		);
		await session.stop();
		session = await Session.create(root, () => {});
		await session.openFile('notes.txt');
		service = new HistoryService(new LocalHistory(directory));
		const afterRestart = await service.list(session);
		assert.equal(
			afterRestart.versions.some((version) => version.id === draft.id),
			true
		);
		const preview = await service.preview(session, file, draft.id);
		assert.match(preview.diff, /-unsaved draft/);
		await service.restore(session, file, draft.id, preview.token);
		assert.equal(await session.client.request('nvim_get_current_line', []), 'unsaved draft');
		assert.equal(await session.bufferModified(session.state.current), true);
		assert.equal(await readFile(file, 'utf8'), 'original\nsecond\n');
		await session.input('u');
		await session.inputMode();
		assert.equal(await session.client.request('nvim_get_current_line', []), 'original');
	} finally {
		await session.stop();
	}
});

test('a draft larger than the former limit can be recovered after restarting', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'large.txt');
	const original = `original\n${`${'x'.repeat(1024)}\n`.repeat(1100)}`;
	await writeFile(file, original);
	const directory = join(root, 'history');
	let session = await Session.create(root, () => {});
	let service = new HistoryService(new LocalHistory(directory));
	try {
		await session.openFile('large.txt');
		await session.input('gg0iDRAFT <Esc>');
		await session.inputMode();
		await service.capture(session);
		const draft = (await service.store.list(file)).find((version) => version.kind === 'draft')!;
		assert.ok(draft);
		assert.ok(draft.bytes > 1024 * 1024);
		await session.stop();
		session = await Session.create(root, () => {});
		service = new HistoryService(new LocalHistory(directory));
		await session.openFile('large.txt');
		const preview = await service.preview(session, file, draft.id);
		await service.restore(session, file, draft.id, preview.token);
		const restored = (await session.historyCurrent()).text;
		assert.equal(restored, `DRAFT ${original}`);
		assert.equal(await readFile(file, 'utf8'), original);
	} finally {
		await session.stop();
	}
});

test('restoration rejects stale text, changed line endings and read-only buffers', async (context) => {
	const root = await fixture(context);
	await writeFile(join(root, 'notes.txt'), 'original\n');
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	const lua = (code: string): Promise<unknown> =>
		session.client.request('nvim_exec_lua', [code, []]);
	try {
		await session.openFile('notes.txt');
		const { path, versions } = await service.list(session);
		await session.input('Cfirst draft<Esc>');
		await session.inputMode();
		const preview = await service.preview(session, path, versions[0].id);
		await session.input('0Cnewer draft<Esc>');
		await session.inputMode();
		await assert.rejects(
			service.restore(session, path, versions[0].id, preview.token),
			/file changed/
		);
		const next = await service.preview(session, path, versions[0].id);
		const tick = await lua('return vim.api.nvim_buf_get_changedtick(0)');
		await lua("vim.bo.fileformat = 'dos'");
		assert.equal(await lua('return vim.api.nvim_buf_get_changedtick(0)'), tick);
		await assert.rejects(
			service.restore(session, path, versions[0].id, next.token),
			/file changed/
		);
		await lua('vim.bo.readonly = true');
		const readonly = await service.preview(session, path, versions[0].id);
		await assert.rejects(
			service.restore(session, path, versions[0].id, readonly.token),
			/read-only/
		);
		assert.equal(await session.client.request('nvim_get_current_line', []), 'newer draft');
		assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'original\n');
	} finally {
		await session.stop();
	}
});

test('the first dirty snapshot preserves the disk baseline line endings independently of current edits', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'notes.txt');
	await writeFile(file, 'original\r\nsecond\r\n');
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		await session.openFile('notes.txt');
		await session.input('gg0Cdraft<Esc>');
		await session.inputMode();
		await session.client.request('nvim_exec_lua', ["vim.bo.fileformat = 'unix'", []]);
		await service.capture(session);
		const { path, versions } = await service.list(session);
		const baseline = await service.store.version(
			path,
			versions.find((v) => v.kind === 'saved')!.id
		);
		assert.equal(baseline.text, 'original\nsecond\n');
		assert.equal(baseline.fileformat, 'dos');
		assert.equal((await service.store.version(path, versions[0].id)).fileformat, 'unix');
	} finally {
		await session.stop();
	}
});

test('the disk baseline of a file with mixed line endings restores to the same bytes', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'mixed.txt');
	const original = 'first\r\nsecond\nthird\r\n';
	await writeFile(file, original);
	const session = await Session.create(root, () => {});
	const service = new HistoryService(new LocalHistory(join(root, 'history')));
	try {
		await session.openFile('mixed.txt');
		await session.client.request('nvim_buf_set_lines', [0, 1, 2, false, ['draft']]);
		const { path, versions } = await service.list(session);
		const saved = versions.find((version) => version.kind === 'saved')!;
		// Neovim reads CRLF only when every line ends in it; this buffer keeps its CRs.
		const baseline = await service.store.version(path, saved.id);
		assert.equal(baseline.fileformat, 'unix');
		assert.equal(baseline.text, original);
		const preview = await service.preview(session, path, saved.id);
		assert.deepEqual(
			preview.diff.split('\n').filter((line) => /^[-+]/.test(line)),
			['-second', '+draft']
		);
		await service.restore(session, path, saved.id, preview.token);
		await session.save();
		assert.equal(await readFile(file, 'utf8'), original);
	} finally {
		await session.stop();
	}
});

test('history write failures before restoration keep the buffer intact and failures afterward report partial success', async (context) => {
	const root = await fixture(context);
	const file = join(root, 'notes.txt');
	await writeFile(file, 'original\n');
	class FailingHistory extends LocalHistory {
		fail: 'all' | 'restored' | undefined;
		override record(
			path: string,
			value: HistoryContent,
			kind: HistoryVersion['kind']
		): Promise<HistoryVersion> {
			if (this.fail === 'all' || (this.fail === 'restored' && kind === 'restored'))
				return Promise.reject(new Error('Disk full'));
			return super.record(path, value, kind);
		}
	}
	const store = new FailingHistory(join(root, 'history'));
	const service = new HistoryService(store);
	const session = await Session.create(root, () => {});
	try {
		await session.openFile('notes.txt');
		const { path, versions } = await service.list(session);
		await session.input('gg0Ckeep my draft<Esc>');
		await session.inputMode();
		const preview = await service.preview(session, path, versions[0].id);
		store.fail = 'all';
		await assert.rejects(
			service.restore(session, path, versions[0].id, preview.token),
			/Disk full/
		);
		assert.equal(await session.client.request('nvim_get_current_line', []), 'keep my draft');
		store.fail = 'restored';
		assert.equal(await service.restore(session, path, versions[0].id, preview.token), false);
		assert.equal(await session.client.request('nvim_get_current_line', []), 'original');
		const kept = (await store.list(path))[0];
		assert.equal((await store.version(path, kept.id)).text, 'keep my draft\n');
		assert.equal(await readFile(file, 'utf8'), 'original\n');
	} finally {
		await session.stop();
	}
});

test('Time Machine captures renamed drafts even when the text is unchanged', async (context) => {
	const root = await fixture(context);
	const session = await Session.create(root, () => {});
	const store = new LocalHistory(join(root, 'history'));
	const service = new HistoryService(store);
	try {
		await writeFile(join(root, 'original.txt'), 'saved\n');
		await session.openFile('original.txt');
		await session.input('A draft<Esc>');
		await session.inputMode();
		await service.capture(session);
		const renamed = join(root, 'renamed.txt');
		await session.client.request('nvim_buf_set_name', [0, renamed]);
		await service.capture(session);
		const [draft] = await store.list(renamed);
		assert.equal(draft?.kind, 'draft');
		assert.equal((await store.version(renamed, draft.id)).text, 'saved draft\n');
	} finally {
		await session.stop();
	}
});

test('unchanged history transfers no text and oversized buffers stay outside the background capture', async (context) => {
	const root = await fixture(context);
	await writeFile(join(root, 'notes.txt'), 'small\n');
	await writeFile(join(root, 'binary.dat'), Buffer.from('head\0tail\n'));
	const notices: Extract<NidoEvent, { type: 'notification' }>[] = [];
	const session = await Session.create(root, (event) => {
		if (event.type === 'notification') notices.push(event);
	});
	try {
		await session.openFile('notes.txt');
		const initial = await session.historySnapshots([]);
		assert.equal(initial.length, 1);
		const tokens: HistoryToken[] = initial.map((value) => [
			value.buffer,
			value.tick,
			value.fileformat,
			value.endOfLine,
			value.path
		]);
		assert.deepEqual(await session.historySnapshots(tokens), []);
		await session.client.request('nvim_exec_lua', [
			"vim.api.nvim_buf_set_lines(0, 0, -1, false, {string.rep('x', 4194305)})",
			[]
		]);
		assert.deepEqual(await session.historySnapshots(tokens), []);
		await assert.rejects(session.historyCurrent(), /4 MiB and 100,000 lines/);
		assert.equal(
			notices.filter((notice) => notice.message.includes('exceeds the Time Machine limit'))
				.length,
			1
		);
		await session.historySnapshots(tokens);
		assert.equal(
			notices.filter((notice) => notice.message.includes('exceeds the Time Machine limit'))
				.length,
			1
		);
		await session.client.request('nvim_exec_lua', [
			"vim.api.nvim_buf_set_lines(0, 0, -1, false, {'small again'})",
			[]
		]);
		await session.historySnapshots(tokens);
		await session.client.request('nvim_exec_lua', [
			"vim.api.nvim_buf_set_lines(0, 0, -1, false, {string.rep('x', 4194305)})",
			[]
		]);
		await session.historySnapshots(tokens);
		assert.equal(
			notices.filter((notice) => notice.message.includes('exceeds the Time Machine limit'))
				.length,
			2
		);
		await session.client.request('nvim_exec_lua', [
			`local b = vim.api.nvim_create_buf(true, false)
       vim.api.nvim_buf_set_name(b, vim.fn.getcwd() .. '/second-large.txt')
       vim.api.nvim_buf_set_lines(b, 0, -1, false, {string.rep('x', 4194305)})
       vim.api.nvim_set_current_buf(b)`,
			[]
		]);
		await session.historySnapshots(tokens);
		const warnings = notices.filter((notice) =>
			notice.message.includes('exceeds the Time Machine limit')
		);
		assert.equal(warnings.length, 3);
		assert.match(warnings[2].title, /second-large\.txt/);
		await session.openFile('binary.dat');
		await assert.rejects(session.historyCurrent(), /only supports text files/);
		await session.client.request('nvim_exec_lua', [
			`for i = 1, 12 do
              local b = vim.api.nvim_create_buf(true, false)
              vim.api.nvim_buf_set_name(b, vim.fn.getcwd() .. '/draft-' .. i .. '.txt')
              vim.api.nvim_buf_set_lines(b, 0, -1, false, {'draft ' .. i})
              vim.api.nvim_set_current_buf(b)
            end`,
			[]
		]);
		const batch = await session.historySnapshots([]);
		assert.equal(batch.length, 8);
		assert.ok(
			batch[0].path.endsWith('draft-12.txt'),
			'the active draft must not wait behind restored buffers'
		);
	} finally {
		await session.stop();
	}
});

test('Time Machine compares WSL capture tokens with Linux buffer names', async () => {
	const root = '\\\\wsl.localhost\\Fedora\\home\\me';
	const client = {
		request: async (name: string, args: unknown[]) => {
			if (name === 'nvim_get_mode') return { mode: 'n', blocking: false };
			assert.deepEqual(args[1], [[[1, 2, 'unix', true, '/home/me/file.txt']]]);
			return [];
		}
	} as unknown as SessionClient;
	const history = new SessionHistory(
		{ id: 'test', name: 'me', wsl: 'Fedora', root },
		client,
		{} as SessionInteraction,
		() => false
	);
	await history.historySnapshots([[1, 2, 'unix', true, root + '\\file.txt']]);
});

test('time machine skips and rejects reply-prompt modes without issuing blocking Lua RPCs', async () => {
	for (const replyMode of ['r', 'rm', 'r?']) {
		const requests: string[] = [];
		const client = {
			request: async (name: string) => {
				requests.push(name);
				if (name === 'nvim_get_mode') {
					return { mode: replyMode, blocking: false };
				}
				throw new Error(`unexpected RPC ${name} during ${replyMode}`);
			}
		} as unknown as SessionClient;
		const interaction = {
			enqueue: <T>(operation: () => Promise<T>) => operation()
		} as unknown as SessionInteraction;
		const history = new SessionHistory(
			{ id: 'test', root: '/test', name: 'test' },
			client,
			interaction,
			() => false
		);
		assert.deepEqual(await history.historySnapshots([]), []);
		await assert.rejects(
			history.historyCurrent(),
			/Finish the current Neovim command before opening Time Machine\./
		);
		await assert.rejects(
			history.historyRestore('/test/notes.txt', '1:1', content('restored\n')),
			/Finish the current Neovim command before restoring\./
		);
		assert.deepEqual(requests, ['nvim_get_mode', 'nvim_get_mode', 'nvim_get_mode']);
	}
});

test('a failed history batch does not starve later files or prevent retries', async (context) => {
	const root = await fixture(context);
	const store = new LocalHistory(join(root, 'history'));
	const service = new HistoryService(store);
	const entries = ['bad', 'good'].map((name, buffer) => ({
		...content(name),
		buffer: buffer + 1,
		tick: 1,
		path: join(root, name),
		modified: true
	}));
	const session = {
		state: { buffers: entries.map(({ buffer }) => ({ id: buffer })) },
		historySnapshots: async (known: HistoryToken[]) =>
			entries.filter((entry) => !known.some(([id]) => id === entry.buffer)).slice(0, 1)
	} as unknown as Session;
	const record = store.record.bind(store);
	store.record = async (path, value, kind) => {
		if (path === entries[0].path) throw new Error('Cannot record first file');
		return record(path, value, kind);
	};
	await assert.rejects(service.flush(session), /Cannot record first file/);
	assert.equal((await store.list(entries[1].path)).length, 1);
	store.record = record;
	await service.flush(session);
	assert.equal((await store.list(entries[0].path)).length, 1);
});

test('capture and flush isolate a failing buffer so remaining buffers are still recorded', async (context) => {
	const root = await fixture(context);
	const directory = join(root, 'history');
	const store = new LocalHistory(directory);
	const bad = join(root, 'bad.txt');
	const good = join(root, 'good.txt');
	await store.record(bad, content('bad original\n'), 'saved');
	const historyPath = join(directory, (await readdir(directory))[0]);
	await writeFile(historyPath, '{damaged');

	let calls = 0;
	const session = {
		state: {
			buffers: [
				{ id: 1, name: 'bad.txt', path: bad, modified: true },
				{ id: 2, name: 'good.txt', path: good, modified: true }
			]
		},
		historySnapshots: async (known: HistoryToken[]) => {
			calls++;
			const seen = new Map(known.map(([id, tick]) => [id, tick]));
			return [
				{
					buffer: 1,
					tick: 2,
					path: bad,
					text: 'bad updated\n',
					fileformat: 'unix' as const,
					endOfLine: true,
					modified: true
				},
				{
					buffer: 2,
					tick: 2,
					path: good,
					text: 'good updated\n',
					fileformat: 'unix' as const,
					endOfLine: true,
					modified: true
				}
			].filter((entry) => seen.get(entry.buffer) !== entry.tick);
		}
	} as unknown as Session;

	const service = new HistoryService(store);
	await assert.rejects(service.flush(session), SyntaxError);
	assert.equal(calls, 2);
	const versions = await store.list(good);
	assert.equal(versions.length, 1);
	assert.equal((await store.version(good, versions[0].id)).text, 'good updated\n');
});
