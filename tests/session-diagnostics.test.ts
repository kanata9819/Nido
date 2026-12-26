import { removeSessionWorkspace } from './helpers/files';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Session } from '../src/main/session/session';
import { Grid } from '../src/renderer/src/grid/grid';
import { fileDecorations, gitFileKey } from '../src/renderer/src/explorer/fileDecorations';
import type { NidoEvent, SessionState } from '../src/shared/types';

test('F2 and NidoRename report unsupported files without modifying their text', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-rename-unavailable-'));
	const messages: string[] = [];
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'notes.txt'), 'original\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'notification') messages.push(event.message);
		});
		await session.attach(80, 24);
		await session.openFile('notes.txt');
		for (const keys of ['<F2>', 'i<F2><Esc>', ':NidoRename<CR>']) {
			await session.input(keys);
			assert.equal(await session.inputMode(), 'n');
		}
		assert.equal(
			messages.filter((text) => /No language server supports renaming/.test(text)).length,
			3
		);
		assert.equal(await session.modified(), false);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('empty definition and reference results become native notices without grid messages', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-notices-'));
	let session: Session | undefined;
	const notices: Extract<NidoEvent, { type: 'notification' }>[] = [];
	try {
		session = await Session.create(root, (event) => {
			if (event.type === 'notification') notices.push(event);
		});
		await session.client.request('nvim_exec_lua', [
			`local original = vim.lsp.get_clients
local original_by_id = vim.lsp.get_client_by_id
local client = {id=901, offset_encoding='utf-16', supports_method=function() return true end, request=function(_, method, _, callback)
  callback(nil, method == 'textDocument/references' and vim.NIL or {}, {client_id=901, bufnr=0})
  return true, 1
end}
vim.lsp.get_clients = function() return {client} end
vim.lsp.get_client_by_id = function(id) return id == 901 and client or original_by_id(id) end
local ok, err = pcall(function()
  vim.lsp.buf.definition()
  require('nido_references').find()
end)
vim.lsp.get_clients = original
vim.lsp.get_client_by_id = original_by_id
assert(ok, err)
vim.notify('Server unavailable', vim.log.levels.WARN, {title = 'Language server'})
vim.notify('Debug detail', vim.log.levels.DEBUG)
assert(vim.api.nvim_get_mode().mode ~= 'r')`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		assert.ok(
			notices.some(
				(notice) => notice.message === 'No locations found' && notice.severity === 'info'
			)
		);
		assert.ok(
			notices.some(
				(notice) => notice.title === 'References' && /No references/.test(notice.message)
			)
		);
		assert.ok(
			notices.some(
				(notice) => notice.severity === 'warning' && notice.message === 'Server unavailable'
			)
		);
		assert.ok(!notices.some((notice) => notice.message === 'Debug detail'));
		assert.doesNotMatch(
			JSON.stringify(
				await session.client.request('nvim_exec2', ['messages', { output: true }])
			),
			/No locations found|No references found/
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('gf reports missing files through native notices and preserves counted path searches and jumps', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-goto-file-'));
	const grid = new Grid();
	const notices: Extract<NidoEvent, { type: 'notification' }>[] = [];
	let session: Session | undefined;
	try {
		await mkdir(join(root, 'first'));
		await mkdir(join(root, 'second'));
		await writeFile(join(root, 'notes.txt'), 'event.preventDefault\ntarget\n');
		await writeFile(join(root, 'first', 'target.txt'), 'first match\n');
		await writeFile(join(root, 'second', 'target.txt'), 'second match\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'notification') notices.push(event);
			if (event.type === 'redraw') grid.apply(event.events);
		});
		await session.openFile('notes.txt');
		await session.client.request('nvim_exec_lua', [
			"vim.opt.path = {'first', 'second'}; vim.opt.suffixesadd = {'.txt'}",
			[]
		]);
		await session.input('gg0gf');
		await session.client.request('nvim_eval', ['1']);
		assert.deepEqual(
			notices.map(({ title, message, severity }) => ({ title, message, severity })),
			[
				{
					title: 'File navigation',
					message: 'E447: Can\'t find file "event.preventDefault" in path',
					severity: 'error'
				}
			]
		);
		assert.equal(await session.client.request('nvim_eval', ["expand('%:t')"]), 'notes.txt');
		assert.equal(await session.client.request('nvim_eval', ['mode(1)']), 'n');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 0]);
		assert.match(
			grid.cells.map((row) => row.map((cell) => cell.text).join('')).join('\n'),
			/event\.preventDefault/
		);
		assert.doesNotMatch(
			grid.cells.map((row) => row.map((cell) => cell.text).join('')).join('\n'),
			/E447|Can't find file|Press ENTER/
		);
		assert.doesNotMatch(
			JSON.stringify(
				await session.client.request('nvim_exec2', ['messages', { output: true }])
			),
			/E447|Can't find file/
		);
		await session.input('j02gf');
		assert.equal(await session.client.request('nvim_eval', ['getline(1)']), 'second match');
		await session.input('<C-o>');
		assert.equal(await session.client.request('nvim_eval', ["expand('%:t')"]), 'notes.txt');
		await session.input('gf');
		assert.equal(await session.client.request('nvim_eval', ['getline(1)']), 'first match');
		assert.equal(notices.length, 1);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('hover without an LSP never opens help and successful saves stay quiet', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-hover-'));
	let session: Session | undefined;
	const hovers: string[] = [];
	try {
		await writeFile(join(root, 'sample.ts'), 'const state = 1;\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'hover') hovers.push(event.markdown);
		});
		await session.openFile('sample.ts');
		await session.client.request('nvim_exec_lua', [
			`assert(vim.g.nido_channel, 'missing channel')
vim.lsp.enable('typescript', false)
assert(vim.fn.maparg('<C-k>', 'n') == '')
local mapping = vim.fn.maparg('K', 'n', false, true)
assert(type(mapping.callback) == 'function')
mapping.callback()
require('nido_hover').clear()
assert(#vim.api.nvim_list_wins() == 1)
assert(vim.bo.filetype == 'typescript')
local calls = 0
local get_clients, request_all = vim.lsp.get_clients, vim.lsp.buf_request_all
vim.lsp.get_clients = function() return {{}} end
vim.lsp.buf_request_all = function(buf, method, params, callback)
  calls = calls + 1
  assert(method == 'textDocument/hover' and type(params) == 'function')
  callback({[1]={result={contents={kind='markdown', value='A type description'}}}})
end
vim.fn.maparg('K', 'n', false, true).callback()
require('nido_hover').clear()
local pending
vim.lsp.buf_request_all = function(_, _, _, callback) pending = callback end
vim.fn.maparg('K', 'n', false, true).callback()
vim.api.nvim_win_set_cursor(0, {1, 1})
pending({[1]={result={contents={kind='markdown', value='Stale type description'}}}})
vim.lsp.get_clients, vim.lsp.buf_request_all = get_clients, request_all
assert(calls == 1)
assert(#vim.api.nvim_list_wins() == 1)
vim.cmd('messages clear')`,
			[]
		]);
		await session.save(false);
		assert.ok(hovers.includes('A type description'), JSON.stringify(hovers));
		assert.ok(!hovers.includes('Stale type description'));
		assert.equal(await readFile(join(root, 'sample.ts'), 'utf8'), 'const state = 1;\n');
		assert.doesNotMatch(
			JSON.stringify(
				await session.client.request('nvim_exec2', ['messages', { output: true }])
			),
			/written|\[w\]/
		);
		await session.input('AX<Esc>');
		await session.client.request('nvim_eval', ['1']);
		await session.input('u');
		assert.equal(await session.client.request('nvim_eval', ['getline(1)']), 'const state = 1;');
		await session.input('<C-r>');
		assert.equal(
			await session.client.request('nvim_eval', ['getline(1)']),
			'const state = 1;X'
		);
		assert.doesNotMatch(
			JSON.stringify(
				await session.client.request('nvim_exec2', ['messages', { output: true }])
			),
			/before #|after #/
		);
		await session.client.request('nvim_exec_lua', ['vim.bo.readonly = true', []]);
		await assert.rejects(session.save(false), /readonly|E45/);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('diagnostic navigation publishes native details without floating windows and clears stale cards', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-diagnostic-details-'));
	const cards: Extract<NidoEvent, { type: 'diagnostics' }>[] = [];
	let symbolRequests = 0;
	let session: Session | undefined;
	try {
		await writeFile(
			join(root, 'sample.txt'),
			'first line\nsecond line\nthird line\nfourth line\n'
		);
		session = await Session.create(root, (event) => {
			if (event.type === 'diagnostics') cards.push(event);
			if (event.type === 'showSymbols') symbolRequests++;
		});
		await session.openFile('sample.txt');
		await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_create_namespace('native-details-test')
vim.g.details_test_ns = ns
vim.diagnostic.set(ns, 0, {
  {lnum=0, col=0, severity=2, source='rustc', code='unused_parens', message=[[Unnecessary parentheses
Remove these parentheses.]]},
  {lnum=1, col=1, severity=1, source='rustc', code='E0277', message='The trait bound is not satisfied'},
  {lnum=1, col=3, severity=2, source='lint', code=123, message='Another warning'},
  {lnum=3, col=0, severity=4, message='A hint'},
})`,
			[]
		]);
		const keys = async (sequence: string): Promise<void> => {
			await session!.input(sequence);
			await session!.client.request('nvim_eval', ['1']);
		};
		await keys('gl');
		assert.equal(cards.at(-1)?.focus, true);
		assert.equal(cards.at(-1)?.items[0]?.code, 'unused_parens');
		assert.equal(cards.at(-1)?.items[0]?.source, 'rustc');
		assert.equal(
			cards.at(-1)?.items[0]?.message,
			'Unnecessary parentheses\nRemove these parentheses.'
		);
		await keys(']d');
		assert.equal(cards.at(-1)?.focus, false);
		assert.deepEqual(
			cards.at(-1)?.items.map((item) => [item.line, item.column, item.severity, item.code]),
			[
				[2, 2, 1, 'E0277'],
				[2, 4, 2, '123']
			]
		);
		assert.match(cards.at(-1)!.items[0].path, /sample\.txt$/);
		await keys('2]d');
		assert.equal(cards.at(-1)?.items[0]?.line, 4);
		await keys(']d');
		assert.equal(cards.at(-1)?.items[0]?.line, 1);
		await keys('[d');
		assert.equal(cards.at(-1)?.items[0]?.line, 4);
		// [D / ]D jump to the first and last diagnostic, and Ctrl+W d shows the same card as gl.
		await keys('[D');
		assert.equal(cards.at(-1)?.items[0]?.line, 1);
		await keys(']D');
		assert.equal(cards.at(-1)?.items[0]?.line, 4);
		await keys('<C-w>d');
		assert.equal(cards.at(-1)?.focus, true);
		assert.equal(cards.at(-1)?.items[0]?.line, 4);
		await keys('gO');
		assert.equal(symbolRequests, 1);
		assert.equal(((await session.client.request('nvim_list_wins', [])) as unknown[]).length, 1);
		await keys('k');
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys(']d<Esc>');
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys(']d<C-c>');
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys('3G0');
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys('gl');
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys(']d');
		assert.ok(cards.at(-1)?.items.length);
		await keys('i');
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys('<Esc>gl');
		assert.ok(cards.at(-1)?.items.length);
		await session.client.request('nvim_exec_lua', [
			'vim.diagnostic.reset(vim.g.details_test_ns, 0)',
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		assert.deepEqual(cards.at(-1)?.items, []);
		await keys('gl');
		assert.deepEqual(cards.at(-1)?.items, []);
		assert.equal(((await session.client.request('nvim_list_wins', [])) as unknown[]).length, 1);
		assert.equal(
			await readFile(join(root, 'sample.txt'), 'utf8'),
			'first line\nsecond line\nthird line\nfourth line\n'
		);
	} finally {
		await session?.client.request('nvim_input', ['<Esc>']).catch(() => {});
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('Neovim publishes and clears diagnostics including unopened files', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-diagnostics-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		const path = join(root, 'unopened.txt');
		await session.client.request('nvim_exec_lua', [
			"local path = ...; local b = vim.fn.bufadd(path); vim.fn.bufload(b); vim.diagnostic.set(vim.api.nvim_create_namespace('test'), b, {{lnum=0,col=0,severity=2,message='Warning'}, {lnum=0,col=0,severity=1,message='Error'}})",
			[path]
		]);
		for (let i = 0; i < 50 && !Object.keys(session.state.diagnostics || {}).length; i++) {
			await new Promise((done) => setTimeout(done, 10));
		}
		const entries = Object.entries(session.state.diagnostics || {});
		assert.equal(gitFileKey(entries[0][0]), gitFileKey(path));
		assert.equal(entries[0][1], 1);
		assert.equal(session.state.problems?.length, 2);
		const decorations = fileDecorations(
			root,
			{},
			session.state.diagnostics,
			session.state.problems
		);
		assert.equal(decorations[gitFileKey(path)].errors, 1);
		assert.equal(decorations[gitFileKey(path)].warnings, 1);
		assert.equal(decorations[gitFileKey(root)].errors, 1);
		assert.equal(decorations[gitFileKey(root)].warnings, 1);
		const version = session.state.diagnosticsVersion!;
		await session.openProblem(1, version);
		assert.equal(await session.client.request('nvim_eval', ["expand('%:p')"]), path);
		await session.client.request('nvim_exec_lua', [
			"vim.diagnostic.reset(vim.api.nvim_create_namespace('test'))",
			[]
		]);
		for (let i = 0; i < 50 && Object.keys(session.state.diagnostics || {}).length; i++) {
			await new Promise((done) => setTimeout(done, 10));
		}
		assert.deepEqual(session.state.diagnostics, {});
		assert.deepEqual(session.state.problems, []);
		assert.deepEqual(
			fileDecorations(root, {}, session.state.diagnostics, session.state.problems),
			{}
		);
		await assert.rejects(session.openProblem(1, version), /Problems have changed/);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('word searches publish counts, distinguish current matches and clear on Escape', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-search-'));
	const grid = new Grid();
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'words.txt'), 'alpha beta alpha\nalpha\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'redraw') grid.apply(event.events);
		});
		await session.openFile('words.txt');
		const lua = (code: string): ReturnType<Session['client']['request']> =>
			session!.client.request('nvim_exec_lua', [code, []]);
		const waitForSearch = async (expected: SessionState['search']): Promise<void> => {
			const signal = AbortSignal.timeout(5000);
			try {
				// An RPC response can precede the scheduled search-state notification.
				while (!isDeepStrictEqual(session!.state.search, expected)) {
					await once(session!.client, 'notification', { signal });
				}
			} catch (error) {
				if (!signal.aborted) throw error;
				assert.deepEqual(session!.state.search, expected, 'Search state was not published');
			}
		};
		await session.input('gg0*');
		const search = {
			pattern: '\\<alpha\\>',
			current: 2,
			total: 3,
			incomplete: 0
		};
		await waitForSearch(search);
		await lua('vim.cmd.redraw()');
		await lua('return 1');
		const row = grid.cells.find((cells) =>
			cells
				.map((cell) => cell.text)
				.join('')
				.includes('alpha beta alpha')
		)!;
		const text = row.map((cell) => cell.text).join('');
		assert.equal(
			grid.highlights.get(row[text.indexOf('alpha')].highlight)?.background,
			0x514020
		);
		assert.equal(
			grid.highlights.get(row[text.lastIndexOf('alpha')].highlight)?.background,
			0xa8cf9e
		);
		await session.input('#');
		await waitForSearch({ ...search, current: 1 });
		await session.input('<Esc>');
		await waitForSearch(false);
		await session.input('n');
		await waitForSearch({ ...search, current: 3 });
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('Rust runnable commands request current targets and reject edits during analysis', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-stable-lenses-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		await session.client.request('nvim_exec_lua', [
			`
local api = vim.api
local buffer = api.nvim_get_current_buf()
api.nvim_buf_set_lines(0, 0, -1, false, {'fn main() {}', '', '#[test] fn sample() {}'})
vim.lsp.enable('rust_analyzer', false)
vim.bo.filetype = 'rust'
local module = require('nido_runnables')
local debugger = require('nido_debug')
local namespace = api.nvim_create_namespace('nido_runnables')
local items = {}
local function item(row, command)
  return {kind='cargo', args={cargoArgs={command}}, location={
    targetSelectionRange={start={line=row}}, targetRange={start={line=row}, ['end']={line=row}},
  }}
end
local original, runnable, notify = vim.lsp.get_clients, debugger.runnable, vim.notify
local requests, calls, notices, pending, empty = 0, {}, {}, nil, 0
vim.lsp.get_clients = function(options)
  if options and options.name == 'rust_analyzer' then
    return {{request=function(_, _, _, callback)
      requests = requests + 1
      if pending then table.insert(pending, callback)
      elseif empty > 0 then empty = empty - 1; callback(nil, {})
      else callback(nil, items) end
    end}}
  end
  return original(options)
end
debugger.runnable = function(target, debug) table.insert(calls, {target, debug}) end
vim.notify = function(message) table.insert(notices, message) end
local ok, err = pcall(function()
  items = {item(0, 'run'), item(2, 'test')}
  api.nvim_win_set_cursor(0, {1, 0})
  module.execute(false)
  api.nvim_win_set_cursor(0, {3, 0})
  module.execute(true)
  assert(requests == 2, 'each command must request the current targets')
  assert(calls[1][1] == items[1] and calls[1][2] == false, 'run main')
  assert(calls[2][1] == items[2] and calls[2][2] == true, 'debug the test')
  api.nvim_buf_set_lines(0, 0, 0, false, {'// inserted'})
  items = {item(1, 'run'), item(3, 'test')}
  api.nvim_win_set_cursor(0, {4, 0})
  module.execute(false)
  assert(requests == 3 and calls[3][1] == items[2], 'edits must request fresh ranges')
  pending = {}
  module.execute(false)
  api.nvim_buf_set_lines(0, 0, 0, false, {'// another edit'})
  pending[1](nil, items)
  assert(#calls == 3 and notices[1] == 'Code changed; try running again.',
    'edits during a request must not execute a stale target')
  pending = nil
  items = {item(2, 'run'), item(4, 'test')}
  api.nvim_win_set_cursor(0, {5, 0})
  module.execute(true)
  assert(requests == 5 and calls[4][1] == items[2], 'a new command must use the updated target')
  empty = 1
  module.execute(false)
  assert(vim.wait(1000, function() return #calls == 5 end, 10),
    'an empty response during Cargo reload must recover without another command')
  assert(requests == 7 and calls[5][1] == items[2] and #notices == 1,
    vim.inspect({requests=requests, calls=#calls, notices=notices, target=calls[5][1]}))
  items = {}
  module.execute(false)
  assert(vim.wait(1500, function() return #notices == 2 end, 10),
    'a genuinely empty target list must still finish with a notice')
  assert(requests == 11 and #calls == 5, 'empty target retries must remain bounded')
  assert(#api.nvim_buf_get_extmarks(buffer, namespace, 0, -1, {}) == 0,
    'runnables must not add CodeLens rows')
end)
vim.lsp.get_clients, debugger.runnable, vim.notify = original, runnable, notify
assert(ok, err)
`,
			[]
		]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('openProblem preserves loaded buffers without rereading and exits insert mode', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-open-problem-'));
	let session: Session | undefined;
	try {
		const file = join(root, 'sample.txt');
		await writeFile(file, 'first line\nsecond line with issue\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.txt');

		await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_create_namespace('nido-problem-test')
vim.g.problem_reread_count = 0
vim.api.nvim_create_autocmd('BufReadPost', {
  buffer = 0,
  callback = function() vim.g.problem_reread_count = vim.g.problem_reread_count + 1 end,
})
vim.diagnostic.set(ns, 0, {
  { lnum = 1, col = 7, severity = vim.diagnostic.severity.ERROR, message = 'problem' }
})`,
			[]
		]);

		// Wait until diagnostics state is published to session.state.
		for (let i = 0; i < 100 && !session.state.problems?.length; i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(session.state.problems?.length, 1);

		await session.input('i');
		assert.equal(await session.inputMode(), 'i');

		await session.openProblem(1, session.state.diagnosticsVersion!);

		assert.equal(await session.client.request('nvim_eval', ['g:problem_reread_count']), 0);
		assert.equal(await session.inputMode(), 'n');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [2, 7]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('Rust CodeLens clicks still resolve targets when horizontally scrolled with nowrap', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-codelens-hscroll-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		await session.attach(80, 20);
		await session.client.request('nvim_exec_lua', [
			`local api = vim.api
local buffer = api.nvim_get_current_buf()
local win = api.nvim_get_current_win()
api.nvim_buf_set_lines(buffer, 0, -1, false, {
  string.rep('x', 120),
  '#[test]',
  'fn scrolled_test() {}',
})
vim.wo[win].wrap = false
vim.lsp.enable('rust_analyzer', false)
vim.bo[buffer].filetype = 'rust'
local module = require('nido_runnables')
local debugger = require('nido_debug')
local namespace = api.nvim_create_namespace('nido_runnables')
local target = {
  kind = 'cargo',
  args = { cargoArgs = { 'test' }, executableArgs = { '--exact', 'scrolled_test' } },
  location = {
    targetSelectionRange = { start = { line = 2 } },
    targetRange = { start = { line = 2 }, ['end'] = { line = 2 } },
  },
}
local original_clients, original_runnable = vim.lsp.get_clients, debugger.runnable
local calls = {}
vim.lsp.get_clients = function(options)
  if options and options.name == 'rust_analyzer' then
    return {{
      initialized = true,
      request = function(_, _, _, callback)
        callback(nil, { target })
      end,
    }}
  end
  return original_clients(options)
end
debugger.runnable = function(item, debug) table.insert(calls, { item, debug }) end
local ok, err = pcall(function()
  api.nvim_exec_autocmds('BufWinEnter', { buffer = buffer })
  assert(vim.wait(1500, function()
    return #api.nvim_buf_get_extmarks(buffer, namespace, 0, -1, {}) == 1
  end, 10), 'CodeLens extmark must appear')

  -- Pan right so column 1 is scrolled off-screen (screenpos(win, 3, 1).row == 0).
  api.nvim_win_set_cursor(win, { 1, 40 })
  vim.fn.winrestview({ topline = 1, topfill = 0, leftcol = 15 })
  vim.cmd('redraw')
  assert(vim.fn.screenpos(win, 3, 1).row == 0, 'column 1 must be clipped horizontally')

  local lens_row, lens_col
  for r = 1, 10 do
    for c = 1, 40 do
      if vim.fn.screenstring(r, c) == '▶' then
        lens_row, lens_col = r, c
        break
      end
    end
    if lens_row then break end
  end
  assert(lens_row and lens_col, 'CodeLens play icon must be visible on screen')

  module.click(lens_row, lens_col, false)
  assert(#calls == 1 and calls[1][1] == target and calls[1][2] == false, 'click must launch target when horizontally scrolled')
end)
vim.lsp.get_clients, debugger.runnable = original_clients, original_runnable
assert(ok, err)`,
			[]
		]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('ctrl+hover underlines keyword and ctrl+click jumps to definition at screen position', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-ctrl-def-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'const alpha = 1;\nconst beta = alpha;\n');
		session = await Session.create(root, () => {});
		await session.openFile('sample.ts');
		const result = await session.client.request('nvim_exec_lua', [
			`
local api, refs = vim.api, require('nido_references')
local win = api.nvim_get_current_win()
local buf = api.nvim_get_current_buf()
api.nvim_win_set_cursor(win, { 1, 0 })
vim.cmd.redraw()
local info = vim.fn.getwininfo(win)[1]
local base_col = (info.wincol - 1) + info.textoff
local original_clients, original_def = vim.lsp.get_clients, vim.lsp.buf.definition
local def_calls = {}
vim.lsp.get_clients = function(opts)
  if opts and opts.method == 'textDocument/definition' then return { { id = 1 } } end
  return original_clients(opts)
end
vim.lsp.buf.definition = function(opts)
  def_calls[#def_calls + 1] = {
    cursor = api.nvim_win_get_cursor(win),
    has_on_list = type(opts and opts.on_list) == 'function',
  }
end
local ok, err = pcall(function()
  local ns = api.nvim_get_namespaces().nido_ctrl_link
  assert(refs.link_at(1, base_col + 14) == true, 'link_at on alpha must return true')
  local marks = api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })
  assert(#marks == 1 and marks[1][2] == 1 and marks[1][3] == 13 and marks[1][4].end_col == 18,
    'extmark must cover alpha [13, 18)')
  assert(refs.link_at(1, base_col + 12) == false, 'link_at on space must return false')
  assert(#api.nvim_buf_get_extmarks(buf, ns, 0, -1, {}) == 0, 'clear_link must remove extmark')
  assert(refs.link_at(1, base_col + 14) == true)
  refs.clear_link()
  assert(#api.nvim_buf_get_extmarks(buf, ns, 0, -1, {}) == 0)
  assert(refs.definition_at(1, base_col + 14) == true, 'definition_at must jump and return true')
  assert(#def_calls == 1 and def_calls[1].cursor[1] == 2 and def_calls[1].cursor[2] == 14 and def_calls[1].has_on_list)
  assert(refs.definition_at(1, base_col + 12) == false, 'definition_at on space must return false')
end)
vim.lsp.get_clients, vim.lsp.buf.definition = original_clients, original_def
assert(ok, err)
return true
`,
			[]
		]);
		assert.equal(result, true);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_diagnostics.show tolerates nil severity and col fields', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-diag-nil-'));
	const cards: Extract<NidoEvent, { type: 'diagnostics' }>[] = [];
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'demo.ts'), 'const a = 1;\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'diagnostics') cards.push(event);
		});
		await session.openFile('demo.ts');
		await session.client.request('nvim_exec_lua', [
			`local orig_get = vim.diagnostic.get
vim.diagnostic.get = function()
  return {
    { lnum = 0, col = nil, severity = nil, message = 'no severity or col' },
    { lnum = 0, col = 6, severity = 1, message = 'error' },
  }
end
require('nido_diagnostics').show(true)
vim.diagnostic.get = orig_get`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		const last = cards.at(-1)!;
		assert.equal(last.items.length, 2);
		assert.equal(last.items[0].severity, 1);
		assert.equal(last.items[1].column, 1);
		assert.equal(last.items[1].severity, 4);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
