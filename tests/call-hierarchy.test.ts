import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import type { ReferenceList } from '../src/shared/types';
import { removeSessionWorkspace } from './helpers/files';

test('callHierarchy resolves incoming and outgoing calls and jumps to target location', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-call-hierarchy-'));
	let session: Session | undefined;
	const referenceUpdates: ReferenceList[] = [];
	try {
		await writeFile(join(root, 'main.ts'), 'function target() {}\n');
		await writeFile(join(root, 'caller.ts'), 'function run() {\n  target();\n}\n');
		await writeFile(join(root, 'callee.ts'), 'function helper() {\n  return 42;\n}\n');

		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.references) {
				referenceUpdates.push(event.state.references);
			} else if (event.type === 'state' && event.state.references) {
				referenceUpdates.push(event.state.references);
			}
		});
		await session.attach(80, 24);
		await session.openFile('main.ts');

		// First verify graceful error when no LSP supports call hierarchy.
		await session.callHierarchy('incoming');
		await session.client.request('nvim_eval', ['1']);
		const noServer = referenceUpdates.at(-1);
		assert.ok(noServer);
		assert.equal(noServer.kind, 'incoming calls');
		assert.equal(noServer.loading, false);
		assert.match(noServer.error, /No language server supports call hierarchy/);

		// Stub an LSP client supporting textDocument/prepareCallHierarchy + incoming/outgoing calls.
		await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local original = vim.lsp.get_clients
local caller_uri = vim.uri_from_fname(${JSON.stringify(join(root, 'caller.ts'))})
local callee_uri = vim.uri_from_fname(${JSON.stringify(join(root, 'callee.ts'))})
local client = {
  id = 920,
  offset_encoding = 'utf-16',
  supports_method = function(_, method)
    return method == 'textDocument/prepareCallHierarchy'
  end,
  request = function(_, method, _, callback)
    if method == 'textDocument/prepareCallHierarchy' then
      callback(nil, { { name = 'target', uri = vim.uri_from_bufnr(buf), range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 6 } }, selectionRange = { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 15 } } } })
    elseif method == 'callHierarchy/incomingCalls' then
      callback(nil, {
        {
          from = {
            name = 'run',
            detail = 'caller.ts',
            uri = caller_uri,
            range = { start = { line = 0, character = 0 }, ['end'] = { line = 2, character = 1 } },
            selectionRange = { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 12 } }
          },
          fromRanges = { { start = { line = 1, character = 2 }, ['end'] = { line = 1, character = 8 } } }
        }
      })
    elseif method == 'callHierarchy/outgoingCalls' then
      callback(nil, {
        {
          to = {
            name = 'helper',
            detail = 'callee.ts',
            uri = callee_uri,
            range = { start = { line = 0, character = 0 }, ['end'] = { line = 2, character = 1 } },
            selectionRange = { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 15 } }
          },
          fromRanges = { { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 15 } } }
        }
      })
    end
    return true, 1
  end
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/prepareCallHierarchy' then
    return {}
  end
  return { client }
end
_G.__restore_nido_ch_test = function() vim.lsp.get_clients = original end`,
			[]
		]);

		await session.callHierarchy('incoming');
		await session.client.request('nvim_eval', ['1']);
		const incoming = referenceUpdates.at(-1);
		assert.ok(incoming);
		assert.equal(incoming.kind, 'incoming calls');
		assert.equal(incoming.loading, false);
		assert.equal(incoming.error, '');
		assert.equal(incoming.items.length, 1);
		assert.equal(incoming.items[0].line, 2);
		assert.equal(incoming.items[0].column, 3);
		assert.equal(incoming.items[0].text, 'run · caller.ts');

		// Jump to the incoming call location and verify buffer + cursor position.
		await session.openReference(1, incoming.version);
		const pos = (await session.client.request('nvim_exec_lua', [
			`return { path = vim.api.nvim_buf_get_name(0), cursor = vim.api.nvim_win_get_cursor(0) }`,
			[]
		])) as { path: string; cursor: [number, number] };
		assert.ok(pos.path.endsWith('caller.ts'));
		assert.deepEqual(pos.cursor, [2, 2]);

		await session.callHierarchy('outgoing');
		await session.client.request('nvim_eval', ['1']);
		const outgoing = referenceUpdates.at(-1);
		assert.ok(outgoing);
		assert.equal(outgoing.kind, 'outgoing calls');
		assert.equal(outgoing.loading, false);
		assert.equal(outgoing.items.length, 1);
		assert.equal(outgoing.items[0].text, 'helper · callee.ts');
		assert.equal(outgoing.items[0].line, 1);
		assert.equal(outgoing.items[0].column, 10);

		await session.client.request('nvim_exec_lua', ['_G.__restore_nido_ch_test()', []]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('callHierarchy ignores caller fromRanges for outgoing calls and converts UTF-16 columns with multibyte chars', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-call-hierarchy-utf16-'));
	let session: Session | undefined;
	const referenceUpdates: ReferenceList[] = [];
	try {
		await writeFile(join(root, 'main.ts'), 'function target() {}\n');
		await writeFile(join(root, 'caller.ts'), 'function run() {\n  const 結果 = target();\n}\n');
		await writeFile(join(root, 'callee.ts'), 'function helper() {}\n');

		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.references) {
				referenceUpdates.push(event.state.references);
			} else if (event.type === 'state' && event.state.references) {
				referenceUpdates.push(event.state.references);
			}
		});
		await session.attach(80, 24);
		await session.openFile('main.ts');

		await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local original = vim.lsp.get_clients
local caller_uri = vim.uri_from_fname(${JSON.stringify(join(root, 'caller.ts'))})
local callee_uri = vim.uri_from_fname(${JSON.stringify(join(root, 'callee.ts'))})
local client = {
  id = 921,
  offset_encoding = 'utf-16',
  supports_method = function(_, method) return method == 'textDocument/prepareCallHierarchy' end,
  request = function(_, method, _, callback)
    if method == 'textDocument/prepareCallHierarchy' then
      callback(nil, { { name = 'target', uri = vim.uri_from_bufnr(buf), range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 6 } }, selectionRange = { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 15 } } } })
    elseif method == 'callHierarchy/incomingCalls' then
      callback(nil, {
        {
          from = {
            name = 'run',
            detail = 'caller.ts',
            uri = caller_uri,
            range = { start = { line = 0, character = 0 }, ['end'] = { line = 2, character = 1 } },
            selectionRange = { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 12 } }
          },
          fromRanges = {
            { start = { line = 1, character = 13 }, ['end'] = { line = 1, character = 19 } },
            { start = { line = 1, character = 2 }, ['end'] = { line = 1, character = 7 } }
          }
        }
      })
    elseif method == 'callHierarchy/outgoingCalls' then
      callback(nil, {
        {
          to = {
            name = 'helper',
            detail = 'callee.ts',
            uri = callee_uri,
            range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 20 } },
            selectionRange = { start = { line = 0, character = 9 }, ['end'] = { line = 0, character = 15 } }
          },
          fromRanges = { { start = { line = 49, character = 3 }, ['end'] = { line = 49, character = 9 } } }
        }
      })
    end
    return true, 1
  end
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/prepareCallHierarchy' then
    return {}
  end
  return { client }
end
_G.__restore_nido_ch_test2 = function() vim.lsp.get_clients = original end`,
			[]
		]);

		await session.callHierarchy('incoming');
		await session.client.request('nvim_eval', ['1']);
		const incoming = referenceUpdates.at(-1)!;
		assert.equal(incoming.items.length, 2);
		assert.equal(incoming.items[1].line, 2);
		assert.equal(incoming.items[1].column, 18);

		await session.callHierarchy('outgoing');
		await session.client.request('nvim_eval', ['1']);
		const outgoing = referenceUpdates.at(-1)!;
		assert.equal(outgoing.items.length, 1);
		assert.equal(outgoing.items[0].line, 1);
		assert.equal(outgoing.items[0].column, 10);

		await session.client.request('nvim_exec_lua', ['_G.__restore_nido_ch_test2()', []]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('type_hierarchy maps supertypes and subtypes with UTF-16 offsets and gT keymap', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-type-hierarchy-'));
	let session: Session | undefined;
	const referenceUpdates: ReferenceList[] = [];
	try {
		await writeFile(join(root, 'base.ts'), 'export interface BaseService {}\n');
		await writeFile(
			join(root, 'impl.ts'),
			"const note = '😀'; export class ImplService implements BaseService {}\n"
		);

		session = await Session.create(root, (event) => {
			if (event.type === 'state' && event.state.references) {
				referenceUpdates.push(event.state.references);
			} else if (event.type === 'statePatch' && event.state.references) {
				referenceUpdates.push(event.state.references);
			}
		});
		await session.attach(80, 24);
		await session.openFile('impl.ts');

		// Without a type-hierarchy-capable LSP, typeHierarchy publishes an error.
		await session.typeHierarchy('supertypes');
		await session.client.request('nvim_eval', ['1']);
		const noLsp = referenceUpdates.at(-1)!;
		assert.equal(noLsp.kind, 'supertypes');
		assert.equal(noLsp.loading, false);
		assert.match(noLsp.error, /type hierarchy/i);

		await session.client.request('nvim_exec_lua', [
			`local base_uri = vim.uri_from_fname(vim.fn.getcwd() .. '/base.ts')
local impl_uri = vim.uri_from_fname(vim.fn.getcwd() .. '/impl.ts')
local original = vim.lsp.get_clients
local client = {
  id = 2,
  offset_encoding = 'utf-16',
  request = function(_, method, _params, callback)
    if method == 'textDocument/prepareTypeHierarchy' then
      callback(nil, {
        {
          name = 'ImplService',
          uri = impl_uri,
          range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 60 } },
          selectionRange = { start = { line = 0, character = 32 }, ['end'] = { line = 0, character = 43 } }
        }
      })
    elseif method == 'typeHierarchy/supertypes' then
      callback(nil, {
        {
          name = 'BaseService',
          detail = 'base.ts',
          uri = base_uri,
          range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 30 } },
          selectionRange = { start = { line = 0, character = 17 }, ['end'] = { line = 0, character = 28 } }
        }
      })
    elseif method == 'typeHierarchy/subtypes' then
      callback(nil, {
        {
          name = 'ImplService',
          detail = 'impl.ts',
          uri = impl_uri,
          range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 60 } },
          selectionRange = { start = { line = 0, character = 32 }, ['end'] = { line = 0, character = 43 } }
        },
        {
          name = 'ImplService',
          detail = 'duplicate',
          uri = impl_uri,
          range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 60 } },
          selectionRange = { start = { line = 0, character = 32 }, ['end'] = { line = 0, character = 43 } }
        }
      })
    end
    return true, 1
  end
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/prepareTypeHierarchy' then
    return {}
  end
  return { client }
end
_G.__restore_nido_th_test = function() vim.lsp.get_clients = original end`,
			[]
		]);

		await session.typeHierarchy('supertypes');
		await session.client.request('nvim_eval', ['1']);
		const supers = referenceUpdates.at(-1)!;
		assert.equal(supers.kind, 'supertypes');
		assert.equal(supers.items.length, 1);
		assert.equal(supers.items[0].line, 1);
		assert.equal(supers.items[0].column, 18);
		assert.match(supers.items[0].text, /BaseService/);

		await session.typeHierarchy('subtypes');
		await session.client.request('nvim_eval', ['1']);
		const subs = referenceUpdates.at(-1)!;
		assert.equal(subs.kind, 'subtypes');
		assert.equal(subs.items.length, 1);
		assert.equal(subs.items[0].line, 1);
		// Character 32 in UTF-16 after '😀' (2 UTF-16 units, 4 UTF-8 bytes) = byte column 35.
		assert.equal(subs.items[0].column, 35);

		await session.client.request('nvim_exec_lua', ['_G.__restore_nido_th_test()', []]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('callHierarchy and typeHierarchy handle vim.NIL entries and null selectionRange', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-hierarchy-nil-'));
	let session: Session | undefined;
	const referenceUpdates: ReferenceList[] = [];
	try {
		await writeFile(join(root, 'a.ts'), 'class A {}\nclass B extends A {}\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.references) {
				referenceUpdates.push(event.state.references);
			} else if (event.type === 'state' && event.state.references) {
				referenceUpdates.push(event.state.references);
			}
		});
		await session.attach(80, 24);
		await session.openFile('a.ts');

		await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local uri = vim.uri_from_bufnr(buf)
local original = vim.lsp.get_clients
local client = {
  id = 922,
  offset_encoding = 'utf-16',
  request = function(_, method, _, callback)
    if method == 'textDocument/prepareCallHierarchy' or method == 'textDocument/prepareTypeHierarchy' then
      callback(vim.NIL, { { name = 'A', uri = uri, range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 10 } } } })
    elseif method == 'callHierarchy/outgoingCalls' then
      callback(vim.NIL, {
        vim.NIL,
        {
          to = {
            name = 'B',
            uri = uri,
            range = { start = { line = 1, character = 6 }, ['end'] = { line = 1, character = 7 } },
            selectionRange = vim.NIL,
          },
          fromRanges = vim.NIL,
        },
      })
    elseif method == 'typeHierarchy/subtypes' then
      callback(vim.NIL, {
        vim.NIL,
        {
          name = 'B',
          uri = uri,
          range = { start = { line = 1, character = 6 }, ['end'] = { line = 1, character = 7 } },
          selectionRange = vim.NIL,
        },
      })
    end
    return true, 1
  end
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/prepareCallHierarchy'
      and filter.method ~= 'textDocument/prepareTypeHierarchy' then
    return {}
  end
  return { client }
end
_G.__restore_nido_nil_test = function() vim.lsp.get_clients = original end`,
			[]
		]);

		await session.callHierarchy('outgoing');
		await session.client.request('nvim_eval', ['1']);
		const calls = referenceUpdates.at(-1)!;
		assert.equal(calls.kind, 'outgoing calls');
		assert.equal(calls.error, '');
		assert.equal(calls.items.length, 1);
		assert.equal(calls.items[0].line, 2);
		assert.equal(calls.items[0].column, 7);

		await session.typeHierarchy('subtypes');
		await session.client.request('nvim_eval', ['1']);
		const subtypes = referenceUpdates.at(-1)!;
		assert.equal(subtypes.kind, 'subtypes');
		assert.equal(subtypes.error, '');
		assert.equal(subtypes.items.length, 1);
		assert.equal(subtypes.items[0].line, 2);
		assert.equal(subtypes.items[0].column, 7);

		await session.client.request('nvim_exec_lua', ['_G.__restore_nido_nil_test()', []]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
