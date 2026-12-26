import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import type { NidoEvent, SignatureHelpState } from '../src/shared/types';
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
  if filter and filter.method and filter.method ~= 'textDocument/codeAction' then return {} end
  return { mock_client }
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
  if filter and filter.method and filter.method ~= 'textDocument/codeAction' then return {} end
  return { mock_client }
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
		assert.equal(capturedRange.end.line, 1);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
