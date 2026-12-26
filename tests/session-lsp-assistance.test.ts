import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import type { CodeActionItem, NidoEvent, SignatureHelpState } from '../src/shared/types';
import { removeSessionWorkspace } from './helpers/files';

test('setInlayHints toggles vim.lsp.inlay_hint for attached supporting buffers', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-inlay-hints-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'const x = 1;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.ts');

		// Stub an attached LSP client supporting textDocument/inlayHint.
		await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local original = vim.lsp.get_clients
local client = {
  id = 910,
  offset_encoding = 'utf-16',
  supports_method = function(_, method)
    return method == 'textDocument/inlayHint'
  end,
  request = function(_, _, _, callback)
    callback(nil, {}, { client_id = 910, bufnr = buf })
    return true, 1
  end,
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/inlayHint' then
    return {}
  end
  return { client }
end
_G.__restore_nido_inlay_test = function() vim.lsp.get_clients = original end`,
			[]
		]);

		await session.setInlayHints(true);
		const enabledState = (await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
return {
  module = require('nido_inlay_hints').is_enabled(),
  lsp = vim.lsp.inlay_hint.is_enabled({ bufnr = buf }),
}`,
			[]
		])) as { module: boolean; lsp: boolean };
		assert.deepEqual(enabledState, { module: true, lsp: true });

		await session.setInlayHints(false);
		const disabledState = (await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local res = {
  module = require('nido_inlay_hints').is_enabled(),
  lsp = vim.lsp.inlay_hint.is_enabled({ bufnr = buf }),
}
_G.__restore_nido_inlay_test()
return res`,
			[]
		])) as { module: boolean; lsp: boolean };
		assert.deepEqual(disabledState, { module: false, lsp: false });
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_signature emits normalized signatureHelp events and clears cleanly', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-signature-help-'));
	let session: Session | undefined;
	const signatureEvents: (SignatureHelpState | null)[] = [];
	try {
		await writeFile(join(root, 'sample.ts'), 'greet("hi", 1);\n');
		session = await Session.create(root, (event: NidoEvent) => {
			if (event.type === 'signatureHelp') {
				signatureEvents.push(event.signature);
			}
		});
		await session.attach(80, 24);
		await session.openFile('sample.ts');

		await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local original = vim.lsp.get_clients
local client = {
  id = 911,
  offset_encoding = 'utf-16',
  server_capabilities = {
    signatureHelpProvider = { triggerCharacters = { '(', ',' } },
  },
  supports_method = function(_, method)
    return method == 'textDocument/signatureHelp'
  end,
  request = function(_, method, _, callback)
    if method == 'textDocument/signatureHelp' then
      callback(nil, {
        activeSignature = 0,
        activeParameter = 1,
        signatures = {
          {
            label = 'greet(name: string, count: number): void',
            documentation = { kind = 'markdown', value = 'Greets a user.' },
            parameters = {
              { label = 'name: string', documentation = 'Target name' },
              { label = { 20, 33 }, documentation = { kind = 'plaintext', value = 'Repeat count' } },
            },
          },
        },
      }, { client_id = 911, bufnr = buf })
    end
    return true, 1
  end,
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/signatureHelp' then
    return {}
  end
  return { client }
end
require('nido_signature').show(false)
require('nido_signature').clear()
vim.lsp.get_clients = original`,
			[]
		]);

		// Allow RPC notifications to flush through SessionEvents.
		await session.client.request('nvim_eval', ['1']);

		assert.equal(signatureEvents.length, 2);
		assert.deepEqual(signatureEvents[0], {
			activeSignature: 0,
			activeParameter: 1,
			signatures: [
				{
					label: 'greet(name: string, count: number): void',
					documentation: 'Greets a user.',
					parameters: [
						{ label: 'name: string', documentation: 'Target name' },
						{ label: [20, 33], documentation: 'Repeat count' }
					]
				}
			]
		});
		assert.equal(signatureEvents[1], null);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_code_actions sorts, resolves, applies edits/commands, and clears cleanly', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-code-actions-'));
	let session: Session | undefined;
	const actionEvents: { generation: number; items: unknown[] }[] = [];
	try {
		await writeFile(join(root, 'sample.ts'), 'const x = 1;\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'codeActions') {
				actionEvents.push({ generation: event.generation, items: event.items });
			}
		});
		await session.openFile('sample.ts');
		const result = await session.client.request('nvim_exec_lua', [
			`
local ca = require('nido_code_actions')
local buf = vim.api.nvim_get_current_buf()
local original_clients, original_get_by_id, original_req_all, original_apply =
  vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all, vim.lsp.util.apply_workspace_edit
local applied_edits, exec_cmds = {}, {}
local mock_client = {
  id = 99,
  offset_encoding = 'utf-16',
  supports_method = function(_, method)
    return method == 'textDocument/codeAction' or method == 'codeAction/resolve'
  end,
  request = function(_, method, params, cb)
    if method == 'codeAction/resolve' then
      cb(nil, {
        title = params.title,
        edit = { changes = {} },
        command = { command = 'test.fix', arguments = { 1 } },
      })
    end
  end,
  exec_cmd = function(_, cmd)
    exec_cmds[#exec_cmds + 1] = cmd
  end,
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/codeAction' then return { mock_client } end
  return {}
end
vim.lsp.get_client_by_id = function(id) return id == 99 and mock_client or nil end
vim.lsp.util.apply_workspace_edit = function(edit) applied_edits[#applied_edits + 1] = edit end
vim.lsp.buf_request_all = function(_, _, _, cb)
  cb({
    [99] = {
      result = {
        { title = 'Extract function', kind = 'refactor.extract' },
        { title = 'Import missing symbol', kind = 'quickfix', isPreferred = true },
        { title = 'Disabled fix', kind = 'quickfix', disabled = { reason = 'Not applicable' } },
      },
    },
  })
end
local gen
local orig_notify = vim.rpcnotify
vim.rpcnotify = function(ch, method, ...)
  if method == 'nido:codeActions' then
    local g = select(1, ...)
    if g and g > 0 then gen = g end
  end
  return orig_notify(ch, method, ...)
end
ca.show()
vim.rpcnotify = orig_notify
assert(type(gen) == 'number', 'ca.show() must emit generation')
-- Apply disabled item (index 2) does nothing; apply preferred item (sorted to index 1) resolves and executes.
ca.apply(2, gen)
assert(#applied_edits == 0 and #exec_cmds == 0, 'disabled action must not apply')
ca.apply(1, gen)
assert(#applied_edits == 1 and #exec_cmds == 1 and exec_cmds[1].command == 'test.fix',
  'preferred quickfix must resolve edit and command')
vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all, vim.lsp.util.apply_workspace_edit =
  original_clients, original_get_by_id, original_req_all, original_apply
return true
`,
			[]
		]);
		assert.equal(result, true);
		await session.client.request('nvim_eval', ['1']);
		assert.equal(actionEvents.length, 2);
		assert.equal(actionEvents[0].items.length, 3);
		assert.deepEqual(
			(actionEvents[0].items as { title: string; isPreferred: boolean }[]).map((i) => ({
				title: i.title,
				isPreferred: i.isPreferred
			})),
			[
				{ title: 'Import missing symbol', isPreferred: true },
				{ title: 'Disabled fix', isPreferred: false },
				{ title: 'Extract function', isPreferred: false }
			]
		);
		assert.equal(actionEvents[1].items.length, 0);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_references.link_at ignores Japanese punctuation and definition_at exits Insert mode', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-ctrl-link-utf8-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'const value = foo（bar）；\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.ts');
		await session.input('i');

		const result = (await session.client.request('nvim_exec_lua', [
			`
local refs = require('nido_references')
local orig_clients = vim.lsp.get_clients
local orig_go_to = refs.go_to
local jumped = 0
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/definition' then return {} end
  return { { id = 1, offset_encoding = 'utf-16' } }
end
refs.go_to = function() jumped = jumped + 1 end

-- 'foo' starts at col 14 (0-based), '（' starts at col 17 (0-based).
local sp_foo = vim.fn.screenpos(0, 1, 15)
local linked_foo = refs.link_at(sp_foo.row - 1, sp_foo.col - 1)
local sp_punct = vim.fn.screenpos(0, 1, 18)
local linked_punct = refs.link_at(sp_punct.row - 1, sp_punct.col - 1)

assert(vim.fn.mode(1):sub(1, 1) == 'i', 'Expected insert mode before definition_at')
refs.definition_at(sp_foo.row - 1, sp_foo.col - 1)
local mode_after = vim.fn.mode(1)

vim.lsp.get_clients = orig_clients
refs.go_to = orig_go_to
return { linked_foo = linked_foo, linked_punct = linked_punct, mode_after = mode_after, jumped = jumped }
`,
			[]
		])) as { linked_foo: boolean; linked_punct: boolean; mode_after: string; jumped: number };

		assert.equal(result.linked_foo, true);
		assert.equal(result.linked_punct, false);
		assert.equal(result.mode_after, 'n');
		assert.equal(result.jumped, 1);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_code_actions.show sends Visual selection range to textDocument/codeAction', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-code-actions-visual-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.ts');
		await session.input('ggVj');

		const capturedRange = (await session.client.request('nvim_exec_lua', [
			`
local ca = require('nido_code_actions')
local orig_clients, orig_req_all = vim.lsp.get_clients, vim.lsp.buf_request_all
local mock_client = { id = 77, offset_encoding = 'utf-16', supports_method = function() return false end }
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/codeAction' then return { mock_client } end
  return {}
end
local range
vim.lsp.buf_request_all = function(_, _, make_params, cb)
  local params = make_params(mock_client)
  range = params.range
  cb({ [77] = { result = {} } })
end
ca.show()
vim.lsp.get_clients, vim.lsp.buf_request_all = orig_clients, orig_req_all
return range
`,
			[]
		])) as {
			start: { line: number; character: number };
			end: { line: number; character: number };
		};

		assert.equal(capturedRange.start.line, 0);
		assert.equal(capturedRange.start.character, 0);
		assert.equal(capturedRange.end.line, 1);
		assert.equal(capturedRange.end.character, 12);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_code_actions preserves documentChanges version=null and action.data on resolve', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-code-actions-null-ver-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'const x = 1;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.ts');

		const result = (await session.client.request('nvim_exec_lua', [
			`
local ca = require('nido_code_actions')
local buf = vim.api.nvim_get_current_buf()
local uri = vim.uri_from_bufnr(buf)
local orig_clients, orig_by_id, orig_req_all = vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all
local resolve_saw_null = false
local mock_client = {
  id = 88,
  offset_encoding = 'utf-16',
  flags = {},
  supports_method = function(_, method) return method == 'codeAction/resolve' end,
  request = function(_, method, params, cb)
    if method == 'codeAction/resolve' then
      resolve_saw_null = type(params.data) == 'table' and params.data.keepNull == vim.NIL
      cb(nil, {
        title = params.title,
        edit = {
          documentChanges = {
            {
              textDocument = { uri = uri, version = vim.NIL },
              edits = {
                { range = { start = { line = 0, character = 6 }, ['end'] = { line = 0, character = 7 } }, newText = 'y' }
              }
            }
          }
        }
      })
    end
    return true, 1
  end,
  exec_cmd = function() end
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/codeAction' then return { mock_client } end
  return {}
end
vim.lsp.get_client_by_id = function(id)
  return id == 88 and mock_client or orig_by_id(id)
end
vim.lsp.buf_request_all = function(_, _, _, cb)
  cb({
    [88] = {
      result = {
        { title = 'Rename x to y', kind = 'quickfix', data = { keepNull = vim.NIL } }
      }
    }
  })
end
ca.show()
for g = 1, 5 do
  ca.apply(1, g)
end
vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all = orig_clients, orig_by_id, orig_req_all
return {
  line = vim.api.nvim_buf_get_lines(buf, 0, 1, false)[1],
  resolveSawNull = resolve_saw_null
}
`,
			[]
		])) as { line: string; resolveSawNull: boolean };

		assert.equal(result.resolveSawNull, true);
		assert.equal(result.line, 'const y = 1;');
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_references.definition_at exits Visual mode, nido_signature ignores retriggerCharacters from idle, and nido_text_edits avoids EOF blank line', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-lsp-misc-fixes-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.ts'), 'const foo = 1;\nfoo;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.ts');

		const checks = (await session.client.request('nvim_exec_lua', [
			`
local refs = require('nido_references')
local orig_clients, orig_goto = vim.lsp.get_clients, refs.go_to
local jumped = 0
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/definition' then return { { id = 1 } } end
  if filter and filter.method == 'textDocument/signatureHelp' then
    return {
      {
        id = 2,
        server_capabilities = {
          signatureHelpProvider = { triggerCharacters = { '(' }, retriggerCharacters = { ')' } }
        }
      }
    }
  end
  return orig_clients(filter)
end
refs.go_to = function() jumped = jumped + 1 end
vim.api.nvim_win_set_cursor(0, { 2, 0 })
vim.cmd('normal! v')
local pos = vim.fn.screenpos(0, 2, 1)
assert(refs.definition_at(pos.row - 1, pos.col - 1), 'definition_at should succeed from Visual mode')
local mode_after = vim.fn.mode(1)
refs.go_to = orig_goto

local sig = require('nido_signature')
sig.clear()
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'fn()' })
vim.api.nvim_win_set_cursor(0, { 1, 4 })
local retrigger_triggered = false
local orig_req = vim.lsp.buf_request_all
vim.lsp.buf_request_all = function(_, method)
  if method == 'textDocument/signatureHelp' then retrigger_triggered = true end
end
vim.api.nvim_exec_autocmds('TextChangedI', { buffer = 0 })
vim.wait(100)
vim.lsp.buf_request_all = orig_req
vim.lsp.get_clients = orig_clients

require('nido_text_edits')
local buf = vim.api.nvim_create_buf(false, true)
vim.api.nvim_buf_set_lines(buf, 0, -1, false, { 'foo', 'bar' })
vim.lsp.util.apply_text_edits({
  { range = { start = { line = 0, character = 0 }, ['end'] = { line = 1, character = 999999 } }, newText = 'foo\\nbar\\n' }
}, buf, 'utf-16')
local edited = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
vim.api.nvim_buf_delete(buf, { force = true })

return {
  modeAfter = mode_after,
  jumped = jumped,
  retriggerTriggered = retrigger_triggered,
  edited = edited
}
`,
			[]
		])) as {
			modeAfter: string;
			jumped: number;
			retriggerTriggered: boolean;
			edited: string[];
		};

		assert.equal(checks.modeAfter, 'n');
		assert.equal(checks.jumped, 1);
		assert.equal(checks.retriggerTriggered, false);
		assert.deepEqual(checks.edited, ['foo', 'bar']);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('codeActions apply skips resolve for raw Command and ignores stale resolve edits', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-code-actions-resolve-'));
	let session: Session | undefined;
	const codeActionUpdates: { generation: number; items: CodeActionItem[] }[] = [];
	try {
		await writeFile(join(root, 'main.ts'), 'const value = 1;\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'codeActions') {
				codeActionUpdates.push({ generation: event.generation, items: event.items });
			}
		});
		await session.attach(80, 24);
		await session.openFile('main.ts');

		await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
local uri = vim.uri_from_bufnr(buf)
local orig_get_clients = vim.lsp.get_clients
local orig_get_client = vim.lsp.get_client_by_id
_G.__ca_test = { resolved = 0, executed = {}, pending_resolve = nil }
local client = {
  id = 941,
  offset_encoding = 'utf-16',
  flags = {},
  server_capabilities = {},
  is_stopped = function() return false end,
  supports_method = function(_, method)
    return method == 'textDocument/codeAction' or method == 'codeAction/resolve'
  end,
  exec_cmd = function(_, cmd)
    table.insert(_G.__ca_test.executed, cmd.command)
  end,
  request = function(_, method, params, callback, bufnr)
    local ctx = { bufnr = bufnr or buf, client_id = 941, method = method }
    if method == 'textDocument/codeAction' then
      callback(nil, {
        { title = 'Run raw command', command = 'test.rawCmd' },
        { title = 'Deferred edit', kind = 'quickfix', data = { id = 1 } },
      }, ctx)
    elseif method == 'codeAction/resolve' then
      _G.__ca_test.resolved = _G.__ca_test.resolved + 1
      _G.__ca_test.pending_resolve = function()
        callback(nil, {
          title = params.title,
          edit = {
            changes = {
              [uri] = {
                {
                  range = { start = { line = 0, character = 0 }, ['end'] = { line = 0, character = 5 } },
                  newText = 'let',
                },
              },
            },
          },
        }, ctx)
      end
    end
    return true, 1
  end,
}
vim.lsp.get_clients = function(filter)
  if filter and filter.method and filter.method ~= 'textDocument/codeAction' then
    return {}
  end
  return { client }
end
require('vim.lsp._changetracking').init(client, buf)
vim.lsp.get_client_by_id = function(id)
  if id == 941 then return client end
  return orig_get_client(id)
end
_G.__ca_restore = function()
  vim.lsp.get_clients = orig_get_clients
  vim.lsp.get_client_by_id = orig_get_client
end`,
			[]
		]);

		// 1. Raw Command executes directly without calling codeAction/resolve.
		await session.codeActions();
		await session.client.request('nvim_eval', ['1']);
		const list1 = codeActionUpdates.at(-1);
		assert.ok(list1 && list1.items.length === 2);
		const rawIdx = list1.items.find((item) => item.title === 'Run raw command')!.index;
		await session.applyCodeAction(rawIdx, list1.generation);
		await session.client.request('nvim_eval', ['1']);

		const afterRaw = (await session.client.request('nvim_exec_lua', [
			'return _G.__ca_test',
			[]
		])) as { resolved: number; executed: string[] };
		assert.equal(afterRaw.resolved, 0);
		assert.deepEqual(afterRaw.executed, ['test.rawCmd']);

		// 2. Stale resolve callback after buffer edit does not overwrite user's edit.
		await session.codeActions();
		await session.client.request('nvim_eval', ['1']);
		const list2 = codeActionUpdates.at(-1)!;
		const deferredIdx = list2.items.find((item) => item.title === 'Deferred edit')!.index;
		await session.applyCodeAction(deferredIdx, list2.generation);
		await session.client.request('nvim_exec_lua', [
			`vim.api.nvim_buf_set_lines(0, 0, 1, false, { 'const editedByUser = 2;' })
_G.__ca_test.pending_resolve()`,
			[]
		]);
		const staleLines = (await session.client.request('nvim_buf_get_lines', [
			0,
			0,
			-1,
			false
		])) as string[];
		assert.deepEqual(staleLines, ['const editedByUser = 2;']);

		// 3. Unchanged buffer applies resolved workspaceEdit.
		await session.codeActions();
		await session.client.request('nvim_eval', ['1']);
		const list3 = codeActionUpdates.at(-1)!;
		const deferredIdx3 = list3.items.find((item) => item.title === 'Deferred edit')!.index;
		await session.applyCodeAction(deferredIdx3, list3.generation);
		await session.client.request('nvim_exec_lua', ['_G.__ca_test.pending_resolve()', []]);
		const appliedLines = (await session.client.request('nvim_buf_get_lines', [
			0,
			0,
			-1,
			false
		])) as string[];
		assert.deepEqual(appliedLines, ['let editedByUser = 2;']);

		await session.client.request('nvim_exec_lua', ['_G.__ca_restore()', []]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
