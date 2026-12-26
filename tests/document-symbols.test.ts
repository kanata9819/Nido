import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Session } from '../src/main/session/session';
import type { DocumentSymbolList } from '../src/shared/types';

async function finished(session: Session, after = 0): Promise<DocumentSymbolList> {
	for (let attempt = 0; attempt < 600; attempt++) {
		const list = session.state.symbols;
		if (list && list.version > after && !list.loading) return list;
		await delay(5);
	}
	throw new Error('Symbol request did not finish.');
}

async function lua(session: Session, source: string, args: unknown[] = []): Promise<unknown> {
	return session.client.request('nvim_exec_lua', [source, args]);
}

const mockClient = `
local original = vim.lsp.get_clients
vim.lsp.get_clients = function(opts)
  if opts and opts.method == 'textDocument/documentSymbol'
      and debug.getinfo(2, 'S').source:find('nido_symbols', 1, true) then
    return _G.symbol_clients or {_G.symbol_client}
  end
  return original(opts)
end
`;

test('the bundled TypeScript server supplies searchable class, method and function symbols', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbol-typescript-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'tsconfig.json'), '{}');
		await writeFile(
			join(root, 'sample.ts'),
			'export class Widget {\n  run() { return 1; }\n}\nexport function helper() { return 2; }\n'
		);
		session = await Session.create(root, () => {});
		await session.openFile('sample.ts');
		await session.attach(80, 24);
		assert.equal(
			await lua(
				session,
				`return vim.wait(20000, function()
  for _, client in ipairs(vim.lsp.get_clients({bufnr=0, method='textDocument/documentSymbol'})) do
    if client.initialized then return true end
  end
  return false
end, 25)`
			),
			true
		);
		const requestVersion = await session.findSymbols();
		const list = await finished(session);
		assert.ok(list.version > requestVersion);
		assert.equal(list.error, '');
		assert.deepEqual(
			list.items.map(({ name }) => name),
			['Widget', 'run', 'helper']
		);
		assert.equal(list.items[1].container, 'Widget');
		await session.openSymbol(2, list.version);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [2, 2]);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('openWorkspaceSymbol opens symbols located both inside and outside the workspace root', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-ws-symbol-open-'));
	const outside = await mkdtemp(join(tmpdir(), 'nido-ws-symbol-outside-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'inside.ts'), 'export const inside = 1;\n');
		const externalFile = join(outside, 'external.ts');
		await writeFile(externalFile, 'export function externalFn() { return 42; }\n');

		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('inside.ts');
		await lua(
			session,
			`
local inside_uri = vim.uri_from_bufnr(0)
local external_uri = vim.uri_from_fname(...)
vim.lsp.buf_request_sync = function()
  return {
    [1] = {
      result = {
        { name = 'inside', kind = 13, location = { uri = inside_uri, range = { start = { line = 0, character = 13 } } } },
        { name = 'externalFn', kind = 12, location = { uri = external_uri, range = { start = { line = 0, character = 16 } } } },
      }
    }
  }
end
`,
			[externalFile]
		);

		const items = await session.findWorkspaceSymbols('');
		const insideItem = items.find((item) => item.name === 'inside');
		const externalItem = items.find((item) => item.name === 'externalFn');
		assert.ok(insideItem);
		assert.ok(externalItem);
		assert.equal(insideItem.path, 'inside.ts');
		assert.equal(externalItem.path, externalFile);

		// Unlisted paths cannot be opened via openWorkspaceSymbol.
		await assert.rejects(
			session.openWorkspaceSymbol(join(outside, 'unlisted.ts'), 1, 1),
			/no longer available/
		);

		// External LSP symbol opens cleanly (whereas openFile rejects outside-workspace paths).
		await session.openWorkspaceSymbol(
			externalItem.path,
			externalItem.line,
			externalItem.column
		);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 16]);
		assert.equal(await session.cursorWord(), 'externalFn');

		await session.openWorkspaceSymbol(insideItem.path, insideItem.line, insideItem.column);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 13]);
		assert.equal(await session.cursorWord(), 'inside');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('document symbols flatten classes and methods, convert UTF-16 positions and preserve unsaved text', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbols-'));
	let session: Session | undefined;
	const text = 'class Palette {\n日本語😀 method() {}\n}\nfunction tail() {}\n';
	try {
		await writeFile(join(root, 'sample.txt'), text);
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.txt');
		await lua(
			session,
			`
local function range(line, column)
  return {start={line=line, character=column}, ['end']={line=line, character=column+1}}
end
_G.symbol_client = {offset_encoding='utf-16', request=function(_, method, params, callback, buffer)
  assert(method == 'textDocument/documentSymbol' and buffer == vim.api.nvim_get_current_buf())
  local symbols = {
    {name='tail', kind=12, location={uri=params.textDocument.uri, range=range(3, 9)}},
    {name='Palette', kind=5, selectionRange=range(0, 6), children={
      {name='method', kind=6, selectionRange=range(1, 6), children=vim.NIL},
    }},
    {name='tail', kind=12, location={uri=params.textDocument.uri, range=range(3, 9)}},
    {name='outside', kind=12, location={uri=vim.uri_from_fname('/outside.txt'), range=range(0, 0)}},
  }
  vim.schedule(function() callback(nil, symbols) end)
  return true, 1
end}
${mockClient}
vim.api.nvim_buf_set_lines(0, 2, 3, false, {'} // unsaved'})
vim.api.nvim_win_set_cursor(0, {4, 0})
`
		);
		await session.findSymbols();
		const list = await finished(session);
		assert.equal(list.error, '');
		assert.deepEqual(list.items, [
			{ name: 'Palette', kind: 'Class', container: '', line: 1, column: 7 },
			{ name: 'method', kind: 'Method', container: 'Palette', line: 2, column: 15 },
			{ name: 'tail', kind: 'Function', container: '', line: 4, column: 10 }
		]);
		await session.openSymbol(2, list.version);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [2, 14]);
		assert.equal(await session.modified(), true);
		assert.equal(await readFile(join(root, 'sample.txt'), 'utf8'), text);
		const previous = await lua(
			session,
			'return vim.fn.getjumplist()[1][#vim.fn.getjumplist()[1]].lnum'
		);
		assert.equal(previous, 4);
		await assert.rejects(session.openSymbol(1, list.version - 1), /Symbols changed/);
		await lua(session, "vim.api.nvim_buf_set_lines(0, 0, 1, false, {'changed'})");
		await assert.rejects(session.openSymbol(1, list.version), /file changed/);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('symbol requests cancel superseded work and reject results after edits or buffer switches', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbol-races-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.txt'), 'first\nsecond\n');
		await writeFile(join(root, 'other.txt'), 'other\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.txt');
		await lua(
			session,
			`
_G.symbol_callbacks, _G.symbol_cancelled = {}, {}
_G.symbol_client = {offset_encoding='utf-8',
  request=function(_, _, _, callback)
    table.insert(_G.symbol_callbacks, callback)
    return true, #_G.symbol_callbacks
  end,
  cancel_request=function(_, id) table.insert(_G.symbol_cancelled, id) end,
}
${mockClient}
_G.symbol_result = function(index, name)
  local range = {start={line=0, character=0}, ['end']={line=0, character=1}}
  _G.symbol_callbacks[index](nil, {{name=name, kind=12, selectionRange=range}})
end
`
		);
		await session.findSymbols();
		await session.findSymbols();
		assert.deepEqual(await lua(session, 'return _G.symbol_cancelled'), [1]);
		await lua(session, "_G.symbol_result(2, 'newest'); _G.symbol_result(1, 'obsolete')");
		const list = await finished(session);
		assert.deepEqual(
			list.items.map((item) => item.name),
			['newest']
		);
		await session.findSymbols();
		await lua(
			session,
			"vim.api.nvim_buf_set_lines(0, 0, 1, false, {'edit'}); _G.symbol_result(3, 'before edit')"
		);
		const edited = await finished(session, list.version);
		assert.equal(edited.error, 'The file changed. Reopen symbol search.');
		assert.deepEqual(edited.items, []);
		await session.findSymbols();
		await session.openFile('other.txt');
		await lua(session, "_G.symbol_result(4, 'before switching')");
		const switched = await finished(session, edited.version);
		assert.equal(switched.error, 'The file changed. Reopen symbol search.');
		assert.deepEqual(switched.items, []);
		await assert.rejects(session.openSymbol(1, switched.version), /file changed/);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('unsupported symbol search and timed-out language servers finish with readable errors', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbol-unavailable-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'notes.txt'), 'unchanged\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('notes.txt');
		const requestVersion = await session.findSymbols();
		const unsupported = await finished(session);
		assert.equal(unsupported.version, requestVersion);
		assert.equal(unsupported.error, 'No language server supports symbols for this file.');
		assert.deepEqual(unsupported.items, []);
		await lua(
			session,
			`
_G.symbol_client = {offset_encoding='utf-8',
  request=function() return true, 7 end,
  cancel_request=function(_, id) assert(id == 7); _G.symbol_timeout_cancelled = true end,
}
${mockClient}
local defer = vim.defer_fn
vim.defer_fn = function(callback, timeout)
  return defer(callback, timeout == 10000 and 10 or timeout)
end
`
		);
		await session.findSymbols();
		const timedOut = await finished(session, unsupported.version);
		assert.equal(timedOut.error, 'The symbol request timed out.');
		assert.equal(await lua(session, 'return _G.symbol_timeout_cancelled'), true);
		assert.deepEqual(timedOut.items, []);
		assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'unchanged\n');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('synchronous symbol clients merge duplicates and malformed responses cannot crash the session', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbol-client-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'notes.txt'), 'first\nsecond\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('notes.txt');
		await lua(
			session,
			`
local function symbol(name, line)
  return {name=name, kind=12, selectionRange={start={line=line, character=0}, ['end']={line=line, character=1}}}
end
_G.symbol = symbol
_G.symbol_clients = {
  {offset_encoding='utf-8', request=function(_, _, _, callback)
    callback(nil, {symbol('first', 0)})
    return true, 1
  end},
  {offset_encoding='utf-8', request=function(_, _, _, callback)
    callback(nil, {symbol('first', 0), symbol('second', 1)})
    return true, 2
  end},
}
${mockClient}
`
		);
		const requestVersion = await session.findSymbols();
		const list = await finished(session);
		assert.equal(list.version, requestVersion + 2);
		assert.deepEqual(
			list.items.map((item) => item.name),
			['first', 'second']
		);
		assert.equal(list.error, '');
		await lua(
			session,
			`_G.symbol_clients = {{offset_encoding='utf-8', request=function(_, _, _, callback)
  callback(nil, {{kind=12, selectionRange={start={line='invalid'}, ['end']={line=0,character=1}}}})
  return true, 3
end}}`
		);
		await assert.doesNotReject(session.findSymbols());
		const invalid = await finished(session, list.version);
		assert.match(invalid.error, /^Invalid symbols returned by the language server:/);
		assert.deepEqual(invalid.items, []);
		assert.equal(
			await lua(session, 'return vim.api.nvim_buf_get_lines(0, 0, 1, false)[1]'),
			'first'
		);
		await lua(
			session,
			`_G.symbol_clients = {{offset_encoding='utf-8', request=function(_, _, _, callback)
  callback(nil, {_G.symbol('valid', 0), _G.symbol(42, 0)})
  return true, 4
end}}`
		);
		await assert.doesNotReject(session.findSymbols());
		const mixed = await finished(session, invalid.version);
		assert.match(mixed.error, /^Invalid symbols returned by the language server:/);
		assert.deepEqual(
			mixed.items.map(({ name }) => name),
			['valid']
		);
		await lua(
			session,
			`_G.symbol_clients = {
  {offset_encoding='utf-8', request=function(_, _, _, callback)
    callback({message='One server failed'})
    return true, 5
  end},
  {offset_encoding='utf-8', request=function(_, _, _, callback)
    callback(nil, {_G.symbol('still available', 1)})
    return true, 6
  end},
}`
		);
		await session.findSymbols();
		const partial = await finished(session, mixed.version);
		assert.equal(partial.error, 'One server failed');
		assert.deepEqual(
			partial.items.map(({ name }) => name),
			['still available']
		);
		await session.openSymbol(1, partial.version);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [2, 0]);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('workspace symbols convert UTF-16 character offsets to UTF-8 byte columns for open and unopened files', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-workspace-symbols-')));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'open.txt'), '日本 target\n');
		await writeFile(join(root, 'closed.txt'), '😀 target\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('open.txt');
		const closedPath = join(root, 'closed.txt');
		await lua(
			session,
			`
local closed_path = ...
local open_uri = vim.uri_from_bufnr(0)
local closed_uri = vim.uri_from_fname(closed_path)
vim.lsp.buf_request_sync = function()
  return {
    [1] = {
      result = {
        -- In UTF-16: "日本 " is 3 code units -> "target" starts at character 3 (byte 7 -> col 8).
        { name = 'openTarget', kind = 12, location = { uri = open_uri, range = { start = { line = 0, character = 3 } } } },
        -- In UTF-16: "😀 " is 3 code units (surrogate pair + space) -> "target" starts at character 3 (byte 5 -> col 6).
        { name = 'closedTarget', kind = 12, location = { uri = closed_uri, range = { start = { line = 0, character = 3 } } } },
      }
    }
  }
end
`,
			[closedPath]
		);

		const items = await session.findWorkspaceSymbols('target');
		assert.equal(items.length, 2);
		const openItem = items.find((item) => item.name === 'openTarget');
		const closedItem = items.find((item) => item.name === 'closedTarget');
		assert.ok(openItem);
		assert.ok(closedItem);
		assert.equal(openItem.line, 1);
		assert.equal(openItem.column, 8);
		assert.equal(closedItem.line, 1);
		assert.equal(closedItem.column, 6);

		await session.openFile(openItem.path, openItem.line, openItem.column);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 7]);
		assert.equal(await session.cursorWord(), 'target');

		await session.openFile(closedItem.path, closedItem.line, closedItem.column);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 5]);
		assert.equal(await session.cursorWord(), 'target');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('stale workspace symbol response does not overwrite newer query targets', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-workspace-symbols-race-'));
	try {
		const staleFile = join(root, 'stale.ts');
		const freshFile = join(root, 'fresh.ts');
		await writeFile(staleFile, 'export const stale = 1;\n');
		await writeFile(freshFile, 'export const fresh = 2;\n');
		let releaseStale!: () => void;
		const staleWait = new Promise<void>((resolve) => {
			releaseStale = resolve;
		});
		const opened: unknown[] = [];
		const client = {
			request: async (method: string, args: unknown[]) => {
				if (method === 'nvim_exec_lua') {
					const params = args[1] as unknown[];
					if (params[0] === 'stale') {
						await staleWait;
						return [
							{
								name: 'staleSym',
								kind: 'Variable',
								container: '',
								path: staleFile,
								line: 1,
								column: 1
							}
						];
					}
					if (params[0] === 'fresh') {
						return [
							{
								name: 'freshSym',
								kind: 'Variable',
								container: '',
								path: freshFile,
								line: 1,
								column: 1
							}
						];
					}
					opened.push(params[0]);
				}
				return undefined;
			}
		};
		const { SessionNavigation } = await import('../src/main/session/sessionNavigation');
		const navigation = new SessionNavigation(
			client as never,
			{
				cancelPrefetch: () => {},
				command: async (action: () => Promise<unknown>) => action(),
				restoreScroll: async () => {}
			} as never,
			{ state: {} } as never,
			{ id: 'w', root, name: 'w' }
		);

		const staleRequest = navigation.findWorkspaceSymbols('stale');
		const freshItems = await navigation.findWorkspaceSymbols('fresh');
		assert.equal(freshItems.length, 1);
		assert.equal(freshItems[0].path, 'fresh.ts');

		releaseStale();
		assert.deepEqual(await staleRequest, []);

		await navigation.openWorkspaceSymbol('fresh.ts', 1, 1);
		assert.deepEqual(opened, [freshFile]);
		await assert.rejects(
			navigation.openWorkspaceSymbol('stale.ts', 1, 1),
			/Workspace symbol is no longer available/
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('workspace symbols keep double-dot filenames relative and outside files absolute', async () => {
	const { SessionNavigation } = await import('../src/main/session/sessionNavigation');
	const root = join(tmpdir(), 'symbols-root');
	const outside = join(root, '..', 'other.ts');
	const paths = [join(root, '..notes.ts'), join(root, '..dir', 'item.ts'), outside];
	const navigation = new SessionNavigation(
		{ request: async () => paths.map((path) => ({ path })) } as never,
		{} as never,
		{} as never,
		{ id: 'w', root, name: 'w' }
	);
	const items = await navigation.findWorkspaceSymbols('');
	assert.deepEqual(
		items.map((item) => item.path),
		['..notes.ts', '..dir/item.ts', outside]
	);
});

test('workspace symbols tolerate vim.NIL responses and fields and clamp non-positive positions', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-workspace-symbols-nil-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'export const value = 1;\n');
		session = await Session.create(root, () => {});
		await session.openFile('sample.ts');
		await session.client.request('nvim_exec_lua', [
			`local open_uri = vim.uri_from_bufnr(0)
vim.lsp.buf_request_sync = function()
  return {
    [1] = { result = vim.NIL },
    [2] = {
      result = {
        vim.NIL,
        { name = 'missingLocation', kind = 12, location = vim.NIL },
        { name = 'noRange', kind = vim.NIL, containerName = vim.NIL, location = { uri = open_uri, range = vim.NIL } },
        { name = 'negativePos', kind = 13, containerName = vim.NIL, location = { uri = open_uri, range = { start = { line = -2, character = -3 } } } },
      }
    }
  }
end`,
			[]
		]);

		const items = await session.findWorkspaceSymbols('');
		assert.deepEqual(items, [
			{
				name: 'noRange',
				kind: 'Symbol',
				container: '',
				path: 'sample.ts',
				line: 1,
				column: 1
			},
			{
				name: 'negativePos',
				kind: 'Variable',
				container: '',
				path: 'sample.ts',
				line: 1,
				column: 1
			}
		]);
		await session.openWorkspaceSymbol(items[1].path, items[1].line, items[1].column);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 0]);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('document symbols match uppercase percent-encoded URIs across platforms', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbols-uri-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, '日本語.ts'), 'function greet() {}\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('日本語.ts');
		await lua(
			session,
			`
local orig_has = vim.fn.has
vim.fn.has = function(feat)
  if feat == 'win32' or feat == 'win64' then return 0 end
  return orig_has(feat)
end
local lower_uri = vim.uri_from_bufnr(0)
local upper_uri = lower_uri:gsub('%%(%x%x)', function(hex) return '%' .. hex:upper() end)
local sym_range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 9 } }
_G.symbol_client = {offset_encoding='utf-16', request=function(_, _, _, callback)
  vim.schedule(function()
    callback(nil, {
      { name = 'greet', kind = 12, location = { uri = upper_uri, range = sym_range } }
    })
  end)
  return true, 1
end}
${mockClient}
_G.__restore_has = function() vim.fn.has = orig_has end
`
		);
		await session.findSymbols();
		const list = await finished(session);
		await lua(session, '_G.__restore_has()');
		assert.equal(list.items.length, 1);
		assert.equal(list.items[0].name, 'greet');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('document symbols tolerate vim.NIL fields and out-of-range character offsets', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-symbols-nil-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'nil.ts'), 'const x = 1;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('nil.ts');
		await lua(
			session,
			`
local sym_range = { start = { line = 0, character = 999 }, ['end'] = { line = 0, character = 999 } }
_G.symbol_client = {offset_encoding='utf-16', request=function(_, _, _, callback)
  vim.schedule(function()
    callback(nil, {
      vim.NIL,
      {
        name = 'x',
        kind = 13,
        containerName = vim.NIL,
        location = vim.NIL,
        selectionRange = sym_range,
        children = vim.NIL,
      }
    })
  end)
  return true, 1
end}
${mockClient}
`
		);
		await session.findSymbols();
		const list = await finished(session);
		assert.equal(list.error, '');
		assert.equal(list.items.length, 1);
		assert.equal(list.items[0].name, 'x');
		assert.equal(list.items[0].container, '');
		assert.equal(list.items[0].column, 13);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
