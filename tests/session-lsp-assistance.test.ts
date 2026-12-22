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
