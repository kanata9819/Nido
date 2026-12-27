import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import { Grid } from '../src/renderer/src/grid/grid';
import { EditorCursor } from '../src/renderer/src/editor/editorCursor';
import { setTimeout as delay } from 'node:timers/promises';

test('hover rejects edited text and cancels obsolete requests across cursor, window and buffer changes', async (context) => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		const result = await session.client.request('nvim_exec_lua', [
			`
local api, hover = vim.api, require('nido_hover')
local buffer, win = api.nvim_get_current_buf(), api.nvim_get_current_win()
api.nvim_buf_set_lines(buffer, 0, -1, false, {'alpha beta'})
local original_clients, original_request, original_notify = vim.lsp.get_clients, vim.lsp.buf_request_all, vim.rpcnotify
local requests, messages, cancelled, latest = {}, {}, 0, nil
vim.lsp.get_clients = function(options)
  if options and options.method == 'textDocument/hover' then return {{}} end
  return original_clients(options)
end
vim.lsp.buf_request_all = function(_, method, params, callback)
  assert(method == 'textDocument/hover' and type(params) == 'function')
  local built = params({offset_encoding='utf-16'})
  local request = {callback=callback, params=built}
  requests[#requests + 1] = request
  return function()
    assert(not request.cancelled, 'a request was cancelled twice')
    request.cancelled = true
    cancelled = cancelled + 1
    callback({[1]={err={message='cancelled hover'}}})
  end
end
vim.rpcnotify = function(channel, method, ...)
  if method == 'nido:hover' then messages[#messages + 1] = select(1, ...) end
  return original_notify(channel, method, ...)
end
local function reply(index, text)
  requests[index].callback({[1]={result={contents={kind='markdown', value=text}}}})
end
local function absent(text)
  assert(not vim.tbl_contains(messages, text), 'obsolete hover displayed: ' .. text)
end
local ok, err = pcall(function()
  hover.show()
  local cursor = api.nvim_win_get_cursor(win)
  api.nvim_buf_set_text(buffer, 0, 0, 0, 5, {'omega'})
  assert(vim.deep_equal(cursor, api.nvim_win_get_cursor(win)), 'edit leaves the cursor in place')
  reply(1, 'before the edit')
  absent('before the edit')

  for _=1,20 do hover.show() end
  assert(cancelled == 19, 'new hover requests must cancel their predecessors: ' .. cancelled)
  absent('cancelled hover')
  reply(2, 'superseded request')
  absent('superseded request')
  reply(21, 'latest description')
  assert(messages[#messages] == 'latest description')

  hover.clear()
  hover.show()
  api.nvim_exec_autocmds('TextChanged', {buffer=buffer})
  assert(requests[22].cancelled, 'editing must cancel pending hover work')
  reply(22, 'after TextChanged')
  absent('after TextChanged')

  hover.show()
  api.nvim_win_set_cursor(win, {1, 1})
  api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})
  assert(requests[23].cancelled, 'cursor movement must cancel pending hover work')
  reply(23, 'after moving')
  absent('after moving')

  hover.show()
  vim.cmd('vsplit')
  api.nvim_set_current_win(win)
  assert(requests[24].cancelled, 'leaving a window must cancel even when returning to its cursor')
  reply(24, 'after a window roundtrip')
  absent('after a window roundtrip')

  hover.show()
  vim.cmd('enew')
  assert(requests[25].cancelled, 'leaving a buffer must cancel pending hover work')
  reply(25, 'after leaving the buffer')
  absent('after leaving the buffer')
  hover.show()
  reply(26, 'recovered description')
  assert(messages[#messages] == 'recovered description', 'fresh hover still works after cancellation')
  hover.clear()
  hover.show()
  requests[27].callback({[1]={err={message='hover failed'}}})
  assert(messages[#messages] == 'hover failed')
  hover.clear()
  hover.show()
  reply(28, 'after a failed request')
  assert(messages[#messages] == 'after a failed request')

  hover.clear()
  hover.show()
  requests[#requests].callback({[1]={result={contents=vim.NIL}}})
  assert(messages[#messages] == 'No type information at this position.')

  hover.clear()
  hover.show()
  requests[#requests].callback({
    [1]={result={contents=vim.NIL}},
    [2]={err=vim.NIL, result={contents={language='typescript', kind=vim.NIL, value='valid hover'}}},
    [3]={result=vim.NIL},
  })
  local fence = string.rep(string.char(96), 3)
  assert(messages[#messages] == table.concat({fence .. 'typescript', 'valid hover', fence}, '\\n'),
    'a null result must not hide a valid hover')
  latest = messages[#messages]
  hover.clear()
  local clears = #messages
  for _=1,20 do api.nvim_exec_autocmds('TextChanged', {buffer=api.nvim_get_current_buf()}) end
  assert(#messages == clears, 'editing without a hover must not send empty cards')
  hover.show()
  api.nvim_exec_autocmds('VimLeavePre', {})
  assert(requests[#requests].cancelled, 'shutdown must cancel pending hover work')
  reply(#requests, 'after stopping')
  absent('after stopping')

  -- 2-stage keyboard hover: 1st show() emits focus=false, 2nd show() at same cursor emits focus=true without a new LSP request.
  local events = {}
  local inner_notify = vim.rpcnotify
  vim.rpcnotify = function(channel, method, ...)
    if method == 'nido:hover' then
      events[#events + 1] = { select(1, ...), select(4, ...), select(5, ...) }
    end
    return inner_notify(channel, method, ...)
  end
  local before_requests = #requests
  hover.show()
  assert(#requests == before_requests + 1)
  reply(#requests, 'first stage')
  assert(events[#events][1] == 'first stage' and events[#events][2] == 'keyboard' and events[#events][3] == false,
    'first keyboard hover must open unfocused')
  hover.show()
  assert(#requests == before_requests + 1, 'second K at same cursor must reuse cached hover without LSP request')
  assert(events[#events][1] == 'first stage' and events[#events][2] == 'keyboard' and events[#events][3] == true,
    'second keyboard hover must focus the card')
  hover.clear()
  hover.show()
  assert(#requests == before_requests + 2, 'after clear(), K must fetch fresh hover')
  reply(#requests, 'after clear')
  assert(events[#events][3] == false, 'hover after clear() must open unfocused again')
  hover.clear()

  -- Mouse hover (show_at): resolves screen position without moving the cursor, ignores whitespace/empty results.
  local cur_buf = api.nvim_get_current_buf()
  api.nvim_buf_set_lines(cur_buf, 0, -1, false, {'alpha beta'})
  api.nvim_win_set_cursor(win, {1, 0})
  local info = vim.fn.getwininfo(win)[1]
  local textoff = (info.wincol - 1) + info.textoff
  local before_mouse = #requests
  hover.show_at(0, textoff + 6) -- 'b' in 'beta' (0-based)
  assert(#requests == before_mouse + 1, 'show_at on identifier must send LSP hover request')
  assert(requests[#requests].params.position.character == 6, 'alpha beta hover must resolve to col 6')
  assert(vim.deep_equal(api.nvim_win_get_cursor(win), {1, 0}), 'show_at must not move the cursor')
  reply(#requests, 'mouse hover info')
  assert(events[#events][1] == 'mouse hover info' and events[#events][2] == 'mouse' and events[#events][3] == false,
    'mouse hover must emit source=mouse and focus=false')
  hover.show_at(0, textoff + 5) -- space between alpha and beta
  assert(#requests == before_mouse + 1, 'show_at on whitespace must be ignored')
  assert(events[#events][1] == '', 'show_at on whitespace must clear an existing mouse hover')
  hover.show_at(0, textoff + 0) -- 'a' in 'alpha'
  assert(#requests == before_mouse + 2)
  local count_before_empty = #events
  requests[#requests].callback({[1]={result={contents=vim.NIL}}})
  assert(#events == count_before_empty, 'empty mouse hover result must not emit a card')

  -- Empty mouse hover clears an existing mouse hover card, but leaves keyboard hover untouched.
  hover.show_at(0, textoff + 0)
  reply(#requests, 'mouse to be cleared')
  assert(events[#events][1] == 'mouse to be cleared')
  hover.show_at(0, textoff + 6)
  requests[#requests].callback({[1]={result={contents=vim.NIL}}})
  assert(events[#events][1] == '', 'empty mouse hover result must clear visible mouse hover')

  hover.show()
  reply(#requests, 'keyboard stays')
  assert(events[#events][1] == 'keyboard stays' and events[#events][2] == 'keyboard')
  hover.show_at(0, textoff + 5) -- whitespace must not clear keyboard hover
  assert(events[#events][1] == 'keyboard stays', 'mouse whitespace must not clear keyboard hover')
  hover.clear()

  -- In-flight keyboard hover must not be cancelled by passive mouse hover.
  hover.show()
  local kbd_req = requests[#requests]
  hover.show_at(0, textoff + 6)
  assert(not kbd_req.cancelled, 'mouse hover must not cancel an in-flight keyboard hover')
  reply(#requests, 'keyboard wins')
  assert(events[#events][1] == 'keyboard wins' and events[#events][2] == 'keyboard')
  hover.clear()

  -- Scrolling while a mouse hover is in-flight drops its response.
  api.nvim_buf_set_lines(cur_buf, 0, -1, false, {string.rep('x', 80) .. ' target'})
  vim.o.wrap = false
  vim.fn.winrestview({leftcol=0, col=0})
  hover.show_at(0, textoff + 0)
  local before_scroll_events = #events
  vim.fn.winrestview({leftcol=10, col=10})
  reply(#requests, 'stale scrolled mouse hover')
  assert(#events == before_scroll_events, 'mouse hover must drop response after scroll')

  -- Clipped tab and inline inlay hint straddling leftcol resolve accurately.
  local original_char_offset = vim.lsp.util.character_offset
  local resolved_cols = {}
  vim.lsp.util.character_offset = function(b, l, c, enc)
    resolved_cols[#resolved_cols + 1] = c
    return original_char_offset(b, l, c, enc)
  end
  vim.o.tabstop = 8
  api.nvim_buf_set_lines(cur_buf, 0, -1, false, {'\tfoo'})
  vim.fn.winrestview({leftcol=4, col=1})
  vim.cmd.redraw()
  hover.show_at(0, textoff + 4) -- 'f' in '\tfoo' at screen col 5 (1-based) -> 0-based textoff + 4
  assert(resolved_cols[#resolved_cols] == 1, 'clipped tab must resolve to byte col 1 (f): ' .. tostring(resolved_cols[#resolved_cols]))
  reply(#requests, 'tab resolved')
  assert(events[#events][1] == 'tab resolved')
  hover.clear()

  local inlay_ns = api.nvim_create_namespace('test_inlay')
  api.nvim_buf_set_lines(cur_buf, 0, -1, false, {'let x = foo;'})
  api.nvim_buf_set_extmark(cur_buf, inlay_ns, 0, 5, {virt_text={{': VeryLongTypeName', 'Comment'}}, virt_text_pos='inline'})
  vim.fn.winrestview({leftcol=10, col=11})
  vim.cmd.redraw()
  hover.show_at(0, textoff + 16) -- 'f' in 'foo' shifted by inline inlay hint
  assert(resolved_cols[#resolved_cols] == 8, 'inline inlay hint straddling leftcol must resolve to foo: ' .. tostring(resolved_cols[#resolved_cols]))
  reply(#requests, 'inlay resolved')
  assert(events[#events][1] == 'inlay resolved')
  api.nvim_buf_clear_namespace(cur_buf, inlay_ns, 0, -1)
  vim.lsp.util.character_offset = original_char_offset
  hover.clear()

  -- Diagnostic mouse hover: works with and without LSP, on whitespace, and combines with type info.
  local diag_events = {}
  vim.rpcnotify = function(channel, method, ...)
    if method == 'nido:hover' then
      diag_events[#diag_events + 1] = { select(1, ...), select(4, ...), select(6, ...) }
    end
    return inner_notify(channel, method, ...)
  end
  local diag_ns = api.nvim_create_namespace('test_diag_hover')
  api.nvim_buf_set_lines(cur_buf, 0, -1, false, {'alpha beta'})
  api.nvim_buf_set_extmark(cur_buf, diag_ns, 0, 0, {})
  vim.diagnostic.set(diag_ns, cur_buf, {
    { lnum = 0, col = 6, end_lnum = 0, end_col = 10, severity = vim.diagnostic.severity.ERROR, source = 'rustc', code = 'E0308', message = 'mismatched types' },
  })
  vim.fn.winrestview({ leftcol = 0, col = 0 })
  vim.cmd.redraw()

  -- 1. Diagnostic + type hover combined
  hover.show_at(0, textoff + 7)
  reply(#requests, 'fn beta()')
  assert(diag_events[#diag_events][1] == 'fn beta()' and #diag_events[#diag_events][3] == 1
    and diag_events[#diag_events][3][1].message == 'mismatched types', 'hover must include diagnostics alongside markdown')

  -- 2. Diagnostic-only when LSP returns empty
  hover.show_at(0, textoff + 7)
  requests[#requests].callback({[1]={result={contents=vim.NIL}}})
  assert(diag_events[#diag_events][1] == '' and #diag_events[#diag_events][3] == 1
    and diag_events[#diag_events][3][1].code == 'E0308', 'diagnostics must show even when LSP hover is empty')

  -- 3. Diagnostic-only when no LSP is attached
  local saved_clients = vim.lsp.get_clients
  vim.lsp.get_clients = function() return {} end
  hover.show_at(0, textoff + 7)
  assert(diag_events[#diag_events][1] == '' and #diag_events[#diag_events][3] == 1,
    'diagnostics must show without LSP')

  -- 4. Non-overlapping column clears mouse hover
  hover.show_at(0, textoff + 1)
  assert(diag_events[#diag_events][1] == '' and #diag_events[#diag_events][3] == 0,
    'non-diagnostic column without LSP must clear mouse hover')
  vim.lsp.get_clients = saved_clients
  vim.diagnostic.reset(diag_ns, cur_buf)
  hover.clear()
  vim.rpcnotify = inner_notify
end)
vim.lsp.get_clients, vim.lsp.buf_request_all, vim.rpcnotify = original_clients, original_request, original_notify
assert(ok, err)
return {requests=#requests, cancelled=cancelled, latest=latest}
`,
			[]
		]);
		context.diagnostic(JSON.stringify(result));
	} finally {
		await session.stop();
	}
});

test('unused diagnostics dim each syntax color and keep warning undercurls', async () => {
	const grid = new Grid();
	const session = await Session.create(process.cwd(), (event) => {
		if (event.type === 'redraw') grid.apply(event.events);
	});
	try {
		await session.attach(100, 20);
		await session.client.request('nvim_exec_lua', [
			`local api = vim.api
local ns = api.nvim_create_namespace('unused-parameter-test')
api.nvim_buf_set_lines(0, 0, -1, false, {'used arg tmp VAR val'})
for _, col in ipairs({0, 5}) do
  api.nvim_buf_set_extmark(0, ns, 0, col, {end_col=col+3, hl_group='@lsp.type.parameter.rust', priority=125})
end
api.nvim_buf_set_extmark(0, ns, 0, 13, {end_col=16, hl_group='@lsp.type.const.rust', priority=125})
api.nvim_buf_set_extmark(0, ns, 0, 17, {end_col=20, hl_group='@lsp.type.variable.rust', priority=125})
local diagnostics = {}
for _, col in ipairs({5, 9, 13, 17}) do
  table.insert(diagnostics, {lnum=0, col=col, end_col=col+3, severity=2, message='unused', _tags={unnecessary=true}})
end
vim.diagnostic.set(ns, 0, diagnostics)
vim.cmd('redraw!')`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		const row = grid.cells.find((cells) =>
			cells
				.map((c) => c.text)
				.join('')
				.includes('used arg tmp')
		)!;
		const colors = ['u', 'a', 't', 'V', 'v'].map((letter) => {
			const cell = row.find((c) => c.text === letter)!;
			const highlight = grid.highlights.get(cell.highlight);
			if (letter !== 'u') assert.ok(highlight?.undercurl);
			return highlight?.foreground;
		});
		assert.deepEqual(colors, [0xffb300, 0xb98207, 0x729db3, 0x3d8db8, 0x739fb7]);
	} finally {
		await session.stop();
	}
});

test('inline diagnostics abbreviate annotations while retaining full keyboard details and clearing old badges', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-inline-diagnostics-'));
	const grid = new Grid();
	const cards: string[] = [];
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.txt'), 'first line\nsecond line\nthird line\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'redraw') grid.apply(event.events);
			if (event.type === 'diagnostics' && event.items.length) {
				cards.push(event.items[0].message);
			}
		});
		await session.attach(240, 24);
		await session.openFile('sample.txt');
		const message = '型が一致しません。'.repeat(12) + '\nCompiler explanation stays available.';
		await session.client.request('nvim_exec_lua', [
			`local message = ...
local ns = vim.api.nvim_create_namespace('inline-diagnostic-test')
vim.diagnostic.set(ns, 0, {
  {lnum=0, col=0, severity=3, message=message},
  {lnum=1, col=0, severity=2, message='Another warning'},
  {lnum=1, col=1, severity=1, message='Expected a semicolon'},
  {lnum=2, col=0, severity=4, message='Try a clearer name'},
})
vim.cmd('redraw!')`,
			[message]
		]);
		await session.client.request('nvim_eval', ['1']);
		const rows = grid.cells.map((cells) => cells.map((cell) => cell.text).join(''));
		assert.match(
			rows.find((text) => text.includes('first line'))!,
			/INFO · 型が一致.*…/u
		);
		assert.ok(!rows.some((text) => text.includes('Compiler explanation')));
		assert.match(
			rows.find((text) => text.includes('second line'))!,
			/ERROR \+1 · Expected a semicolon/
		);
		assert.match(
			rows.find((text) => text.includes('third line'))!,
			/HINT · Try a clearer name/
		);
		const annotations = grid.cells
			.flat()
			.filter((cell) => grid.highlights.get(cell.highlight)?.diagnostic);
		assert.ok(annotations.length, 'Native virtual text reaches the GUI as diagnostic badges');
		for (const cell of annotations) {
			const highlight = grid.highlights.get(cell.highlight)!;
			assert.notEqual(highlight.background, undefined);
			assert.notEqual(
				highlight.foreground,
				highlight.special,
				'Only the accent uses severity color'
			);
		}
		await session.input('gg0gl');
		await session.client.request('nvim_eval', ['1']);
		assert.equal(cards.at(-1), message, 'gl retains the full Unicode compiler message');
		await session.client.request('nvim_exec_lua', [
			"vim.diagnostic.reset(vim.api.nvim_create_namespace('inline-diagnostic-test'), 0); vim.cmd('redraw!')",
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		assert.ok(
			!grid.cells.flat().some((cell) => grid.highlights.get(cell.highlight)?.diagnostic)
		);
		assert.equal(
			await readFile(join(root, 'sample.txt'), 'utf8'),
			'first line\nsecond line\nthird line\n'
		);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('Rust cast and import aliases use keyword colors without recoloring operators or strings', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		await session.client.request('nvim_exec_lua', [
			`
vim.lsp.enable('rust_analyzer', false)
vim.api.nvim_buf_set_lines(0, 0, -1, false, {
  'let value = count as i16;',
  'use std::io as input;',
  'let sum = left + right;',
  'let text = "as"; // as',
  'total!=5 && total != 5',
  'println!("total!=5");',
})
vim.bo.filetype = 'rust'
local function color(row, column)
  return vim.fn.synIDattr(vim.fn.synIDtrans(vim.fn.synID(row, column, true)), 'fg#')
end
assert(color(1, 19) == '#569cd6', 'cast as must be blue: ' .. color(1, 19))
assert(color(2, 13) == '#569cd6', 'alias as must be blue')
assert(color(3, 16) == '#d4d4d4', 'symbolic operators keep their color')
assert(color(4, 13) == '#ce9178', 'as inside a string keeps its color')
assert(color(4, 20) == '#6a9955', 'as inside a comment keeps its color')
assert(color(5, 1) == '#9cdcfe', 'the comparison operand is a variable')
assert(color(5, 6) == '#d4d4d4' and color(5, 7) == color(5, 19), '!= stays an operator without spaces')
assert(color(6, 8) == '#569cd6' and color(6, 16) == '#ce9178', 'macro matches rust-analyzer and string keeps its color')
local preview = require('nido_references').highlight_text({'let value = count as i16;'}, 'rust')
assert(vim.iter(preview[1]):any(function(span)
  return span.text == 'as' and span.color == '#569cd6'
end), 'syntax-only previews use the same keyword color')
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('preview highlights preserve Unicode run boundaries, byte positions and empty lines', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.client.request('nvim_exec_lua', [
			`
local api, references = vim.api, require('nido_references')
local inspect, tokens = vim.inspect_pos, vim.lsp.semantic_tokens.get_at_pos
local buffer = api.nvim_create_buf(false, true)
local text = '猫é😀 + λ中'
local long = string.rep('é😀', 4096)
local lines = {text, '', long}
api.nvim_buf_set_lines(buffer, 0, -1, false, lines)
api.nvim_set_hl(0, 'Normal', {fg='#d4d4d4'})
for index, color in ipairs({'#112233', '#445566', '#778899', '#aabbcc'}) do
  api.nvim_set_hl(0, 'NidoPreviewTest' .. index, {fg=color})
end
local columns = {}
vim.inspect_pos = function(buf, row, column)
  assert(buf == buffer)
  local groups = {syntax={}, treesitter={}, semantic_tokens={}, extmarks={}}
  if row == 0 then
    columns[#columns + 1] = column
    if column < 6 then
      groups.syntax = {{hl_group='NidoPreviewTest1'}}
    elseif column < 10 then
      groups.treesitter = {{hl_group='NidoPreviewTest2', metadata={}}}
    elseif column == 11 then
      groups.semantic_tokens = {{opts={hl_group='NidoPreviewTest3', priority=200}}}
    elseif column == 13 then
      groups.extmarks = {{ns='nido_brackets', opts={hl_group='NidoPreviewTest4', priority=300}}}
    end
  end
  return groups
end
vim.lsp.semantic_tokens.get_at_pos = function() return {} end
local ok, message = pcall(function()
  local result = references.highlight(buffer, 1, lines)
  assert(vim.deep_equal(columns, {0, 3, 4, 6, 10, 11, 12, 13, 15}), vim.inspect(columns))
  assert(vim.deep_equal(result, {
    {
      {text='猫é', color='#112233'}, {text='😀', color='#445566'},
      {text=' ', color='#d4d4d4'}, {text='+', color='#778899'},
      {text=' ', color='#d4d4d4'}, {text='λ', color='#aabbcc'},
      {text='中', color='#d4d4d4'},
    },
    {{text='', color='#d4d4d4'}},
    {{text=long, color='#d4d4d4'}},
  }), 'Unicode text and all highlight sources must retain their exact spans')
end)
vim.inspect_pos, vim.lsp.semantic_tokens.get_at_pos = inspect, tokens
api.nvim_buf_delete(buffer, {force=true})
assert(ok, message)
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('a long preview row stays within a bounded allocation budget', async (context) => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		const allocatedKiB = await session.client.request('nvim_exec_lua', [
			`
local references = require('nido_references')
local text = string.rep('x', 16000)
references.highlight_text({'warmup'}, '')
collectgarbage('collect')
local before = collectgarbage('count')
-- Count intermediate Lua allocations as well as the returned spans, without a timing limit.
collectgarbage('stop')
local ok, result = pcall(references.highlight_text, {text}, '')
local allocated = collectgarbage('count') - before
collectgarbage('restart')
assert(ok, result)
assert(#result == 1 and #result[1] == 1 and result[1][1].text == text)
assert(allocated < 1024,
  string.format('A 16,000-byte preview row allocated %.1f MiB', allocated / 1024))
return allocated
`,
			[]
		]);
		context.diagnostic(
			`16,000-byte preview row: ${Number(allocatedKiB).toFixed(0)} KiB allocated`
		);
	} finally {
		await session.stop();
	}
});

test('application logs detect their format and highlight levels, timestamps and values in the editor and previews', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-log-highlights-'));
	let session: Session | undefined;
	const grid = new Grid();
	const lines = [
		'2026-10-25T12:29:10.919169Z INFO apply_to_screen{row: 1} message="日本語" enabled=true',
		'[2026-10-25 21:29:11,123] DEBUG elapsed=12.5 code=0x2a',
		'2026-10-25T21:29:12+09:00 WARN message="ERROR 42"',
		'21:29:13.000 error connection failed',
		'TRACE message="unfinished',
		'2026-10-25T12:29:14Z INFO recovered value=42',
		String.raw`message="quoted \"ERROR\"" detail='it\'s WARN' INFO`
	];
	try {
		await writeFile(join(root, 'chibi-20261025.log'), lines.join('\n'));
		// Neovim names pacman logs only when the file exists.
		await writeFile(join(root, 'pacman.log'), '');
		session = await Session.create(root, (event) => {
			if (event.type === 'redraw') grid.apply(event.events);
		});
		await session.attach(140, 18);
		await session.openFile('chibi-20261025.log');
		const result = (await session.client.request('nvim_exec_lua', [
			`local function token(row, text)
  local line = vim.api.nvim_buf_get_lines(0, row - 1, row, false)[1]
  local column = assert(line:find(text, 1, true))
  local id = vim.fn.synID(row, column, true)
  return {group=vim.fn.synIDattr(id, 'name'), color=vim.fn.synIDattr(vim.fn.synIDtrans(id), 'fg#')}
end
assert(vim.bo.filetype == 'log' and vim.bo.syntax == 'log', 'log syntax must load automatically')
local tokens = {
  timestamp=token(1, '2026'), info=token(1, 'INFO'), number=token(1, '1}'),
  string=token(1, '日本語'), boolean=token(1, 'true'), debug=token(2, 'DEBUG'),
  float=token(2, '12.5'), hex=token(2, '0x2a'), warning=token(3, 'WARN'),
  quoted_level=token(3, 'ERROR'), error=token(4, 'error'), trace=token(5, 'TRACE'),
  recovered=token(6, 'INFO'), time=token(4, '21:29')
}
for name, value in pairs(tokens) do
  assert(value.color ~= '', name .. ' must have a color')
end
assert(tokens.timestamp.group == 'nidoLogTimestamp')
assert(tokens.time.group == 'nidoLogTimestamp')
assert(tokens.info.group == 'nidoLogInfo' and tokens.recovered.group == 'nidoLogInfo')
assert(tokens.debug.group == 'nidoLogDebug' and tokens.trace.group == 'nidoLogTrace')
assert(tokens.warning.group == 'nidoLogWarning' and tokens.error.group == 'nidoLogError')
assert(tokens.number.group == 'nidoLogNumber' and tokens.float.group == 'nidoLogNumber' and tokens.hex.group == 'nidoLogNumber')
assert(tokens.string.group == 'nidoLogString' and tokens.quoted_level.group == 'nidoLogString')
assert(tokens.boolean.group == 'nidoLogBoolean')
assert(token(7, 'ERROR').group == 'nidoLogString' and token(7, 'WARN').group == 'nidoLogString')
assert(token(7, 'INFO').group == 'nidoLogInfo')
for _, filename in ipairs({'sample.LOG', 'sample.Log', 'sample.log.1', 'sample.log.12'}) do
  assert(vim.filetype.match({filename=filename}) == 'log', filename)
end
assert(vim.filetype.match({filename='upstream.log'}) == 'upstreamlog', 'keep specialized log formats')
assert(vim.filetype.match({filename=vim.fn.fnamemodify('pacman.log', ':p')}) == 'pacmanlog', 'keep named log formats')
assert(vim.filetype.match({filename='sample.txt'}) == 'text', 'plain text is unaffected')
vim.cmd('redraw!')
return tokens`,
			[]
		])) as Record<string, { group: string; color: string }>;
		assert.equal(
			new Set(['info', 'debug', 'warning', 'error'].map((key) => result[key].color)).size,
			4
		);
		await session.client.request('nvim_eval', ['1']);
		const first = grid.cells.find((row) =>
			row
				.map((cell) => cell.text)
				.join('')
				.includes(lines[0].slice(0, 24))
		)!;
		assert.ok(first, 'the actual editor draws the log');
		const column = first
			.map((cell) => cell.text)
			.join('')
			.indexOf('INFO');
		assert.equal(
			grid.highlights.get(first[column].highlight)?.foreground,
			parseInt(result.info.color.slice(1), 16)
		);
		const [preview] = await session.highlightSources('sample.LOG', lines.join('\n'), '');
		assert.equal(
			preview.map((line) => line.map((span) => span.text).join('')).join('\n'),
			lines.join('\n')
		);
		assert.ok(
			preview[0].some((span) => span.text === 'INFO' && span.color === result.info.color)
		);
		const performance = (await session.client.request('nvim_exec_lua', [
			`local lines = {}
for i=1,50000 do lines[i] = '2026-10-25T12:29:10.919169Z INFO count=' .. i end
vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)
local start = vim.uv.hrtime()
for _, row in ipairs({50000, 25000, 1, 49000, 12000}) do
  local id = vim.fn.synID(row, 29, true)
  assert(vim.fn.synIDattr(id, 'name') == 'nidoLogInfo', 'large logs retain syntax far from the top')
end
return (vim.uv.hrtime() - start) / 1000000`,
			[]
		])) as number;
		context.diagnostic(
			`Highlighting distant rows in a 50,000-line log took ${performance.toFixed(2)} ms`
		);
		assert.ok(
			performance < 1000,
			'independent log lines must not require parsing the whole file'
		);
		assert.equal(await readFile(join(root, 'chibi-20261025.log'), 'utf8'), lines.join('\n'));
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('matching brackets follow the innermost pair, syntax, edits and visual mode', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		await session.client.request('nvim_exec_lua', [
			`
local api = vim.api
local buffer = api.nvim_get_current_buf()
local ns = api.nvim_create_namespace('nido_bracket_match')
local function move(row, col)
  api.nvim_win_set_cursor(0, {row, col})
  api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})
end
local function ready()
  api.nvim_exec_autocmds('TextChanged', {buffer=buffer})
  vim.cmd('redraw!')
  assert(vim.wait(5000, function() return require('nido_brackets').ready(buffer) end, 5))
end
local function marks()
  local positions = {}
  for _, mark in ipairs(api.nvim_buf_get_extmarks(buffer, ns, 0, -1, {})) do
    positions[#positions + 1] = {mark[2], mark[3]}
  end
  return positions
end
api.nvim_buf_set_lines(buffer, 0, -1, false, {'{', '  call([value]); "{ignored}"', '}', 'outside'})
vim.bo.filetype = 'javascript'
move(2, 8)
ready()
assert(vim.deep_equal(marks(), {{1,7}, {1,13}}), vim.inspect(marks()))
move(2, 7)
assert(vim.deep_equal(marks(), {{1,7}, {1,13}}))
move(2, 13)
assert(vim.deep_equal(marks(), {{1,7}, {1,13}}))
move(2, 14)
assert(vim.deep_equal(marks(), {{1,6}, {1,14}}))
move(2, 21)
assert(vim.deep_equal(marks(), {{0,0}, {2,0}}), 'String brackets must be ignored')
move(4, 0)
assert(#marks() == 0, 'Leaving a scope must remove its borders')
move(2, 8)
vim.cmd('normal! v')
assert(#marks() == 0, 'Visual selection must hide matching borders')
vim.cmd('normal! ' .. string.char(27))
api.nvim_buf_set_lines(buffer, 0, -1, false, {'[new]'})
move(1, 1)
ready()
assert(vim.deep_equal(marks(), {{0,0}, {0,4}}), 'Edits must not leave stale borders')
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('word fallback is case sensitive, uses whole words and clears on whitespace and selection', async () => {
	const grid = new Grid();
	const session = await Session.create(process.cwd(), (event) => {
		if (event.type === 'redraw') grid.apply(event.events);
	});
	try {
		await session.attach(80, 24);
		await session.client.request('nvim_exec_lua', [
			String.raw`
local api = vim.api
api.nvim_buf_set_lines(0, 0, -1, false, {'cells cells cellsOther Cells', '日本 日本 日本語', '  cells'})
api.nvim_win_set_cursor(0, {1, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
assert(vim.wait(3000, function() return #vim.fn.getmatches() > 0 end, 5))
local matches = vim.fn.getmatches()
assert(#matches == 1 and matches[1].pattern == [[\C\V\<cells\>]], vim.inspect(matches))
api.nvim_win_set_cursor(0, {1, 2})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
assert(vim.fn.getmatches()[1] and vim.fn.getmatches()[1].id == matches[1].id,
  'Moving within the selected word must not erase its fallback highlight during debounce')
api.nvim_buf_set_text(0, 2, 2, 2, 2, {'x'})
api.nvim_exec_autocmds('TextChanged', {buffer=0})
assert(vim.fn.getmatches()[1] and vim.fn.getmatches()[1].id == matches[1].id,
  'Unrelated text changes must preserve the still-valid fallback pattern')
vim.cmd('redraw!')
`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		await delay(400);
		await session.client.request('nvim_command', ['redraw!']);
		await session.client.request('nvim_eval', ['1']);
		const cells = grid.cells[0];
		const start = cells.findIndex((cell) => cell.text === 'c');
		const highlighted = cells
			.map((cell, index) => (grid.highlights.get(cell.highlight)?.wordHighlight ? index : -1))
			.filter((index) => index >= 0);
		assert.deepEqual(
			highlighted,
			Array.from({ length: 11 }, (_, i) => start + i).filter((i) => i !== start + 5)
		);
		assert.equal(grid.highlights.get(cells[start].highlight)?.background, 0x575757);
		await session.client.request('nvim_exec_lua', [
			String.raw`
local api = vim.api
api.nvim_win_set_cursor(0, {2, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
assert(vim.wait(3000, function() return #vim.fn.getmatches() > 0 end, 5))
assert(vim.fn.getmatches()[1].pattern == [[\C\V\<日本\>]])
api.nvim_win_set_cursor(0, {3, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
vim.wait(300)
assert(#vim.fn.getmatches() == 0, 'Whitespace must not select the next word')
api.nvim_win_set_cursor(0, {1, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
assert(vim.wait(3000, function() return #vim.fn.getmatches() > 0 end, 5))
vim.cmd('normal! v')
vim.wait(300)
assert(#vim.fn.getmatches() == 0, 'Visual selection must clear word matches')
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('word highlighting reuses one timer during cursor bursts and clears pending work on focus and window changes', async (context) => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		const result = await session.client.request('nvim_exec_lua', [
			String.raw`
local api = vim.api
api.nvim_buf_set_lines(0, 0, -1, false, {'alpha alpha beta beta'})
vim.wait(300)
local function timers()
  local active, total = 0, 0
  vim.uv.walk(function(handle)
    if handle:get_type() == 'timer' and not handle:is_closing() then
      total=total+1
      if handle:is_active() then active=active+1 end
    end
  end)
  return active, total
end
local baseline, before = timers()
for move=1,40 do
  api.nvim_win_set_cursor(0, {1, move % 2 == 0 and 12 or 0})
  api.nvim_exec_autocmds('CursorMoved', {buffer=0})
end
local active, after = timers()
assert(active-baseline == 1, 'cursor movement accumulated timers: ' .. active-baseline)
assert(after == before, 'cursor movement allocated new timer handles')
assert(#vim.fn.getmatches() == 0, 'highlight debounce must remain delayed')
assert(vim.wait(3000, function() return #vim.fn.getmatches() == 1 end, 5))
assert(vim.fn.getmatches()[1].pattern == [[\C\V\<beta\>]])
api.nvim_win_set_cursor(0, {1, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
api.nvim_exec_autocmds('FocusLost', {})
vim.wait(300)
assert(#vim.fn.getmatches() == 0 and timers() == baseline, 'focus loss retained pending work')
api.nvim_exec_autocmds('FocusGained', {})
assert(vim.wait(3000, function() return #vim.fn.getmatches() == 1 end, 5))
assert(vim.fn.getmatches()[1].pattern == [[\C\V\<alpha\>]])
api.nvim_win_set_cursor(0, {1, 12})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
vim.cmd('vsplit')
api.nvim_buf_set_lines(0, 0, -1, false, {'    '})
api.nvim_exec_autocmds('TextChanged', {buffer=0})
vim.wait(300)
assert(#vim.fn.getmatches() == 0, 'window changes retained an old pending highlight')
api.nvim_buf_set_lines(0, 0, -1, false, {'final final'})
api.nvim_win_set_cursor(0, {1, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
vim.cmd('enew!')
vim.wait(300)
assert(#vim.fn.getmatches() == 0, 'buffer changes retained an old pending highlight')
local _, open = timers()
api.nvim_exec_autocmds('VimLeavePre', {})
local _, closed = timers()
assert(closed <= open-2, 'word and Git timers must close before shutdown')
return {moves=40, maximumPendingWordTimers=active-baseline, timerAllocations=after-before, latestWord='beta'}
`,
			[]
		]);
		context.diagnostic(JSON.stringify(result));
	} finally {
		await session.stop();
	}
});

test('word highlights preserve the editing anchor while horizontal scrolling moves the native cursor', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		await session.client.request('nvim_exec_lua', [
			String.raw`
local api = vim.api
vim.wo.wrap = false
api.nvim_buf_set_lines(0, 0, -1, false, {'alpha ' .. string.rep('beta ', 100)})
api.nvim_win_set_cursor(0, {1, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
assert(vim.wait(3000, function() return #vim.fn.getmatches() == 1 end, 5))
assert(vim.fn.getmatches()[1].pattern == [[\C\V\<alpha\>]])
`,
			[]
		]);
		await session.scroll(0, false, true, 40);
		await delay(400);
		await session.client.request('nvim_exec_lua', [
			String.raw`
assert(vim.deep_equal(require('nido_scroll').cursor(), {1, 0}))
assert(vim.api.nvim_win_get_cursor(0)[2] >= 40, 'scrolling must move the native cursor off the anchor')
local matches = vim.fn.getmatches()
assert(#matches == 1 and matches[1].pattern == [[\C\V\<alpha\>]],
  'Scrolling replaced the editing anchor highlight: ' .. vim.inspect(matches))
`,
			[]
		]);
		await session.input('w');
		await session.client.request('nvim_exec_lua', [
			String.raw`
assert(require('nido_scroll').cursor() == nil)
assert(vim.wait(3000, function()
  local matches = vim.fn.getmatches()
  return #matches == 1 and matches[1].pattern == [[\C\V\<beta\>]]
end, 5), 'Keyboard navigation must resume highlighting the selected word')
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('document highlights reject late responses after moving, editing and leaving the buffer', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		await session.client.request('nvim_exec_lua', [
			`
local api = vim.api
local buffer = api.nvim_get_current_buf()
local ns = api.nvim_create_namespace('nvim.lsp.references')
api.nvim_buf_set_lines(buffer, 0, -1, false, {'value other value'})
local callbacks, requests = {}, 0
local original = {vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all}
local client = {id=1, offset_encoding='utf-16'}
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/documentHighlight' then return {client} end
  return original[1](filter)
end
vim.lsp.get_client_by_id = function(id) return id == 1 and client or original[2](id) end
vim.lsp.buf_request_all = function(buf, method, params, callback)
  if method ~= 'textDocument/documentHighlight' then return original[3](buf, method, params, callback) end
  requests = requests + 1
  callbacks[requests] = callback
  return function() end
end
local result = {[1]={result={
  {range={start={line=0, character=0}, ['end']={line=0, character=5}}, kind=2},
  {range={start={line=0, character=12}, ['end']={line=0, character=17}}, kind=3},
}}}
local function request(column, force)
  api.nvim_win_set_cursor(0, {1, column})
  api.nvim_exec_autocmds(force and 'FocusGained' or 'CursorMoved', {buffer=buffer})
  local expected = requests + 1
  assert(vim.wait(3000, function() return requests >= expected end, 5))
  return callbacks[requests]
end
local function marks() return api.nvim_buf_get_extmarks(buffer, ns, 0, -1, {}) end
local ok, err = pcall(function()
  local old = request(0)
  request(6)
  old(result)
  assert(#marks() == 0, 'A late response highlighted the previous word')
  local fresh = request(0)
  fresh(result)
  assert(#marks() == 2, 'The current response was not applied')
  api.nvim_win_set_cursor(0, {1, 2})
  api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})
  assert(#marks() == 2, 'Moving inside an already highlighted identifier must not clear its ranges')
  local kept = requests
  vim.wait(300)
  assert(requests == kept, 'An existing semantic occurrence should not repeat its request')
  local replaced = request(2, true)
  api.nvim_buf_set_text(buffer, 0, 17, 0, 17, {' value'})
  api.nvim_exec_autocmds('TextChanged', {buffer=buffer})
  assert(#marks() == 2, 'An edit outside the selected identifier must retain its tracked ranges')
  replaced({[1]={result={}}})
  assert(#marks() == 2, 'A stale empty response must not erase retained ranges')
  request(18)
  assert(#marks() == 0, 'A different occurrence of the same word must not inherit semantic highlights')
  local empty = request(0)
  empty(result)
  local current = request(2, true)
  current({[1]={result={}}})
  assert(#marks() == 0, 'A current empty response must replace retained ranges')
  local edited = request(6)
  api.nvim_buf_set_lines(buffer, 0, -1, false, {'changed other value'})
  api.nvim_exec_autocmds('TextChanged', {buffer=buffer})
  edited(result)
  assert(#marks() == 0, 'A late response survived an edit')
  local leaving = request(0)
  vim.cmd('enew!')
  leaving(result)
  assert(#marks() == 0, 'A late response survived a buffer switch')
end)
vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all = unpack(original)
assert(ok, err)
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('semantic word highlights reuse unchanged occurrences without suppressing forced refreshes', async (context) => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		const result = await session.client.request('nvim_exec_lua', [
			String.raw`
local api = vim.api
local buffer = api.nvim_get_current_buf()
local ns = api.nvim_create_namespace('nvim.lsp.references')
api.nvim_buf_set_lines(buffer, 0, -1, false, {'target target target'})
local original = {vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all, api.nvim_buf_set_extmark}
local attached, requests, writes = true, 0, 0
local client = {id=1, offset_encoding='utf-16', supports_method=function() return false end}
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/documentHighlight' then return attached and {client} or {} end
  return original[1](filter)
end
vim.lsp.get_client_by_id = function(id) return id == 1 and client or original[2](id) end
api.nvim_buf_set_extmark = function(buf, namespace, ...)
  if namespace == ns then writes = writes + 1 end
  return original[4](buf, namespace, ...)
end
vim.lsp.buf_request_all = function(buf, method, params, callback)
  if method ~= 'textDocument/documentHighlight' then return original[3](buf, method, params, callback) end
  requests = requests + 1
  local ranges = api.nvim_win_get_cursor(0)[2] < 14 and {{0,6},{7,13}} or {{14,20}}
  local highlights = {}
  for _, range in ipairs(ranges) do
    table.insert(highlights, {range={start={line=0,character=range[1]}, ['end']={line=0,character=range[2]}}})
  end
  callback({[1]={result=highlights}})
  return function() end
end
local function marks() return api.nvim_buf_get_extmarks(buffer, ns, 0, -1, {}) end
local function move(column)
  api.nvim_win_set_cursor(0, {1, column})
  api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})
end
local measurements
local ok, err = pcall(function()
  for _, column in ipairs({0,1,2,3,4,5,7,8,9,10,11,12}) do
    move(column)
    vim.wait(300)
    assert(#marks() == 2, 'Known semantic occurrences must keep their reference ranges')
  end
  measurements = {cursorPositions=12, documentHighlightRequests=requests, referenceExtmarkWrites=writes}
  assert(requests == 1, 'Cursor movement repeated an unchanged documentHighlight request: ' .. requests)
  assert(writes == 2, 'Cursor movement rewrote the same semantic extmarks: ' .. writes)
  -- These events invalidate semantic results even though the current word has not changed.
  for _, event in ipairs({'FocusGained', 'LspAttach'}) do
    local expected = requests + 1
    api.nvim_exec_autocmds(event, {buffer=buffer, data={client_id=1}})
    move(1)
    assert(vim.wait(3000, function() return requests == expected end, 5),
      event .. ' refresh was lost when the cursor moved during its debounce')
  end
  local expected = requests + 1
  api.nvim_buf_set_text(buffer, 0, 20, 0, 20, {'!'})
  api.nvim_exec_autocmds('TextChanged', {buffer=buffer})
  move(2)
  assert(vim.wait(3000, function() return requests == expected end, 5), 'An edit reused stale semantic results')
  attached = false
  api.nvim_exec_autocmds('LspDetach', {buffer=buffer, data={client_id=1}})
  move(3)
  assert(vim.wait(3000, function() return #marks() == 0 and #vim.fn.getmatches() == 1 end, 5),
    'Detaching the provider must replace semantic ranges with the text fallback')
  attached = true
  expected = requests + 1
  api.nvim_exec_autocmds('LspAttach', {buffer=buffer, data={client_id=1}})
  move(4)
  assert(vim.wait(3000, function() return requests == expected and #marks() == 2 end, 5))
  expected = requests + 1
  move(14)
  assert(#marks() == 0, 'An unhighlighted occurrence with the same spelling must not reuse semantic results')
  assert(vim.wait(3000, function() return requests == expected and #marks() == 1 end, 5))
  assert(marks()[1][3] == 14, 'A shadowed symbol must get its own semantic range')
end)
vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all, api.nvim_buf_set_extmark = unpack(original)
assert(ok, err)
return measurements
`,
			[]
		]);
		context.diagnostic(JSON.stringify(result));
	} finally {
		await session.stop();
	}
});

for (const server of ['auto', 'legacy']) {
	test(`TypeScript ${server} occurrence highlights distinguish a shadowed variable after Unicode`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-occurrences-'));
		const grid = new Grid();
		let session: Session | undefined;
		try {
			await writeFile(join(root, 'tsconfig.json'), '{}');
			await writeFile(
				join(root, 'sample.ts'),
				[
					'export function outer() {',
					'  const value = 1;',
					'  console.log("日本😀", value);',
					'  function inner() { const value = 2; return value; }',
					'  return value;',
					'}'
				].join('\n')
			);
			session = await Session.create(root, (event) => {
				if (event.type === 'redraw') grid.apply(event.events);
			});
			const config = join(root, 'lsp.json');
			await writeFile(config, JSON.stringify({ typescript: { server } }));
			await session.client.request('nvim_exec_lua', [
				"vim.env.NIDO_LSP_CONFIG = ...; require('nido_typescript').setup()",
				[config]
			]);
			await session.openFile('sample.ts');
			await session.attach(100, 24);
			await session.client.request('nvim_exec_lua', [
				`
local api = vim.api
local ns = api.nvim_create_namespace('nvim.lsp.references')
assert(vim.wait(20000, function()
  return #vim.lsp.get_clients({bufnr=0, method='textDocument/documentHighlight'}) > 0
end, 20), 'TypeScript server did not attach')
local line = api.nvim_buf_get_lines(0, 2, 3, false)[1]
api.nvim_win_set_cursor(0, {3, line:find('value', 1, true) - 1})
api.nvim_exec_autocmds('CursorMoved', {buffer=0})
`,
				[]
			]);
			let positions: number[][] = [];
			for (let attempt = 0; attempt < 200 && positions.length < 3; attempt++) {
				await delay(100);
				positions = await session.client.request('nvim_exec_lua', [
					`
local api = vim.api
local ns = api.nvim_create_namespace('nvim.lsp.references')
local positions = {}
for _, mark in ipairs(api.nvim_buf_get_extmarks(0, ns, 0, -1, {})) do
  positions[#positions + 1] = {mark[2], mark[3]}
end
vim.cmd('redraw!')
return positions
`,
					[]
				]);
			}
			assert.deepEqual(positions, [
				[1, 8],
				[2, Buffer.byteLength('  console.log("日本😀", ')],
				[4, 9]
			]);
			await session.client.request('nvim_eval', ['1']);
			assert.ok(
				grid.cells.some((row) =>
					row.some((cell) => grid.highlights.get(cell.highlight)?.wordHighlight)
				),
				'Document highlights must reach the GUI grid'
			);
		} finally {
			await session?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});
}

test('cursor width follows wide cells and interpolates in both directions and during stationary edits', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 12, 3]],
		['grid_line', [1, 0, 0, [['a', 0], ['日'], [''], ['😀'], [''], ['e\u0301'], ['x']]]],
		['flush']
	]);
	const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
	Object.defineProperty(globalThis, 'document', {
		configurable: true,
		value: { hasFocus: () => true }
	});
	try {
		const media = { matches: false } as MediaQueryList;
		const cursor = new EditorCursor(
			grid,
			{} as HTMLElement,
			{} as HTMLTextAreaElement,
			media,
			false,
			() => {}
		);
		const update = (now: number, smooth = true): number =>
			cursor.update(now, smooth, false, true).width;
		assert.equal(update(0), 1);
		grid.cursor.column = 1;
		assert.equal(update(10), 1);
		assert.ok(update(60) > 1 && update(60) < 2);
		assert.equal(update(110), 2);
		grid.cursor.column = 3;
		assert.equal(update(120), 2, 'Emoji uses its continuation cell');
		grid.cursor.column = 5;
		update(130);
		assert.ok(update(135) > 1 && update(135) < 2);
		assert.equal(update(230), 1, 'Combining marks stay in one cell');
		grid.cells[0][5] = { text: '本', highlight: 0 };
		grid.cells[0][6] = { text: '', highlight: 0 };
		update(240);
		assert.ok(update(290) > 1 && update(290) < 2);
		assert.equal(update(340), 2);
		grid.cursor.column = 0;
		assert.equal(update(350, false), 1);
		grid.cursor.column = 1;
		(media as { matches: boolean }).matches = true;
		assert.equal(update(360), 2, 'Reduced motion skips interpolation');
	} finally {
		if (original) Object.defineProperty(globalThis, 'document', original);
		else Reflect.deleteProperty(globalThis, 'document');
	}
});

function withCursor(
	run: (grid: Grid, cursor: EditorCursor, media: { matches: boolean }) => void
): void {
	const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
	Object.defineProperty(globalThis, 'document', {
		configurable: true,
		value: { hasFocus: () => true }
	});
	try {
		const grid = new Grid();
		const media = { matches: false };
		const cursor = new EditorCursor(
			grid,
			{} as HTMLElement,
			{} as HTMLTextAreaElement,
			media as MediaQueryList,
			false,
			() => {}
		);
		run(grid, cursor, media);
	} finally {
		if (original) Object.defineProperty(globalThis, 'document', original);
		else Reflect.deleteProperty(globalThis, 'document');
	}
}

test('cursor keeps moving when repeat targets change on every animation frame', () => {
	withCursor((grid, cursor) => {
		cursor.update(0, true, false, true);
		for (let step = 1; step <= 120; step++) {
			grid.cursor.row = step;
			const position = cursor.update(step * (1000 / 60), true, false, true);
			if (step >= 4) {
				assert.ok(
					step - position.row < 1.01,
					`Cursor must follow rather than freeze: target ${step}, painted ${position.row}`
				);
			}
		}
	});
});

for (const fps of [60, 120, 165]) {
	for (const interval of [33, 16]) {
		test(`cursor follows held movement and reversals at ${fps} Hz / ${interval} ms repeats`, () => {
			for (const axis of ['row', 'column'] as const) {
				withCursor((grid, cursor) => {
					grid.cursor = { row: 200, column: 200 };
					cursor.update(0, true, false, true);
					const frameTime = 1000 / fps;
					let now = 0;
					for (const direction of [1, -1]) {
						const start = now + frameTime;
						const from = grid.cursor[axis];
						let lastTargetFrame = 0;
						for (let frame = 0; frame < fps * 2; frame++) {
							now = start + frame * frameTime;
							const count = Math.floor((now - start) / interval) + 1;
							const target = from + count * direction;
							if (grid.cursor[axis] !== target) lastTargetFrame = now;
							grid.cursor[axis] = target;
							const position = cursor.update(now, true, false, true);
							if (now > start + 200) {
								assert.ok(
									Math.abs(target - position[axis]) <
										Math.ceil(frameTime / interval) + 0.4,
									`${axis}: target ${target}, painted ${position[axis]}`
								);
							}
						}
						const deadline = lastTargetFrame + interval + frameTime * 2;
						const position = cursor.update(deadline, true, false, true);
						assert.equal(
							position[axis],
							grid.cursor[axis],
							'Releasing settles promptly'
						);
						assert.equal(cursor.animating, false);
						now = deadline + 200;
					}
				});
			}
		});
	}
}

test('cursor preserves single-step easing and resets repeat timing on interruptions', () => {
	withCursor((grid, cursor, media) => {
		cursor.update(0, true, false, true);
		grid.cursor.row = 1;
		assert.equal(cursor.update(10, true, false, true).row, 0);
		const halfway = cursor.update(60, true, false, true).row;
		assert.ok(halfway > 0 && halfway < 1, 'Single steps still animate');
		assert.equal(cursor.update(110, true, false, true).row, 1);

		let now = 120;
		for (const bypass of ['disabled', 'scroll', 'unfocused', 'reduced', 'reset'] as const) {
			grid.cursor.row++;
			if (bypass === 'reset') cursor.resetPosition();
			media.matches = bypass === 'reduced';
			const position = cursor.update(
				now,
				bypass !== 'disabled',
				bypass === 'scroll',
				bypass !== 'unfocused'
			);
			assert.equal(position.row, grid.cursor.row, `${bypass} snaps to the real position`);
			assert.equal(cursor.animating, false);
			media.matches = false;
			grid.cursor.row++;
			cursor.update(now + 1, true, false, true);
			const next = cursor.update(now + 51, true, false, true).row;
			assert.ok(next > grid.cursor.row - 1 && next < grid.cursor.row);
			assert.equal(cursor.update(now + 101, true, false, true).row, grid.cursor.row);
			now += 110;
		}
	});
});

test('hover strips trailing CR characters from CRLF fenced code blocks before highlighting', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		const blocks = (await session.client.request('nvim_exec_lua', [
			`local hover = require('nido_hover')
local original_clients, original_request, original_notify = vim.lsp.get_clients, vim.lsp.buf_request_all, vim.rpcnotify
local received
vim.lsp.get_clients = function(options)
  if options and options.method == 'textDocument/hover' then return {{}} end
  return original_clients(options)
end
vim.lsp.buf_request_all = function(_, method, _params, callback)
  if method == 'textDocument/hover' then
    callback({[1]={result={contents={kind='markdown', value='\`\`\`rust\\r\\nfn demo() {}\\r\\n\`\`\`\\r\\n'}}}})
    return function() end
  end
  return original_request(_, method, _params, callback)
end
vim.rpcnotify = function(channel, method, ...)
  if method == 'nido:hover' then received = select(3, ...) end
  return original_notify(channel, method, ...)
end
local ok, err = pcall(hover.show)
vim.lsp.get_clients, vim.lsp.buf_request_all, vim.rpcnotify = original_clients, original_request, original_notify
assert(ok, tostring(err))
return received`,
			[]
		])) as { text: string; color: string }[][][];
		assert.equal(blocks.length, 1);
		const line = blocks[0][0].map((span) => span.text).join('');
		assert.equal(line, 'fn demo() {}');
		assert.equal(line.includes('\r'), false);
	} finally {
		await session.stop();
	}
});

test('word highlights survive vim.NIL LSP payloads and externally cleared fallback matches', async () => {
	const session = await Session.create(process.cwd(), () => {});
	try {
		await session.attach(80, 24);
		await session.client.request('nvim_exec_lua', [
			`
local api = vim.api
local buffer = api.nvim_get_current_buf()
local ns = api.nvim_create_namespace('nvim.lsp.references')
api.nvim_buf_set_lines(buffer, 0, -1, false, {'alpha beta alpha'})

-- Text fallback path: clearing window matches externally must not cause matchdelete to throw.
api.nvim_win_set_cursor(0, {1, 0})
api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})
assert(vim.wait(3000, function() return #vim.fn.getmatches() > 0 end, 5), 'expected fallback match')
vim.fn.clearmatches()
api.nvim_win_set_cursor(0, {1, 6})
api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})

-- LSP path: vim.NIL result and vim.NIL err fields must be handled safely.
local callbacks, requests = {}, 0
local original = {vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all}
local client = {id=1, offset_encoding='utf-16'}
vim.lsp.get_clients = function(filter)
  if filter and filter.method == 'textDocument/documentHighlight' then return {client} end
  return original[1](filter)
end
vim.lsp.get_client_by_id = function(id) return id == 1 and client or original[2](id) end
vim.lsp.buf_request_all = function(buf, method, params, callback)
  if method ~= 'textDocument/documentHighlight' then return original[3](buf, method, params, callback) end
  requests = requests + 1
  callbacks[requests] = callback
  return function() end
end
local function request(column)
  api.nvim_win_set_cursor(0, {1, column})
  api.nvim_exec_autocmds('CursorMoved', {buffer=buffer})
  local expected = requests + 1
  assert(vim.wait(3000, function() return requests >= expected end, 5))
  return callbacks[requests]
end
local function marks() return api.nvim_buf_get_extmarks(buffer, ns, 0, -1, {}) end
local ok, err = pcall(function()
  local cb1 = request(0)
  cb1({[1]={err=vim.NIL, result={
    {range={start={line=0, character=0}, ['end']={line=0, character=5}}, kind=2},
    {range={start={line=0, character=11}, ['end']={line=0, character=16}}, kind=2},
  }}})
  assert(#marks() == 2, 'vim.NIL err should not suppress valid highlights')

  local cb2 = request(6)
  cb2({[1]={err=vim.NIL, result=vim.NIL}})
  assert(#marks() == 0, 'vim.NIL result should clear highlights without error')
end)
vim.lsp.get_clients, vim.lsp.get_client_by_id, vim.lsp.buf_request_all = unpack(original)
assert(ok, tostring(err))
`,
			[]
		]);
	} finally {
		await session.stop();
	}
});

test('hover diagnostics_at does not inflate end_col on the end line of multi-line diagnostics', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-hover-multiline-diag-'));
	let session: Session | undefined;
	const hoverEvents: { diagnostics?: { message: string }[] }[] = [];
	try {
		await writeFile(join(root, 'sample.ts'), 'const alpha = 123456;\nconst beta = 1;\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'hover') {
				hoverEvents.push({ diagnostics: event.diagnostics });
			}
		});
		await session.attach(80, 24);
		await session.openFile('sample.ts');

		await session.client.request('nvim_exec_lua', [
			`
local ns = vim.api.nvim_create_namespace('test_multiline_hover_diag')
vim.diagnostic.set(ns, 0, {
  { lnum = 0, col = 10, end_lnum = 1, end_col = 3, severity = vim.diagnostic.severity.ERROR, message = 'multiline' }
})
local hover = require('nido_hover')
local sp_in = vim.fn.screenpos(0, 2, 2)
hover.show_at(sp_in.row - 1, sp_in.col - 1)
`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		assert.equal(
			hoverEvents.some((e) => e.diagnostics?.some((d) => d.message === 'multiline')),
			true
		);

		hoverEvents.length = 0;
		await session.client.request('nvim_exec_lua', [
			`
local hover = require('nido_hover')
local sp_out = vim.fn.screenpos(0, 2, 7)
hover.show_at(sp_out.row - 1, sp_out.col - 1)
`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);
		assert.equal(
			hoverEvents.some((e) => e.diagnostics?.some((d) => d.message === 'multiline')),
			false
		);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('syntax highlighting themes recolor tokens independently of UI surface palettes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-syntax-theme-'));
	let session: Session | undefined;
	const readHl = async (name: string): Promise<{ fg?: number; bg?: number }> =>
		(await session!.client.request('nvim_exec_lua', [
			'return vim.api.nvim_get_hl(0, { name = ..., link = false })',
			[name]
		])) as { fg?: number; bg?: number };

	try {
		session = await Session.create(root, () => {});
		await session.attach(80, 24);

		// Default Azami syntax colors and #121212 editor background.
		assert.equal((await readHl('Normal')).bg, 0x121212);
		assert.equal((await readHl('@keyword')).fg, 0x569cd6);
		assert.equal((await readHl('@function.method')).fg, 0xdcdcaa);
		assert.equal((await readHl('@variable.parameter')).fg, 0xffb300);

		// Switching syntax theme updates token foregrounds while keeping Normal bg #121212.
		await session.applySyntaxTheme('tokyo-night');
		assert.equal((await readHl('Normal')).bg, 0x121212);
		assert.equal((await readHl('@keyword')).fg, 0x9d7cd8);
		assert.equal((await readHl('@function.method')).fg, 0x7aa2f7);
		assert.equal((await readHl('@variable.parameter')).fg, 0xe0af68);

		// Switching UI palette to midnight updates surface bg while preserving Tokyo Night syntax.
		await session.applyPalette('midnight');
		assert.equal((await readHl('Normal')).bg, 0x0b0b0c);
		assert.equal((await readHl('@keyword')).fg, 0x9d7cd8);
		assert.equal((await readHl('@function.method')).fg, 0x7aa2f7);

		// Switching syntax back to azami restores Azami foregrounds while preserving midnight bg.
		await session.applySyntaxTheme('azami');
		assert.equal((await readHl('Normal')).bg, 0x0b0b0c);
		assert.equal((await readHl('@keyword')).fg, 0x569cd6);
		assert.equal((await readHl('@function.method')).fg, 0xdcdcaa);
		assert.equal((await readHl('@variable.parameter')).fg, 0xffb300);

		// Switching UI palette back to dark restores #121212 surface bg.
		await session.applyPalette('dark');
		assert.equal((await readHl('Normal')).bg, 0x121212);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('syntax highlighting themes preserve diagnostic and message colors', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-syntax-diag-'));
	let session: Session | undefined;
	const readFg = async (name: string): Promise<number | undefined> =>
		(
			(await session!.client.request('nvim_exec_lua', [
				'return vim.api.nvim_get_hl(0, { name = ..., link = false })',
				[name]
			])) as { fg?: number }
		).fg;

	try {
		session = await Session.create(root, () => {});
		await session.attach(80, 24);

		for (const theme of ['gruvbox', 'monokai', 'tokyo-night'] as const) {
			await session.applySyntaxTheme(theme);
			assert.equal(await readFg('DiagnosticError'), 0xf44747);
			assert.equal(await readFg('DiagnosticWarn'), 0xdcdcaa);
			assert.equal(await readFg('DiagnosticInfo'), 0x569cd6);
			assert.equal(await readFg('DiagnosticHint'), 0x569cd6);
			assert.equal(await readFg('ErrorMsg'), 0xf44747);
			assert.equal(await readFg('WarningMsg'), 0xdcdcaa);
			assert.notEqual(await readFg('@keyword'), 0x569cd6);
			assert.notEqual(await readFg('@function.method'), 0xdcdcaa);
		}
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
