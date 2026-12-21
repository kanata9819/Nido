import { removeSessionWorkspace } from './helpers/files';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
	mkdtemp,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/main/session/session';
import { neovimBundle } from '../src/main/neovim/neovimBundle';
import type { NidoEvent } from '../src/shared/types';
import { SessionFiles } from '../src/main/session/sessionFiles';
import { neovimError } from '../src/main/session/sessionClient';

// The neovim package replaces console methods for the process when its logger is created.
const consoleAtStart = { ...console };

// A definition server for the real vim.lsp.buf.definition() request/response path.
// Each test supplies the locations and controls when its reply arrives.
function definitionClient(request: string): string {
	return `local get_clients, get_client = vim.lsp.get_clients, vim.lsp.get_client_by_id
local client = { id = 901, offset_encoding = 'utf-16',
  supports_method = function(_, method) return method == 'textDocument/definition' end }
function client:request(_, _, callback, buffer)
  local function respond(location)
    callback(nil, location, {client_id=self.id, bufnr=buffer})
  end
  ${request}
  return true, 1
end
vim.lsp.get_clients = function(opts)
  if opts and opts.bufnr and (not opts.method or opts.method == 'textDocument/definition') then
    return {client}
  end
  return get_clients(opts)
end
vim.lsp.get_client_by_id = function(id)
  if id == client.id then return client end
  return get_client(id)
end`;
}

async function referenceTo(session: Session, path: string, line = 1): Promise<void> {
	await session.client.request('nvim_exec_lua', [
		`local target, line = ...
local original = vim.lsp.get_clients
vim.lsp.get_clients = function(options)
  if options and options.method == 'textDocument/references' then
    return {{offset_encoding='utf-16', request=function(_, _, _, callback)
      callback(nil, {{uri=vim.uri_from_fname(target), range={start={line=line,character=0}, ['end']={line=line,character=1}}}})
      return true, 1
    end}}
  end
  return original(options)
end
require('nido_references').find()
vim.lsp.get_clients = original`,
		[path, line - 1]
	]);
	await session.client.request('nvim_eval', ['1']);
	assert.equal(session.state.references?.items.length, 1);
}

test("Neovim's grr and gri use Nido's panels in language server buffers", async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-lsp-keys-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.txt'), 'value\n');
		session = await Session.create(root, () => {});
		await session.openFile('sample.txt');
		const mappings = await session.client.request('nvim_exec_lua', [
			`local buf = vim.api.nvim_get_current_buf()
vim.api.nvim_exec_autocmds('LspAttach', { buffer = buf, data = { client_id = 0 } })
local result = {}
for _, key in ipairs({ 'gr', 'grr', 'gI', 'gri' }) do
  local mapping = vim.fn.maparg(key, 'n', false, true)
  result[#result + 1] = { mapping.buffer, type(mapping.callback) }
end
return result`,
			[]
		]);
		assert.deepEqual(mappings, [
			[1, 'function'],
			[1, 'function'],
			[1, 'function'],
			[1, 'function']
		]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('a delayed definition jump uses its original window and Ctrl+T returns to the caller', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-definition-window-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'caller.txt'), 'first\n  call()\n');
		const target = join(root, 'target.txt');
		await writeFile(target, ' value\n');
		session = await Session.create(root, () => {});
		await session.openFile('caller.txt');
		const jump = await session.client.request('nvim_exec_lua', [
			`local api = vim.api
local win, buf = api.nvim_get_current_win(), api.nvim_get_current_buf()
api.nvim_win_set_cursor(win, { 2, 2 })
api.nvim_exec_autocmds('LspAttach', { buffer = buf, data = { client_id = 0 } })
local reply
${definitionClient('reply = respond')}
vim.fn.maparg('gd', 'n', false, true).callback()

vim.cmd.vnew()
local other_win, other_buf = api.nvim_get_current_win(), api.nvim_get_current_buf()
local position = { line = 0, character = 1 }
reply({ uri = vim.uri_from_fname(...), range = { start = position, ['end'] = position } })
assert(api.nvim_get_current_win() == other_win and api.nvim_get_current_buf() == other_buf,
  'The definition jump changed the focused split')
return api.nvim_win_call(win, function()
  local file = vim.fn.expand('%:t')
  local cursor = api.nvim_win_get_cursor(win)
  vim.cmd('normal! ' .. string.char(20))
  return { file, cursor, api.nvim_get_current_buf() == buf, api.nvim_win_get_cursor(win) }
end)`,
			[target]
		]);
		assert.deepEqual(jump, ['target.txt', [1, 1], true, [2, 2]]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('gd on a function definition keeps the viewport still', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-definition-view-'));
	let session: Session | undefined;
	let scrolled = false;
	try {
		await writeFile(join(root, 'lib.rs'), '\n'.repeat(66) + 'fn hoge() {}\n' + '\n'.repeat(30));
		session = await Session.create(root, (event) => {
			if (event.type !== 'redraw') return;
			scrolled ||= event.events.some(
				([name, ...calls]) => name === 'grid_scroll' && calls.some((args) => args[5] !== 0)
			);
		});
		await session.attach(80, 30);
		await session.openFile('lib.rs');
		await session.client.request('nvim_exec_lua', [
			`vim.fn.winrestview({ topline = 60, lnum = 67, col = 5 })
vim.api.nvim_exec_autocmds('LspAttach', { buffer = 0, data = { client_id = 0 } })
${definitionClient(`local position = { line = 66, character = 3 }
  respond({ uri = vim.uri_from_bufnr(0), range = { start = position, ['end'] = position } })`)}`,
			[]
		]);
		assert.equal(await session.client.request('nvim_eval', ["line('w0')"]), 60);
		scrolled = false;
		await session.input('gd');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [67, 3]);
		assert.equal(await session.client.request('nvim_eval', ["line('w0')"]), 60);
		assert.equal(scrolled, false);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('gd to a far line of the same file appears as one centered frame without rereading the file', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-definition-frame-'));
	let session: Session | undefined;
	const frames: string[][] = [];
	let recording = false;
	try {
		await writeFile(
			join(root, 'lib.rs'),
			Array.from({ length: 400 }, (_, i) => `fn f${i}() {}`).join('\n')
		);
		session = await Session.create(root, (event) => {
			if (recording && event.type === 'redraw')
				frames.push(event.events.map(([name]) => name));
		});
		await session.attach(80, 30);
		await session.openFile('lib.rs');
		await session.client.request('nvim_exec_lua', [
			`vim.fn.winrestview({ topline = 1, lnum = 5, col = 3 })
vim.api.nvim_exec_autocmds('LspAttach', { buffer = 0, data = { client_id = 0 } })
${definitionClient(`local position = { line = 299, character = 3 }
  respond({ uri = vim.uri_from_bufnr(0), range = { start = position, ['end'] = position } })`)}`,
			[]
		]);
		const changedtick = await session.client.request('nvim_eval', ['b:changedtick']);
		recording = true;
		await session.input('gd');
		await session.client.request('nvim_eval', ['1']);
		recording = false;
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [300, 3]);
		assert.ok(Number(await session.client.request('nvim_eval', ["line('w0')"])) > 250);
		// The buffer was not edited again, which would drop its highlights until they returned.
		assert.equal(await session.client.request('nvim_eval', ['b:changedtick']), changedtick);
		const moves = frames.filter((names) => names.includes('nido_scroll'));
		assert.equal(moves.length, 1, JSON.stringify(frames));
		// The new rows, their centering offset and the cursor become visible together.
		for (const name of ['grid_line', 'nido_pixel_scroll', 'grid_cursor_goto']) {
			assert.ok(moves[0].includes(name), `${name} in ${moves[0].join(',')}`);
		}
		assert.ok(
			frames.every(
				(names) => names.includes('nido_scroll') || !names.includes('nido_pixel_scroll')
			),
			'no offset arrives in a frame of its own'
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('reference previews reload external changes without switching files or changing readonly', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reference-reload-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'caller.txt'), 'caller\n');
		const target = join(root, 'target.txt');
		await writeFile(target, 'before\n');
		session = await Session.create(root, () => {});
		await session.openFile('caller.txt');
		const active = await session.client.request('nvim_eval', ['bufnr()']);
		await referenceTo(session, target);
		const version = session.state.references!.version;
		const before = await session.previewReference(1, version);
		assert.equal(before.lines[0].map((span) => span.text).join(''), 'before');
		await session.client.request('nvim_exec_lua', [
			'vim.bo[vim.fn.bufnr(...)].readonly = true',
			[target]
		]);
		await writeFile(target, 'changed externally\n');
		const after = await session.previewReference(1, version);
		assert.equal(after.lines[0].map((span) => span.text).join(''), 'changed externally');
		assert.equal(await session.client.request('nvim_eval', ['bufnr()']), active);
		assert.equal(
			await session.client.request('nvim_exec_lua', [
				'return vim.bo[vim.fn.bufnr(...)].readonly',
				[target]
			]),
			true
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('reference previews and jumps clamp non-positive line and column bounds', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reference-bounds-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'caller.txt'), 'caller\n');
		const target = join(root, 'target.txt');
		await writeFile(target, 'first line\nsecond line\n');
		session = await Session.create(root, () => {});
		await session.openFile('target.txt');
		await session.openFile('caller.txt');
		await session.client.request('nvim_exec_lua', [
			`local target = ...
local original = vim.lsp.get_clients
vim.lsp.get_clients = function(options)
  if options and options.method == 'textDocument/references' then
    return {{offset_encoding='utf-8', request=function(_, _, _, callback)
      callback(nil, {
        {uri=vim.uri_from_fname(target), range={start={line=-20,character=0}, ['end']={line=-20,character=0}}},
        {uri=vim.uri_from_fname(target), range={start={line=-1,character=0}, ['end']={line=-1,character=0}}},
        {uri=vim.uri_from_fname(target), range={start={line=0,character=-1}, ['end']={line=0,character=0}}}
      })
      return true, 1
    end}}
  end
  return original(options)
end
require('nido_references').find()
vim.lsp.get_clients = original`,
			[target]
		]);
		await session.client.request('nvim_eval', ['1']);
		assert.equal(session.state.references?.items.length, 3);
		assert.ok(session.state.references!.items[0].line < 0);
		assert.equal(session.state.references!.items[1].line, 0);
		assert.equal(session.state.references!.items[2].column, 0);
		const version = session.state.references!.version;

		const farNegativePreview = await session.previewReference(1, version);
		assert.equal(farNegativePreview.first, 1);
		assert.equal(farNegativePreview.line, 1);
		assert.equal(farNegativePreview.lines[0].map((span) => span.text).join(''), 'first line');

		const zeroLinePreview = await session.previewReference(2, version);
		assert.equal(zeroLinePreview.first, 1);
		assert.equal(zeroLinePreview.line, 1);

		await session.openReference(2, version);
		assert.equal(await session.client.request('nvim_eval', ["expand('%:t')"]), 'target.txt');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 0]);

		await session.openFile('caller.txt');
		await session.openReference(3, version);
		assert.equal(await session.client.request('nvim_eval', ["expand('%:t')"]), 'target.txt');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 0]);

		// Also verify the single-result definition jump path clamps non-positive positions.
		await session.openFile('caller.txt');
		await session.client.request('nvim_exec_lua', [
			`local target = ...
vim.api.nvim_exec_autocmds('LspAttach', { buffer = 0, data = { client_id = 0 } })
${definitionClient(`local position = { line = -1, character = 0 }
  respond({ uri = vim.uri_from_fname(target), range = { start = position, ['end'] = position } })`)}
vim.fn.maparg('gd', 'n', false, true).callback()`,
			[target]
		]);
		assert.equal(await session.client.request('nvim_eval', ["expand('%:t')"]), 'target.txt');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [1, 0]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('reference previews preserve unsaved target text after the disk file changes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reference-draft-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'caller.txt'), 'caller\n');
		const target = join(root, 'target.txt');
		await writeFile(target, 'before\n');
		session = await Session.create(root, () => {});
		await session.openFile('caller.txt');
		const active = await session.client.request('nvim_eval', ['bufnr()']);
		await referenceTo(session, target);
		const version = session.state.references!.version;
		await session.previewReference(1, version);
		await session.client.request('nvim_exec_lua', [
			"vim.api.nvim_buf_set_lines(vim.fn.bufnr(...), 0, -1, false, {'unsaved target'})",
			[target]
		]);
		await writeFile(target, 'changed externally\n');
		const preview = await session.previewReference(1, version);
		assert.equal(preview.lines[0].map((span) => span.text).join(''), 'unsaved target');
		assert.equal(await session.client.request('nvim_eval', ['bufnr()']), active);
		assert.equal(await readFile(target, 'utf8'), 'changed externally\n');
		assert.equal(
			await session.client.request('nvim_exec_lua', [
				'return vim.bo[vim.fn.bufnr(...)].modified',
				[target]
			]),
			true
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('queued relative tab navigation uses the live buffer and custom tab order', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-tab-navigation-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		const buffers: number[] = [];
		for (const name of ['first.txt', 'second.txt', 'third.txt']) {
			await writeFile(join(root, name), name);
			await session.openFile(name);
			buffers.push((await session.client.request('nvim_eval', ['bufnr()'])) as number);
		}
		const [first, second, third] = buffers;
		await session.moveBuffer(third, second);
		await session.selectBuffer(first);
		await Promise.all([session.selectAdjacentBuffer(1), session.selectAdjacentBuffer(1)]);
		assert.equal(await session.client.request('nvim_eval', ['bufnr()']), second);
		await session.selectAdjacentBuffer(1);
		assert.equal(await session.client.request('nvim_eval', ['bufnr()']), first);
		await session.selectAdjacentBuffer(-1);
		assert.equal(await session.client.request('nvim_eval', ['bufnr()']), second);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test(':terminal returns to terminal-normal mode and closes after confirmation', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-terminal-tab-')));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'notes.txt'), 'saved\n');
		session = await Session.create(root, () => {});
		await session.openFile('notes.txt');
		await session.input(':terminal<CR>');
		assert.equal(await session.inputMode(), 'nt');
		const buffer = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.input('i');
		assert.equal(await session.inputMode(), 't');
		await session.input('<C-\\><C-n>');
		assert.equal(await session.inputMode(), 'nt');
		await session.input('f');
		assert.notEqual(await session.inputMode(), 'nt');
		await session.input('<Space>');
		assert.equal(await session.inputMode(), 'nt');
		assert.equal(await session.bufferCloseReason(buffer), 'terminal');
		await session.closeBuffer(buffer, true);
		assert.equal(await session.inputMode(), 'n');
		assert.equal(
			await session.client.request('nvim_buf_get_name', [0]),
			join(root, 'notes.txt')
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('file tabs reorder, reopen in their original positions and retain their cursor', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-tab-order-')));
	let session: Session | undefined;
	try {
		for (const name of ['first.txt', 'second.txt', 'third.txt']) {
			await writeFile(join(root, name), 'first line\nsecond line\nthird line\n');
		}
		session = await Session.create(root, () => {});
		const buffers: number[] = [];
		for (const name of ['first.txt', 'second.txt', 'third.txt']) {
			await session.openFile(name);
			buffers.push((await session.client.request('nvim_eval', ['bufnr()'])) as number);
		}
		const [first, second, third] = buffers;
		await session.moveBuffer(third, first);
		await session.client.request('nvim_eval', ['1']);
		assert.deepEqual(
			session.state.buffers.map((buffer) => buffer.id),
			[third, first, second]
		);
		assert.deepEqual(
			(await session.snapshot()).files.map((file) => file.path),
			['third.txt', 'first.txt', 'second.txt'].map((name) => join(root, name))
		);
		await assert.rejects(session.moveBuffer(first, 999999), /Invalid target buffer/);
		await assert.rejects(session.moveBuffer(999999, first), /Invalid buffer/);
		await session.selectBuffer(first);
		await session.client.request('nvim_win_set_cursor', [0, [3, 4]]);
		await session.closeBuffer(first);
		await session.reopenBuffer();
		await session.client.request('nvim_eval', ['1']);
		assert.deepEqual(
			session.state.buffers.map((buffer) => buffer.name),
			['third.txt', 'first.txt', 'second.txt'].map((name) => join(root, name))
		);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [3, 4]);
		const reopened = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.closeBuffer(third);
		await session.closeBuffer(reopened);
		await session.reopenBuffer();
		assert.equal(
			await session.client.request('nvim_buf_get_name', [0]),
			join(root, 'first.txt')
		);
		await session.reopenBuffer();
		assert.equal(
			await session.client.request('nvim_buf_get_name', [0]),
			join(root, 'third.txt')
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('reopening tabs preserves live edits, retries missing files and never restores discarded edits', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reopen-tab-'));
	let session: Session | undefined;
	try {
		const path = join(root, 'notes.txt');
		await writeFile(path, 'saved text\nsecond line\n');
		session = await Session.create(root, () => {});
		await session.openFile('notes.txt');
		let buffer = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.client.request('nvim_buf_set_lines', [buffer, 0, -1, false, ['discard me']]);
		await assert.rejects(session.closeBuffer(buffer), /unsaved changes/);
		await session.reopenBuffer();
		assert.deepEqual(await session.client.request('nvim_buf_get_lines', [0, 0, -1, false]), [
			'discard me'
		]);
		await session.closeBuffer(buffer, true);
		await rm(path);
		await assert.rejects(session.reopenBuffer(), /File is unavailable/);
		await writeFile(path, 'new disk text\n');
		await session.reopenBuffer();
		assert.deepEqual(await session.client.request('nvim_buf_get_lines', [0, 0, -1, false]), [
			'new disk text'
		]);
		buffer = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.closeBuffer(buffer);
		await session.openFile('notes.txt');
		const existing = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.client.request('nvim_buf_set_lines', [
			existing,
			0,
			-1,
			false,
			['keep live edits']
		]);
		await session.reopenBuffer();
		assert.equal(await session.client.request('nvim_eval', ['bufnr()']), existing);
		assert.deepEqual(await session.client.request('nvim_buf_get_lines', [0, 0, -1, false]), [
			'keep live edits'
		]);
		assert.equal((await session.snapshot()).files.length, 1);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('reopening skips missing closed files until they become available again', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reopen-missing-'));
	let session: Session | undefined;
	try {
		const missing = join(root, 'missing.txt');
		await writeFile(join(root, 'older.txt'), 'First line\nSecond line\n');
		await writeFile(missing, 'Missing file\n');
		session = await Session.create(root, () => {});
		for (const file of ['older.txt', 'missing.txt']) {
			await session.openFile(file, file === 'older.txt' ? 2 : 1, 2);
			const buffer = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
			await session.closeBuffer(buffer);
		}
		await rm(missing);

		await session.reopenBuffer();
		assert.equal(await session.client.request('nvim_get_current_line', []), 'Second line');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [2, 1]);
		await assert.rejects(session.reopenBuffer(), /File is unavailable: .*missing\.txt/);

		await writeFile(missing, 'Available again\n');
		await session.reopenBuffer();
		assert.equal(await session.client.request('nvim_get_current_line', []), 'Available again');
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('literal file names open, reopen and restore without selecting a pattern match', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-literal-buffer-')));
	const name = 'file[1].txt';
	let session: Session | undefined;
	let restored: Session | undefined;
	try {
		await writeFile(join(root, name), 'literal first\nliteral second\n');
		await writeFile(join(root, 'file1.txt'), 'other first\nother second\n');
		session = await Session.create(root, () => {});
		await session.openFile('file1.txt');
		await session.client.request('nvim_buf_set_lines', [0, 0, -1, false, ['keep this draft']]);
		await session.openFile(name, 2, 3);
		assert.equal(await session.client.request('nvim_buf_get_name', [0]), join(root, name));
		assert.equal(await session.client.request('nvim_get_current_line', []), 'literal second');
		await session.client.request('nvim_buf_set_lines', [0, 1, 2, false, ['literal edit']]);
		await session.openFile(name, 2, 3);
		assert.equal(await session.client.request('nvim_get_current_line', []), 'literal edit');
		await session.save();
		const buffer = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.closeBuffer(buffer);
		await session.reopenBuffer();
		assert.equal(await session.client.request('nvim_buf_get_name', [0]), join(root, name));
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [2, 2]);
		const snapshot = await session.snapshot();
		restored = await Session.create(root, () => {});
		assert.deepEqual(await restored.restore(snapshot), []);
		assert.equal(await restored.client.request('nvim_buf_get_name', [0]), join(root, name));
		await session.openFile('file1.txt');
		assert.equal(await session.client.request('nvim_get_current_line', []), 'keep this draft');
		assert.equal(
			await readFile(join(root, 'file1.txt'), 'utf8'),
			'other first\nother second\n'
		);
	} finally {
		await Promise.all([session?.stop(), restored?.stop()]);
		await removeSessionWorkspace(root);
	}
});

for (const navigation of ['selectBuffer', 'openFile', 'openReference', 'openProblem'] as const) {
	test(`${navigation} cannot redirect pending input or line-ending changes into another file`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-tab-input-order-'));
		let session: Session | undefined;
		let release!: (text: string) => void;
		const contents = new Promise<string>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const reading = new Promise<void>((resolve) => {
			entered = resolve;
		});
		try {
			await writeFile(join(root, 'first.txt'), 'first\n');
			await writeFile(join(root, 'second.txt'), 'second\n');
			session = await Session.create(root, () => {});
			await session.openFile('second.txt');
			const second = (await session.client.request('nvim_get_current_buf', [])) as number;
			if (navigation === 'openProblem') {
				await session.client.request('nvim_exec_lua', [
					"vim.diagnostic.set(vim.api.nvim_create_namespace('navigation-fixture'), 0, {{lnum=0,col=0,severity=1,message='Fixture diagnostic'}})",
					[]
				]);
				await session.client.request('nvim_eval', ['1']);
			}
			await session.openFile('first.txt');
			if (navigation === 'openReference') {
				await referenceTo(session, join(root, 'second.txt'));
			}
			await session.input('i');
			await session.inputMode();
			const pasting = session.paste(() => {
				entered();
				return contents;
			});
			await reading;
			const switching =
				navigation === 'selectBuffer'
					? session.selectBuffer(second)
					: navigation === 'openFile'
						? session.openFile('second.txt')
						: navigation === 'openReference'
							? session.openReference(1, session.state.references!.version)
							: session.openProblem(1, session.state.diagnosticsVersion!);
			const converting = session.setLineEnding('CRLF');
			await session.client.request('nvim_eval', ['1']);
			release('日本語<clipboard>');
			await Promise.all([pasting, switching, converting]);
			await session.input('<Esc>');
			await session.saveAll();
			assert.equal(
				await readFile(join(root, 'first.txt'), 'utf8'),
				'日本語<clipboard>first\n'
			);
			assert.equal(await readFile(join(root, 'second.txt'), 'utf8'), 'second\r\n');
			await assert.rejects(session.selectBuffer(1000000), /Invalid buffer/);
			await session.input('A!<Esc>');
			await session.save();
			assert.equal(await readFile(join(root, 'second.txt'), 'utf8'), 'second!\r\n');
		} finally {
			release('');
			await session?.stop();
			await removeSessionWorkspace(root);
		}
	});
}

for (const inspection of ['modified', 'bufferModified', 'closeBuffer', 'fileAction'] as const) {
	test(`${inspection} accounts for input already waiting on the clipboard`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-close-input-order-'));
		let session: Session | undefined;
		let release!: (text: string) => void;
		const contents = new Promise<string>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const reading = new Promise<void>((resolve) => {
			entered = resolve;
		});
		try {
			await writeFile(join(root, 'first.txt'), 'first\n');
			session = await Session.create(root, () => {});
			await session.openFile('first.txt');
			const buffer = (await session.client.request('nvim_get_current_buf', [])) as number;
			const pasting = session.paste(() => {
				entered();
				return contents;
			});
			await reading;
			const checking =
				inspection === 'closeBuffer'
					? assert.rejects(session.closeBuffer(buffer), /modified|changes/i)
					: inspection === 'fileAction'
						? assert.rejects(
								session.fileAction('delete', 'first.txt', '', (file) =>
									rename(file, join(root, 'trashed.txt'))
								),
								/unsaved changes/i
							)
						: inspection === 'modified'
							? session.modified()
							: session.bufferModified(buffer);
			void checking.catch(() => {});
			await new Promise((resolve) => setTimeout(resolve, 80));
			await session.client.request('nvim_eval', ['1']);
			release('日本語<clipboard>');
			await pasting;
			const result = await checking;
			if (inspection === 'modified' || inspection === 'bufferModified')
				assert.equal(result, true);
			assert.equal(
				await session.client.request('nvim_get_option_value', [
					'modified',
					{ buf: buffer }
				]),
				true
			);
			assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
			await session.save();
			assert.match(await readFile(join(root, 'first.txt'), 'utf8'), /日本語<clipboard>/);
		} finally {
			release('');
			await session?.stop();
			await removeSessionWorkspace(root);
		}
	});
}

test('reopening the active edited file preserves its draft, cursor and undo history', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reopen-draft-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'first.txt'), 'first\n');
		session = await Session.create(root, () => {});
		await session.openFile('first.txt');
		await session.input('A draft<Esc>');
		await session.inputMode();
		const cursor = await session.client.request('nvim_win_get_cursor', [0]);
		await session.openFile('first.txt');
		assert.equal(await session.client.request('nvim_get_current_line', []), 'first draft');
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), cursor);
		assert.equal(await session.modified(), true);
		await session.input('u');
		await session.save();
		assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'first\n');
		await writeFile(join(root, 'first.txt'), 'changed outside Nido\n');
		await session.openFile('first.txt');
		assert.equal(
			await session.client.request('nvim_get_current_line', []),
			'changed outside Nido'
		);
		assert.equal(await session.modified(), false);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('reference jumps retain their target after detached touchpad scrolling', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-reference-scroll-'));
	let session: Session | undefined;
	try {
		const source =
			Array.from({ length: 150 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
		await writeFile(join(root, 'first.txt'), source);
		session = await Session.create(root, () => {});
		await session.attach(80, 25);
		await session.openFile('first.txt');
		await referenceTo(session, join(root, 'first.txt'), 80);
		await session.input('10G0');
		await session.inputMode();
		await session.scroll(15.5, false, true);
		await session.openReference(1, session.state.references!.version);
		assert.deepEqual(await session.client.request('nvim_win_get_cursor', [0]), [80, 0]);
		await session.input('ix<Esc>');
		await session.save();
		assert.equal(
			await readFile(join(root, 'first.txt'), 'utf8'),
			source.replace('line 80\n', 'xline 80\n')
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test(
	'pending Vim commands cannot trap tab operations or the following Escape key',
	{ timeout: 15000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-pending-editor-command-'));
		let session: Session | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await writeFile(join(root, 'first.txt'), 'first\n');
			session = await Session.create(root, () => {});
			await session.openFile('first.txt');
			const current = session;
			const buffer = (await current.client.request('nvim_exec_lua', [
				'return vim.api.nvim_get_current_buf()',
				[]
			])) as number;
			const operations = [
				() => current.selectBuffer(buffer),
				() => current.openFile('first.txt'),
				() => current.modified(),
				() => current.bufferModified(buffer),
				() => current.closeBuffer(buffer),
				() => current.setLineEnding('CRLF'),
				() => current.openReference(1, 1),
				() => current.openProblem(1, 1),
				() => current.openSymbol(1, 1)
			];
			for (const keys of ['r', 'f', 'g']) {
				for (const operation of operations) {
					const input = current.input(keys);
					const rejected = assert.rejects(
						operation(),
						/Finish the current Neovim command/
					);
					const escaping = current.input('<Esc>');
					await Promise.race([
						Promise.all([input, rejected, escaping]),
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() =>
									reject(
										new Error('A pending Vim command trapped editor input.')
									),
								2000
							);
						})
					]);
					clearTimeout(timer);
					assert.equal(await current.inputMode(), 'n');
				}
			}
			await current.input('R');
			await current.selectBuffer(buffer);
			await current.input('<Esc>');
			assert.equal(await current.modified(), false);
		} finally {
			clearTimeout(timer);
			await session?.client.request('nvim_input', ['<Esc>']).catch(() => {});
			await session?.stop();
			await removeSessionWorkspace(root);
		}
	}
);

test(
	'scrolling, clicking, pasting or Ctrl+N while a command waits for its key keeps the editor responsive',
	{ timeout: 60000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-pending-key-'));
		let session: Session | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await writeFile(join(root, 'lines.txt'), 'one\ntwo\nthree\n');
			session = await Session.create(root, () => {});
			await session.openFile('lines.txt');
			const current = session;
			const line = (): Promise<unknown> =>
				current.client.request('nvim_get_current_line', []);
			const actions = {
				scroll: () => current.scroll(1),
				'pixel scroll': () => current.scroll(0.5, true, true),
				click: () => current.click(0, 0),
				'Ctrl+N': () => current.input('<C-n>'),
				'completion item': () => current.selectCompletion(0),
				// Pasted text would complete the command instead, so the paste is refused.
				paste: () =>
					assert.rejects(
						current.paste('xyz'),
						/Finish the current Neovim command before pasting/
					)
			};
			// r, g, z and Ctrl+W wait for their next key; Ctrl+V does so in Insert mode.
			for (const keys of ['r', 'g', 'z', '<C-w>', 'i<C-v>']) {
				for (const [name, action] of Object.entries(actions)) {
					await current.input('<Esc>gg0');
					await current.input(keys);
					await Promise.race([
						// Ctrl+V inserts the first Escape; the second leaves Insert mode.
						Promise.all([action(), current.input('<Esc><Esc>')]),
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() => reject(new Error(`${keys} then ${name} stopped the editor.`)),
								2000
							);
						})
					]);
					clearTimeout(timer);
					assert.equal(await current.inputMode(), 'n', `${keys} then ${name}`);
				}
			}
			// Ctrl+W Ctrl+N opened a new window, as it should; Ctrl+V inserted Escapes.
			await current.client.request('nvim_command', ['only!']);
			await current.openFile('lines.txt');
			await current.client.request('nvim_command', ['edit!']);
			// Ctrl+N still completes the command that waits for it.
			await current.input('<Esc>gg0r');
			await current.input('<C-n>');
			assert.equal(await line(), '\x0ene');
			await current.input('u');
			assert.equal(await line(), 'one');
		} finally {
			clearTimeout(timer);
			await session?.client.request('nvim_input', ['<Esc>']).catch(() => {});
			await session?.stop();
			await removeSessionWorkspace(root);
		}
	}
);

test('a workspace coming back into focus reloads files changed by another program', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-focus-reload-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'notes.txt'), 'before\n');
		session = await Session.create(root, () => {});
		const current = session;
		const line = (): Promise<unknown> => current.client.request('nvim_get_current_line', []);
		// Focus requested before the UI attaches is reported once it does.
		current.setFocus(true);
		await current.attach(80, 24);
		await current.openFile('notes.txt');
		const events = (): Promise<unknown> =>
			current.client.request('nvim_exec_lua', ['return _G.focus_events', []]);
		await current.client.request('nvim_exec_lua', [
			`_G.focus_events = {}
      vim.api.nvim_create_autocmd({'FocusGained', 'FocusLost'}, {callback=function(event)
        table.insert(_G.focus_events, event.event)
      end})`,
			[]
		]);
		current.setFocus(false);
		// Neovim compares timestamps in whole seconds, and on FocusGained it checks files
		// only when it last did so more than two seconds ago, here when the UI attached.
		await new Promise((resolve) => setTimeout(resolve, 2100));
		await writeFile(join(root, 'notes.txt'), 'after\n');
		await current.input('0');
		assert.equal(await line(), 'before', 'only focus should prompt the reload');
		current.setFocus(true);
		// Repeating a state sends nothing.
		current.setFocus(true);
		for (let attempt = 0; attempt < 100 && (await line()) !== 'after'; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(await line(), 'after');
		assert.deepEqual(await events(), ['FocusLost', 'FocusGained']);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('files whose names hold $, #, % or spaces open and save under their own name', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-special-names-')));
	// A variable Neovim inherits: ":edit" used to expand it inside a file name.
	process.env.NIDO_TEST_EXPANDED = 'expanded';
	let session: Session | undefined;
	try {
		const names = [
			'first $NIDO_TEST_EXPANDED.txt',
			'a#b%c.txt',
			'crlf $NIDO_TEST_EXPANDED.txt'
		];
		for (const name of names) {
			await writeFile(join(root, name), name.startsWith('crlf') ? 'one\r\ntwo\r\n' : 'one\n');
		}
		session = await Session.create(root, () => {});
		const current = session;
		await current.attach(80, 24);
		const buffer = (): Promise<unknown> =>
			current.client.request('nvim_exec_lua', [
				`return {name=vim.api.nvim_buf_get_name(0), line=vim.api.nvim_get_current_line(),
          format=vim.bo.fileformat, binary=vim.bo.binary}`,
				[]
			]);
		// The first file names the empty start-up buffer; later ones are added.
		for (const name of names) {
			await current.openFile(name);
			assert.deepEqual(await buffer(), {
				name: join(root, name),
				line: 'one',
				format: name.startsWith('crlf') ? 'dos' : 'unix',
				binary: false
			});
			await current.input('Ax<Esc>');
			await current.save();
			assert.equal(
				await readFile(join(root, name), 'utf8'),
				name.startsWith('crlf') ? 'onex\r\ntwo\r\n' : 'onex\n'
			);
		}
		// Reopening a listed buffer by its name returns to it.
		await current.openFile(names[0]);
		assert.equal(((await buffer()) as { name: string }).name, join(root, names[0]));
		assert.deepEqual(
			(await readdir(root)).sort(),
			[...names].sort(),
			'no file may be written under an expanded name'
		);
	} finally {
		delete process.env.NIDO_TEST_EXPANDED;
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('closing a workspace cancels in-flight filesystem searches', { timeout: 15000 }, async () => {
	const session = await Session.create(process.cwd(), () => {});
	const files = SessionFiles.prototype.files;
	let release!: () => void;
	let entered!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	try {
		SessionFiles.prototype.files = async () => {
			entered();
			await gate;
			return [{ name: 'late.txt', path: 'late.txt', directory: false }];
		};
		const searching = session.findFiles('late');
		await started;
		await session.stop();
		release();
		assert.deepEqual(await searching, []);
	} finally {
		release();
		SessionFiles.prototype.files = files;
		await session.stop();
	}
});

test(
	'closing during terminal creation waits for child cleanup and rejects later opens',
	{ timeout: 15000 },
	async () => {
		const session = await Session.create(process.cwd(), () => {});
		const originalCreate = Session.create;
		let child: Session | undefined;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			Session.create = async (...args) => {
				child = await originalCreate(...args);
				await gate;
				return child;
			};
			const opening = assert.rejects(session.openTerminal('auto'), /Workspace was closed/);
			for (let i = 0; !child && i < 100; i++)
				await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(child);
			let childClosed = false;
			child.process.once('close', () => {
				childClosed = true;
			});
			const stopping = session.stop();
			release();
			await Promise.all([opening, stopping]);
			assert.equal(childClosed, true);
			await assert.rejects(session.openTerminal('auto'), /Workspace was closed/);
		} finally {
			release();
			Session.create = originalCreate;
			await session.stop();
			await child?.stop();
		}
	}
);

test(
	'closeTerminal cancels and awaits an in-flight terminal startup',
	{ timeout: 15000 },
	async () => {
		const session = await Session.create(process.cwd(), () => {});
		const originalCreate = Session.create;
		let child: Session | undefined;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			Session.create = async (...args) => {
				child = await originalCreate(...args);
				await gate;
				return child;
			};
			const opening = assert.rejects(session.openTerminal('auto'), /Terminal was closed/);
			for (let i = 0; !child && i < 100; i++)
				await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(child);
			let childClosed = false;
			child.process.once('close', () => {
				childClosed = true;
			});
			const closing = session.closeTerminal();
			release();
			await Promise.all([opening, closing]);
			assert.equal(childClosed, true);
			assert.equal(session.terminal, undefined);
			assert.equal(session.workspace.terminalId, undefined);
		} finally {
			release();
			Session.create = originalCreate;
			await session.stop();
			await child?.stop();
		}
	}
);

test(
	'unexpected Neovim exit rejects pending and subsequent requests',
	{ timeout: 15000 },
	async () => {
		const session = await Session.create(process.cwd(), () => {});
		try {
			const pending = assert.rejects(
				session.client.request('nvim_exec_lua', ['vim.wait(10000)', []]),
				/session is closed/
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			const closed = once(session.process, 'close');
			session.process.kill();
			await closed;
			await pending;
			await assert.rejects(session.client.request('nvim_eval', ['1']), /session is closed/);
			await assert.rejects(session.input('ihello'), /session is closed/);
			await assert.rejects(session.setClipboardSharing(true), /session is closed/);
		} finally {
			await session.stop();
		}
	}
);

test(
	'starting a workspace leaves the console of the process in place',
	{ timeout: 15000 },
	async () => {
		const session = await Session.create(process.cwd(), () => {});
		try {
			// Handles such as this buffer are decoded with the package's default logger.
			await session.client.request('nvim_get_current_buf', []);
			assert.deepEqual({ ...console }, consoleAtStart);
		} finally {
			await session.stop();
		}
	}
);

test('an unexpected Neovim exit reports why the workspace closed', { timeout: 15000 }, async () => {
	const events: NidoEvent[] = [];
	const session = await Session.create(process.cwd(), (event) => events.push(event));
	try {
		const closed = once(session.process, 'close');
		session.process.kill();
		await closed;
		const errors = events.filter((event) => event.type === 'error');
		assert.equal(errors.length, 1);
		assert.match(errors[0].message, /stopped unexpectedly/);
		assert.ok(events.some((event) => event.type === 'exit'));
	} finally {
		await session.stop();
	}
});

test('quitting Neovim and stopping a workspace report no error', { timeout: 15000 }, async () => {
	const quitEvents: NidoEvent[] = [];
	const quit = await Session.create(process.cwd(), (event) => quitEvents.push(event));
	const stopEvents: NidoEvent[] = [];
	const stopped = await Session.create(process.cwd(), (event) => stopEvents.push(event));
	try {
		const closed = once(quit.process, 'close');
		void quit.client.request('nvim_command', ['qa!']).catch(() => {});
		await closed;
		await stopped.stop();
		assert.deepEqual(
			quitEvents.filter((event) => event.type === 'error'),
			[]
		);
		assert.deepEqual(
			stopEvents.filter((event) => event.type === 'error'),
			[]
		);
	} finally {
		await quit.stop();
		await stopped.stop();
	}
});

test(
	'a broken RPC writer reports once without an uncaught error or hung request',
	{ timeout: 15000 },
	async () => {
		const events: NidoEvent[] = [];
		const session = await Session.create(process.cwd(), (event) => events.push(event));
		try {
			const pending = assert.rejects(
				session.client.request('nvim_exec_lua', ['vim.wait(10000)', []]),
				/EPIPE/
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			const closed = once(session.process, 'close');
			// Deliver the same asynchronous stream error raised by a write to a broken pipe.
			session.process.stdin.destroy(
				Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
			);
			await pending;
			await closed;
			const errors = events.filter((event) => event.type === 'error');
			assert.equal(errors.length, 1);
			assert.match(errors[0].message, /Neovim connection closed: write EPIPE/);
			await assert.rejects(session.client.request('nvim_eval', ['1']), /EPIPE/);
		} finally {
			await session.stop();
		}
	}
);

test(
	'overlapping shutdowns share completion and cancel queued work',
	{ timeout: 15000 },
	async () => {
		const session = await Session.create(process.cwd(), () => {});
		let closed = false;
		session.process.once('close', () => {
			closed = true;
		});
		try {
			const queued = assert.rejects(session.input('iignored'), /session is closed/);
			const first = session.stop();
			assert.equal(session.stop(), first);
			await Promise.all([first, queued]);
			assert.equal(closed, true);
			await assert.rejects(session.client.request('nvim_eval', ['1']), /session is closed/);
		} finally {
			await session.stop();
		}
	}
);

test('prestarted workspace events wait for the renderer and keep their order', async () => {
	const { bufferedEmitter } = await import('../src/main/workspace/workspaceStartup');
	const delivered: string[] = [];
	const events = bufferedEmitter((event) => delivered.push(event.type));
	events.emit({ type: 'notification', id: 'a', title: '', message: 'first', severity: 'info' });
	events.emit({ type: 'exit', id: 'a' });
	assert.deepEqual(delivered, []);
	events.release();
	assert.deepEqual(delivered, ['notification', 'exit']);
	events.emit({ type: 'exit', id: 'b' });
	events.release();
	assert.deepEqual(delivered, ['notification', 'exit', 'exit']);
});

test(
	'failed Session.create emits no spurious error or exit events',
	{ timeout: 15000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-failed-create-'));
		const resources = join(root, 'resources');
		const workspace = join(root, 'workspace');
		try {
			await mkdir(join(resources, 'nido'), { recursive: true });
			await mkdir(workspace, { recursive: true });
			const bundle = neovimBundle().folder;
			await symlink(
				join(process.cwd(), 'resources', bundle),
				join(resources, bundle),
				process.platform === 'win32' ? 'junction' : 'dir'
			);
			await writeFile(join(resources, 'nido/init.lua'), '');
			// Simulate Neovim exiting during startup before Session.create finishes.
			await writeFile(join(resources, 'nido/session.lua'), 'vim.cmd("cquit 1")');
			const events: NidoEvent[] = [];
			await assert.rejects(
				Session.create(
					workspace,
					(event) => events.push(event),
					resources,
					{ packs: [], disabled: [], errors: [] },
					'failed-id'
				)
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.deepEqual(events, []);
		} finally {
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
);

test('only background editors without shells or untitled drafts start asleep', async () => {
	const { startsAsleep } = await import('../src/main/workspace/workspaceStartup');
	const editor = { root: '/project', files: [], current: '' };
	assert.equal(startsAsleep(editor, 1, 0), true);
	assert.equal(startsAsleep(editor, 0, 0), false, 'The selected workspace starts');
	assert.equal(startsAsleep({ ...editor, kind: 'terminal' }, 1, 0), false);
	assert.equal(startsAsleep({ ...editor, terminal: true }, 1, 0), false);
	assert.equal(
		startsAsleep(
			{
				...editor,
				untitled: [
					{ lines: ['draft'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }
				]
			},
			1,
			0
		),
		false
	);
});

test(
	'a workspace sleeps only when stopping it loses nothing, and wakes under its ID',
	{ timeout: 30000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-sleep-'));
		await writeFile(join(root, 'a.txt'), 'first\nsecond\n');
		let session = await Session.create(root, () => {});
		try {
			await session.openFile('a.txt', 2, 3);
			assert.equal(await session.canSleep(), true);
			assert.deepEqual(await session.sleepBlockers(), []);
			await session.input('ix');
			await session.inputMode();
			assert.equal(await session.canSleep(), false, 'Insert mode is still editing');
			assert.deepEqual(await session.sleepBlockers(), ['mode']);
			await session.input('<Esc>');
			assert.equal(await session.canSleep(), false, 'Unsaved edits need the running Neovim');
			assert.deepEqual(await session.sleepBlockers(), ['modified']);
			await session.input('u');
			await session.inputMode();
			assert.equal(await session.canSleep(), true);
			const saved = await session.snapshot({ includeUntitled: true });
			const id = session.workspace.id;
			await session.stop();
			session = await Session.create(root, () => {}, undefined, undefined, id);
			assert.equal(session.workspace.id, id);
			assert.deepEqual(await session.restore(saved), []);
			assert.deepEqual(
				await session.client.request('nvim_exec_lua', [
					"return {vim.fn.expand('%:t'), vim.fn.line('.')}",
					[]
				]),
				['a.txt', 2]
			);
		} finally {
			await session.stop();
			await removeSessionWorkspace(root);
		}
	}
);

test('a Lua error raised on purpose reaches the user without its location or stack traceback', async () => {
	assert.equal(
		neovimError(
			'nvim_exec_lua',
			"Error executing lua: C:\\Program Files\\nido\\resources\\nido\\lua\\nido_buffers.lua:79: File is unavailable: C:\\work\\a.txt\nstack traceback:\n\t[C]: in function 'assert'\n\tC:\\Program Files\\nido\\resources\\nido\\lua\\nido_buffers.lua:79: in function 'reopen'\n\t[string \"<nvim>\"]:1: in main chunk"
		).message,
		'File is unavailable: C:\\work\\a.txt'
	);
	// An unexpected failure keeps its location and traceback, which say where the bug is.
	const unexpected =
		'Error executing lua: [string "<nvim>"]:1: attempt to index a nil value\nstack traceback:\n\t[string "<nvim>"]:1: in main chunk';
	assert.equal(neovimError('nvim_exec_lua', unexpected).message, `nvim_exec_lua: ${unexpected}`);
	assert.equal(
		neovimError('nvim_buf_delete', 'Invalid buffer id: 99').message,
		'nvim_buf_delete: Invalid buffer id: 99'
	);

	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-lua-error-')));
	const session = await Session.create(root, () => {});
	try {
		await writeFile(join(root, 'notes.txt'), 'notes\n');
		await session.openFile('notes.txt');
		await session.closeBuffer(
			(await session.client.request('nvim_get_current_buf', [])) as number
		);
		await rm(join(root, 'notes.txt'));
		await assert.rejects(session.reopenBuffer(), {
			message: `File is unavailable: ${join(root, 'notes.txt')}`
		});
		await assert.rejects(session.markdownPreview(), {
			message: 'Open a Markdown file to preview.'
		});
	} finally {
		await session.stop();
		await removeSessionWorkspace(root);
	}
});

test('a running terminal or debugger keeps a workspace awake, and says which', async () => {
	const fake = (overrides: Record<string, unknown>): Session =>
		Object.assign(Object.create(Session.prototype), {
			stopped: false,
			workspace: { id: 'w', root: '/w', name: 'w', kind: 'editor' },
			events: {
				state: { buffers: [], current: 0, mode: 'n', line: 1, column: 1, filetype: '' }
			},
			client: { request: async () => ({ mode: 'n', blocking: false }) },
			buffers: { modified: async () => false },
			...overrides
		});
	const debugging = {
		state: {
			buffers: [],
			current: 0,
			mode: 'n',
			line: 1,
			column: 1,
			filetype: '',
			debug: { status: 'running', output: '', variables: [], targets: [] }
		}
	};
	assert.deepEqual(await fake({}).sleepBlockers(), []);
	// A hidden terminal panel still runs its shell.
	assert.deepEqual(await fake({ terminal: {} }).sleepBlockers(), ['terminal']);
	assert.deepEqual(await fake({ events: debugging }).sleepBlockers(), ['debug']);
	// Every blocker is listed, so the user can be asked about all of them at once.
	assert.deepEqual(
		await fake({ terminal: {}, buffers: { modified: async () => true } }).sleepBlockers(),
		['terminal', 'modified']
	);
	assert.deepEqual(
		await fake({
			workspace: { id: 't', root: '/t', name: 't', kind: 'terminal' }
		}).sleepBlockers(),
		['unavailable']
	);
});

test('closing a workspace terminal stops it and forgets it', async () => {
	let stopped = 0;
	const session = Object.assign(Object.create(Session.prototype), {
		workspace: { id: 'w', root: '/w', name: 'w', kind: 'editor', terminalId: 'w-shell' },
		terminal: { stop: async () => void stopped++ }
	}) as Session;
	await session.closeTerminal();
	assert.equal(stopped, 1);
	assert.equal(session.terminal, undefined);
	assert.equal(session.workspace.terminalId, undefined);
	// Closing again does nothing.
	await session.closeTerminal();
	assert.equal(stopped, 1);
});

test('applyPalette forwards theme updates to an attached workspace terminal', async () => {
	const editorCalls: unknown[] = [];
	const terminalCalls: unknown[] = [];
	const terminal = Object.assign(Object.create(Session.prototype), {
		client: {
			request: async (_method: string, args: unknown[]) => {
				terminalCalls.push(args);
			}
		}
	}) as Session;
	const session = Object.assign(Object.create(Session.prototype), {
		client: {
			request: async (_method: string, args: unknown[]) => {
				editorCalls.push(args);
			}
		},
		terminal
	}) as Session;

	await session.applyPalette('midnight');
	assert.deepEqual(editorCalls, [["require('nido_palette').apply(...)", ['midnight']]]);
	assert.deepEqual(terminalCalls, [["require('nido_palette').apply(...)", ['midnight']]]);
});

test('closing an already-deleted or invalid buffer is a no-op', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-close-invalid-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'a.txt'), 'alpha\n');
		await writeFile(join(root, 'b.txt'), 'beta\n');
		session = await Session.create(root, () => {});
		await session.openFile('a.txt');
		const first = (await session.client.request('nvim_eval', ['bufnr()'])) as number;
		await session.openFile('b.txt');
		const second = (await session.client.request('nvim_eval', ['bufnr()'])) as number;

		await session.closeBuffer(first);
		// Closing the same buffer again or an unknown buffer ID must not fail.
		await session.closeBuffer(first);
		await session.closeBuffer(first, true);
		await session.closeBuffer(99999);

		// Wiping a buffer directly before closeBuffer also stays safe and leaves remaining tabs intact.
		await session.client.request('nvim_buf_delete', [second, { force: true }]);
		await session.closeBuffer(second);

		// Reopening still restores only the legitimately closed file once.
		await session.reopenBuffer();
		assert.equal(await session.client.request('nvim_get_current_line', []), 'alpha');
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
