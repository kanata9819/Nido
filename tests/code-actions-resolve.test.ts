import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import type { CodeActionItem } from '../src/shared/types';
import { removeSessionWorkspace } from './helpers/files';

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
