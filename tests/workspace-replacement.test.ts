import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { NeovimClient } from 'neovim';
import { Session } from '../src/main/session/session';
import { SearchMatcher } from '../src/main/search/searchMatcher';
import { WorkspaceReplacement } from '../src/main/search/workspaceReplacement';
import { defaultSearchOptions } from '../src/shared/search';

async function fixture(check: (session: Session, root: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'nido-replacement-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await check(session, root);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}

test('search workers report byte columns and retain string offsets across line formats', async () => {
	const samples = [
		{ text: 'before\n日本語 🦊 needle\n', line: 2, index: 7, column: 16 },
		{ text: 'before\r\n日本語 🦊 needle\r\n', line: 2, index: 7, column: 16 },
		{ text: 'before\r\n日本語 🦊 needle\n', line: 2, index: 7, column: 16 },
		{ text: 'before\r日本語 🦊 needle\r', line: 2, index: 7, column: 16 },
		{ text: '日本語 🦊 needle', line: 1, index: 7, column: 16 },
		{ text: 'prefix\r日本語 🦊 needle\n', line: 1, index: 14, column: 23 }
	];
	for (const [query, options] of [
		['needle', defaultSearchOptions],
		['n(eed)le', { ...defaultSearchOptions, regex: true }],
		['(?=needle)', { ...defaultSearchOptions, regex: true }],
		['NEEDLE', { ...defaultSearchOptions, caseSensitive: false }],
		['needle', { ...defaultSearchOptions, wholeWord: true }]
	] as const) {
		const matcher = new SearchMatcher(query, options);
		try {
			for (const { text, ...expected } of samples) {
				const matches = await matcher.find(text);
				assert.deepEqual(
					matches.map(({ line, index, column }) => ({ line, index, column })),
					[expected]
				);
			}
		} finally {
			matcher.close();
		}
	}
});

test('selected-line replacement previews without writes, preserves BOM/CRLF and undo, and edits unopened buffers', () =>
	fixture(async (session, root) => {
		const originals = [
			'\uFEFF日本語 needle needle\r\nskip needle\r\n',
			'needle without final newline'
		];
		for (let index = 0; index < originals.length; index++)
			await writeFile(join(root, `${index}.txt`), originals[index]);
		const active = await session.client.request('nvim_exec_lua', [
			'return vim.api.nvim_get_current_buf()',
			[]
		]);
		const result = await session.searchText('needle', defaultSearchOptions);
		assert.equal(result.matches.length, 3);
		assert.equal(result.matches[0].column, 11);
		const preview = await session.previewReplacement(result.token!, '置換$1', [0, 2]);
		assert.equal(preview.count, 3);
		assert.equal(preview.files.length, 2);
		assert.match(preview.files[0].after, /置換\$1 置換\$1/);
		assert.equal(
			await session.client.request('nvim_exec_lua', [
				'return vim.api.nvim_get_current_buf()',
				[]
			]),
			active
		);
		for (let index = 0; index < originals.length; index++)
			assert.equal(await readFile(join(root, `${index}.txt`), 'utf8'), originals[index]);
		assert.deepEqual(await session.applyReplacement(preview.token), { count: 3, files: 2 });
		assert.equal(
			await session.client.request('nvim_exec_lua', [
				'return vim.api.nvim_get_current_buf()',
				[]
			]),
			active
		);
		await assert.rejects(session.applyReplacement(preview.token), /Search results changed/);
		await session.saveAll();
		assert.equal(
			await readFile(join(root, '0.txt'), 'utf8'),
			'\uFEFF日本語 置換$1 置換$1\r\nskip needle\r\n'
		);
		assert.equal(await readFile(join(root, '1.txt'), 'utf8'), '置換$1 without final newline');
		for (let index = 0; index < originals.length; index++) {
			await session.openFile(`${index}.txt`, 1, 1);
			await session.input('u');
			await session.inputMode();
			await session.save();
			assert.equal(await readFile(join(root, `${index}.txt`), 'utf8'), originals[index]);
		}
	}));

test('replacing selected lines keeps marks on other lines and undoes both edits together', () =>
	fixture(async (session, root) => {
		const original = ['needle first', 'keep this', 'keep that', 'needle last'];
		await writeFile(join(root, 'lines.txt'), original.join('\n') + '\n');
		await session.openFile('lines.txt', 2, 3);
		await session.input('ma3Gmb');
		await session.inputMode();
		const marks = (): Promise<unknown> =>
			session.client.request('nvim_exec_lua', [
				"return {vim.api.nvim_buf_get_mark(0, 'a'), vim.api.nvim_buf_get_mark(0, 'b')}",
				[]
			]);
		const before = await marks();
		const found = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(found.token!, 'changed', [0, 1]);
		await session.applyReplacement(preview.token);
		assert.deepEqual(await marks(), before);
		assert.deepEqual(await session.client.request('nvim_buf_get_lines', [0, 0, -1, false]), [
			'changed first',
			'keep this',
			'keep that',
			'changed last'
		]);
		await session.input('u');
		await session.inputMode();
		assert.deepEqual(
			await session.client.request('nvim_buf_get_lines', [0, 0, -1, false]),
			original
		);
	}));

test('replacement compares saved lines independently of the EditorConfig output format', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, '.editorconfig'), 'root = true\n[*.txt]\nend_of_line = lf\n');
		for (const name of ['open.txt', 'unopened.txt']) {
			await writeFile(join(root, name), 'before\r\nneedle\r\n');
		}
		await session.setEditorConfig(true);
		await session.openFile('open.txt');
		assert.equal(await session.client.request('nvim_eval', ['&fileformat']), 'dos');
		assert.equal(await session.modified(), false);
		const found = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(found.token!, 'changed', [0, 1]);
		assert.deepEqual(await session.applyReplacement(preview.token), { files: 2, count: 2 });
		await session.saveAll();
		for (const name of ['open.txt', 'unopened.txt']) {
			assert.equal(await readFile(join(root, name), 'utf8'), 'before\nchanged\n');
		}
	}));

test('regex captures, Unicode word boundaries, case and folder options respect Git ignores', () =>
	fixture(async (session, root) => {
		execFileSync('git', ['init', '-q', root], { windowsHide: true });
		await mkdir(join(root, 'src'));
		await mkdir(join(root, 'ignored'));
		await writeFile(join(root, '.gitignore'), 'ignored/\n');
		await writeFile(join(root, 'src', 'match.txt'), '日本語 foo12 FOO34 foo12suffix 猫foo12\n');
		await writeFile(join(root, 'other.txt'), 'foo12\n');
		await writeFile(join(root, 'ignored', 'secret.txt'), 'foo12\n');
		const options = {
			...defaultSearchOptions,
			regex: true,
			caseSensitive: false,
			wholeWord: true,
			folder: 'src'
		};
		const result = await session.searchText('(foo)(\\d+)', options);
		assert.equal(result.matches.length, 1);
		const preview = await session.previewReplacement(result.token!, '$2-$1', [0]);
		assert.equal(preview.count, 2);
		assert.match(preview.files[0].after, /12-foo 34-FOO foo12suffix 猫foo12/);
		await session.applyReplacement(preview.token);
		await session.saveAll();
		assert.equal(
			await readFile(join(root, 'src', 'match.txt'), 'utf8'),
			'日本語 12-foo 34-FOO foo12suffix 猫foo12\n'
		);
		assert.equal(
			(await session.searchText('foo12', { ...defaultSearchOptions, folder: 'ignored' }))
				.matches.length,
			0
		);
		await assert.rejects(session.searchText('[', options), /Invalid regular expression/);
		await assert.rejects(
			session.searchText('foo', { ...options, folder: '../' }),
			/inside this workspace/
		);
		const end = await session.searchText('$', { ...options, wholeWord: false });
		assert.equal(end.matches.length, 1, 'a final newline must not add a phantom row');
	}));

test('replacement edits literal bracketed file names without changing a similarly named buffer', () =>
	fixture(async (session, root) => {
		const name = 'file[1].txt';
		await writeFile(join(root, name), 'needle\n');
		await writeFile(join(root, 'file1.txt'), 'needle\n');
		await session.openFile('file1.txt');
		const result = await session.searchText('needle', defaultSearchOptions);
		const index = result.matches.findIndex((match) => match.path === name);
		assert(index >= 0);
		const preview = await session.previewReplacement(result.token!, 'changed', [index]);
		await session.applyReplacement(preview.token);
		await session.saveAll();
		assert.equal(await readFile(join(root, name), 'utf8'), 'changed\n');
		assert.equal(await readFile(join(root, 'file1.txt'), 'utf8'), 'needle\n');
	}));

test('replacement aborts if loading a target unloads a previous buffer', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'a.txt'), 'needle\n');
		await writeFile(join(root, 'b.txt'), 'needle\n');
		const result = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(result.token!, 'changed', [0, 1]);
		await session.client.request('nvim_exec_lua', [
			`vim.api.nvim_create_autocmd('BufReadPost', {
  pattern = 'b.txt', once = true,
  callback = function()
    local buf = vim.fn.bufnr('a.txt')
    vim.api.nvim_buf_delete(buf, {unload = true})
  end
})`,
			[]
		]);
		await assert.rejects(session.applyReplacement(preview.token), /Search results changed/);
		assert.equal(await session.modified(), false);
	}));

test('replacement rejects unsaved or externally changed targets before touching any file', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'a.txt'), 'needle\n');
		await writeFile(join(root, 'z.txt'), 'needle\n');
		await session.openFile('z.txt');
		const search = (): ReturnType<Session['searchText']> =>
			session.searchText('needle', defaultSearchOptions);
		let result = await search();
		await session.input('iDRAFT<Esc>');
		await session.inputMode();
		await assert.rejects(
			session.previewReplacement(result.token!, 'changed', [0, 1]),
			/Save unsaved/
		);
		await session.input('u');
		await session.inputMode();
		result = await search();
		let preview = await session.previewReplacement(result.token!, 'changed', [0, 1]);
		await writeFile(join(root, 'z.txt'), 'external\n');
		await assert.rejects(session.applyReplacement(preview.token), /Search results changed/);
		assert.equal(await session.modified(), false);
		assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'needle\n');
		await writeFile(join(root, 'z.txt'), 'needle\n');
		result = await search();
		preview = await session.previewReplacement(result.token!, 'changed', [0, 1]);
		await session.input('iDRAFT<Esc>');
		await session.inputMode();
		await assert.rejects(session.applyReplacement(preview.token), /Save unsaved/);
		const buffers = (await session.client.request('nvim_exec_lua', [
			"local result = {}; for _, buf in ipairs(vim.api.nvim_list_bufs()) do result[vim.fn.fnamemodify(vim.api.nvim_buf_get_name(buf), ':t')] = vim.api.nvim_buf_get_lines(buf, 0, -1, false) end; return result",
			[]
		])) as Record<string, string[]>;
		assert.deepEqual(buffers['a.txt'], ['needle']);
		assert.deepEqual(buffers['z.txt'], ['DRAFTneedle']);
	}));

test('a file changed on disk while open in a background tab is reloaded and replaced', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'background.txt'), 'old text\n');
		await writeFile(join(root, 'shown.txt'), 'shown\n');
		await session.openFile('background.txt');
		await session.openFile('shown.txt');
		// Another program, such as a Git checkout, rewrites the file behind the hidden tab.
		await writeFile(join(root, 'background.txt'), 'new needle and more\n');
		// Look the buffer up by its file name: on Windows the temporary folder's path can be a
		// short 8.3 alias, while the buffer is named by the folder's real path.
		const lines = (): Promise<string[]> =>
			session.client.request('nvim_exec_lua', [
				`for _, buffer in ipairs(vim.api.nvim_list_bufs()) do
  if vim.fs.basename(vim.api.nvim_buf_get_name(buffer)) == ... then
    return vim.api.nvim_buf_get_lines(buffer, 0, -1, false)
  end
end
error('No buffer for ' .. ...)`,
				['background.txt']
			]) as Promise<string[]>;
		const result = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(result.token!, 'thread', [0]);
		assert.deepEqual(await lines(), ['new needle and more']);
		await session.applyReplacement(preview.token);
		assert.deepEqual(await lines(), ['new thread and more']);

		await session.saveAll();
		// A rewrite right after the save can keep the saved modification time on Windows. Pin
		// the time so that only the size tells the files apart.
		const file = join(root, 'background.txt');
		const time = new Date('2024-01-02T03:04:05Z');
		await utimes(file, time, time);
		await session.refreshFiles();
		await writeFile(file, 'rewritten again\n');
		await utimes(file, time, time);
		await session.refreshFiles();
		assert.deepEqual(await lines(), ['rewritten again']);
	}));

test('cancellation during final path resolution prevents buffer edits', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-cancel-replace-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = 'one.txt';
	const text = 'needle';
	await writeFile(join(root, path), text);
	const request = t.mock.fn(async () => {});
	let applyLookups = 0;
	const replacement = new WorkspaceReplacement(
		root,
		{ request } as unknown as NeovimClient,
		async (name) => {
			// Apply resolves the file first for the disk check, then for the editor.
			if (request.mock.callCount() && ++applyLookups === 2) {
				replacement.clear();
			}
			return join(root, name);
		}
	);
	const token = replacement.complete(
		text,
		defaultSearchOptions,
		[{ path, line: 1, column: 1, text }],
		new Map([[path, WorkspaceReplacement.hash(text)]])
	);
	const preview = await replacement.prepare(token, 'changed', [0]);
	await assert.rejects(replacement.apply(preview.token), /Search results changed/);
	assert.equal(request.mock.callCount(), 1);
});

test('search cancellation invalidates replacement previews and replacement cannot be replayed', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'one.txt'), 'needle\n');
		const result = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(result.token!, '', [0]);
		session.cancelFindFiles();
		await assert.rejects(session.applyReplacement(preview.token), /Search results changed/);
		await assert.rejects(
			session.previewReplacement(result.token!, 'x', [0]),
			/Search results changed/
		);
		assert.equal(await readFile(join(root, 'one.txt'), 'utf8'), 'needle\n');
	}));

test('Quick Open file search and files-only cancel preserve workspace text search and replacement tokens', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'one.txt'), 'needle\n');
		const result = await session.searchText('needle', defaultSearchOptions);
		assert.equal(result.matches.length, 1);

		const files = await session.findFiles('one');
		assert.equal(
			files.some((entry) => entry.path === 'one.txt'),
			true
		);
		session.cancelFindFiles('files');

		const preview = await session.previewReplacement(result.token!, 'updated', [0]);
		await session.applyReplacement(preview.token);
		await session.saveAll();
		assert.equal(await readFile(join(root, 'one.txt'), 'utf8'), 'updated\n');
	}));

test('slow regex can time out or cancel while the main event loop remains responsive', async () => {
	const options = { ...defaultSearchOptions, regex: true };
	const matcher = new SearchMatcher('(a+)+$', options);
	let responsive = false;
	const timer = setTimeout(() => {
		responsive = true;
	}, 25);
	try {
		await assert.rejects(matcher.find('a'.repeat(80) + '!'), /took too long/);
		assert.equal(responsive, true);
	} finally {
		clearTimeout(timer);
		matcher.close();
	}
	const cancelled = new SearchMatcher('(a+)+$', options);
	const running = cancelled.find('a'.repeat(80) + '!');
	cancelled.close();
	await assert.rejects(running, /cancelled/);
});

test('queued SearchMatcher jobs start their timeout on dispatch rather than enqueue', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const matcher = new SearchMatcher('needle', { ...defaultSearchOptions, regex: true }, 100);
	try {
		const first = matcher.find('first');
		const second = matcher.find('second');
		// The worker dispatches the next job before the first promise resumes.
		// Each job uses 75 ms of its own budget, but 150 ms elapse since enqueue.
		t.mock.timers.tick(75);
		assert.deepEqual(await first, []);
		t.mock.timers.tick(75);
		assert.deepEqual(await second, []);
	} finally {
		matcher.close();
	}
});

test('replacement keeps extmarks on untouched text before, between and after matches on a line', () =>
	fixture(async (session, root) => {
		const original = '前 needle middle needle tail';
		const path = join(root, 'marked.txt');
		await writeFile(path, original + '\n');
		await session.openFile('marked.txt');
		const lua = (code: string, args: unknown[] = []): Promise<unknown> =>
			session.client.request('nvim_exec_lua', [code, args]);
		const middle = Buffer.byteLength('前 needle mi');
		const tail = Buffer.byteLength('前 needle middle needle ta');
		await lua(
			"vim.g.replace_marks = vim.api.nvim_create_namespace('replace marks'); for _, col in ipairs({...}) do vim.api.nvim_buf_set_extmark(0, vim.g.replace_marks, 0, col, {}) end",
			[0, middle, tail]
		);
		const marks = (): Promise<unknown> =>
			lua('return vim.api.nvim_buf_get_extmarks(0, vim.g.replace_marks, 0, -1, {})');
		const before = await marks();
		const found = await session.searchText('(?<word>needle)', {
			...defaultSearchOptions,
			regex: true
		});
		const preview = await session.previewReplacement(found.token!, '[$<word>]', [0]);
		assert.equal(preview.count, 2);
		await session.applyReplacement(preview.token);
		assert.equal(
			await session.client.request('nvim_get_current_line', []),
			'前 [needle] middle [needle] tail'
		);
		assert.deepEqual(await marks(), [
			[1, 0, 0],
			[2, 0, middle + 2],
			[3, 0, tail + 4]
		]);
		await lua('vim.cmd.undo()');
		assert.equal(await session.client.request('nvim_get_current_line', []), original);
		assert.deepEqual(await marks(), before);
	}));

test('replacement preserves mixed/CR-only endings, empty files and Unicode zero-width matches', () =>
	fixture(async (session, root) => {
		const originals = ['needle\r\nneedle\nneedle\r\n', 'needle\rneedle\r', '', '猫猫'];
		for (let index = 0; index < originals.length; index++)
			await writeFile(join(root, `${index}.txt`), originals[index]);
		const result = await session.searchText('^', { ...defaultSearchOptions, regex: true });
		const preview = await session.previewReplacement(
			result.token!,
			'x',
			result.matches.map((_, index) => index)
		);
		await session.applyReplacement(preview.token);
		await session.saveAll();
		const expected = ['xneedle\r\nxneedle\nxneedle\r\n', 'xneedle\rxneedle\r', 'x', 'x猫猫'];
		for (let index = 0; index < originals.length; index++)
			assert.equal(await readFile(join(root, `${index}.txt`), 'utf8'), expected[index]);
		const zero = await session.searchText('(?=猫)', { ...defaultSearchOptions, regex: true });
		const second = await session.previewReplacement(zero.token!, '🐈', [0]);
		assert.equal(second.count, 2);
		await session.applyReplacement(second.token);
		await session.saveAll();
		assert.equal(await readFile(join(root, '3.txt'), 'utf8'), 'x🐈猫🐈猫');
	}));

test('replacement reports only occurrences whose text changes', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'mixed.txt'), 'foo bar\n');
		await writeFile(join(root, 'unchanged.txt'), 'bar\n');
		const result = await session.searchText('foo|bar', {
			...defaultSearchOptions,
			regex: true
		});
		assert.equal(result.matches.length, 2);
		const preview = await session.previewReplacement(result.token!, 'bar', [0, 1]);
		assert.equal(preview.count, 1);
		assert.deepEqual(
			preview.files.map(({ path, count }) => [path, count]),
			[['mixed.txt', 1]]
		);
		assert.deepEqual(await session.applyReplacement(preview.token), { files: 1, count: 1 });
		await session.openFile('mixed.txt', 1);
		assert.deepEqual(await session.client.request('nvim_buf_get_lines', [0, 0, -1, false]), [
			'bar bar'
		]);
	}));

test('an empty replacement deletes matches without changing final newline or BOM', () =>
	fixture(async (session, root) => {
		const originals = ['needle', 'needle\n', '\uFEFFneedle\r\n'];
		const expected = ['', '\n', '\uFEFF\r\n'];
		for (let index = 0; index < originals.length; index++) {
			await writeFile(join(root, `${index}.txt`), originals[index]);
		}
		const result = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(result.token!, '', [0, 1, 2]);
		await session.applyReplacement(preview.token);
		await session.saveAll();
		for (let index = 0; index < originals.length; index++) {
			assert.equal(await readFile(join(root, `${index}.txt`), 'utf8'), expected[index]);
		}
	}));

test('replacement previews merge overlapping context and preserve gaps and trailing rows', () =>
	fixture(async (session, root) => {
		const original = ['needle', 'needle', '3', '4', '5', '6', '7', '8', '9', 'needle', ''].join(
			'\r\n'
		);
		await writeFile(join(root, 'sample.txt'), original);
		const result = await session.searchText('needle', defaultSearchOptions);
		const preview = await session.previewReplacement(result.token!, 'changed', [2, 0, 1]);
		const expected = '1  needle\n2  needle\n3  3\n4  4\n…\n8  8\n9  9\n10  needle\n11  ';
		assert.equal(preview.files[0].before, expected);
		assert.equal(preview.files[0].after, expected.replaceAll('needle', 'changed'));
	}));

test('embedded CR search positions and replacement previews agree with Neovim rows', () =>
	fixture(async (session, root) => {
		const samples = [
			'prefix\rneedle\nnext\n',
			'prefix\rneedle\r\nnext\r\n',
			'prefix\rneedle\r\nnext\n'
		];
		for (let index = 0; index < samples.length; index++) {
			await writeFile(join(root, `${index}.txt`), samples[index]);
		}
		const result = await session.searchText('needle', defaultSearchOptions);
		assert.equal(result.matches.length, samples.length);
		for (const match of result.matches) {
			assert.equal(match.line, 1);
			assert.equal(match.column, 8);
			await session.openFile(match.path, match.line, match.column);
			assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 7]);
		}
		const preview = await session.previewReplacement(result.token!, 'changed', [0, 1, 2]);
		assert.equal(preview.count, 3);
		for (const file of preview.files) {
			assert.ok(file.before.startsWith('1  prefix\rneedle'));
			assert.ok(file.after.startsWith('1  prefix\rchanged'));
		}
		await session.applyReplacement(preview.token);
		await session.saveAll();
		for (let index = 0; index < samples.length; index++) {
			assert.equal(
				await readFile(join(root, `${index}.txt`), 'utf8'),
				samples[index].replace('needle', 'changed')
			);
		}
	}));

test('replacement resolves target paths cleanly when the workspace root ends with a separator', async () => {
	const rootDir = await mkdtemp(join(tmpdir(), 'nido-replacement-root-sep-'));
	const rootWithTrailingSep = `${rootDir}${sep}`;
	let session: Session | undefined;
	try {
		await writeFile(join(rootDir, 'sample.txt'), 'hello needle\n');
		session = await Session.create(rootWithTrailingSep, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.txt');
		await session.input('A!<Esc>');

		const result = await session.searchText('needle', defaultSearchOptions);
		assert.equal(result.matches.length, 1);
		// The open unsaved buffer must be recognized and block replacement preview instead of being missed.
		await assert.rejects(
			session.previewReplacement(result.token!, 'changed', [0]),
			/Save unsaved target files before replacing\./
		);
	} finally {
		await session?.stop();
		await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}

	// Verify WSL / drive root path normalization passed to Neovim without double/mixed separators.
	const sentPaths: string[] = [];
	const client = {
		request: async (_method: string, args: unknown[]) => {
			const payload = args[1] as [{ path: string }[], boolean];
			sentPaths.push(...payload[0].map((item) => item.path));
		}
	} as unknown as NeovimClient;
	const rootCases =
		process.platform === 'win32'
			? ([
					['D:\\', 'D:\\foo.txt'],
					['\\\\wsl.localhost\\Ubuntu\\', '/foo.txt']
				] as const)
			: ([['/', '/foo.txt']] as const);
	for (const [root, expected] of rootCases) {
		const replacement = new WorkspaceReplacement(root, client, async (rel) =>
			resolve(root, rel)
		);
		await (
			replacement as unknown as {
				edit: (
					files: {
						path: string;
						original: string;
						changed: string;
						edits: [];
						hash: string;
						count: number;
					}[],
					apply: boolean
				) => Promise<void>;
			}
		).edit(
			[
				{
					path: 'foo.txt',
					original: 'a\n',
					changed: 'b\n',
					edits: [],
					hash: 'h',
					count: 1
				}
			],
			false
		);
		assert.equal(sentPaths.pop(), expected);
	}
});

test('previewReplacement and applyReplacement reject instead of deadlocking while Neovim awaits a key', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'sample.txt'), 'needle\n');
		await session.openFile('sample.txt');
		const result = await session.searchText('needle', defaultSearchOptions);
		assert.ok(result.token);

		// Press `r` so Neovim waits for the replacement character (operator-pending / blocking).
		await session.input('r');
		await assert.rejects(
			session.previewReplacement(result.token, 'changed', [0]),
			/Finish the current Neovim command/
		);
		await session.input('<Esc>');

		const preview = await session.previewReplacement(result.token, 'changed', [0]);
		assert.equal(preview.count, 1);

		// Rejecting applyReplacement while awaiting a key must keep the preview token reusable.
		await session.input('r');
		await assert.rejects(
			session.applyReplacement(preview.token),
			/Finish the current Neovim command/
		);
		await session.input('<Esc>');

		const applied = await session.applyReplacement(preview.token);
		assert.equal(applied.count, 1);
		assert.equal(await session.client.request('nvim_get_current_line', []), 'changed');
	}));

test('replacement preview omits phantom trailing blank line at EOF with final newline', () =>
	fixture(async (session, root) => {
		await writeFile(join(root, 'eof.txt'), 'a\nb\nfoo\n');
		const result = await session.searchText('foo', defaultSearchOptions);
		assert.equal(result.matches.length, 1);
		const preview = await session.previewReplacement(result.token!, 'bar', [0]);
		assert.equal(preview.files[0].before, '1  a\n2  b\n3  foo');
		assert.equal(preview.files[0].after, '1  a\n2  b\n3  bar');
	}));
