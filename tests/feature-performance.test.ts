import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	mkdtemp,
	mkdir,
	writeFile,
	readFile,
	rm,
	unlink,
	utimes,
	realpath
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Session } from '../src/main/session/session';
import { SessionFiles } from '../src/main/session/sessionFiles';
import { HistoryService } from '../src/main/history/historyService';
import type { LocalHistory } from '../src/main/history/localHistory';
import { SearchMatcher } from '../src/main/search/searchMatcher';
import { defaultSearchOptions } from '../src/shared/search';

test('consecutive searches reuse directory listings but read current contents and ignore rules', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-cache-')));
	try {
		execFileSync('git', ['init', '-q', root], { windowsHide: true });
		await writeFile(join(root, 'sample.txt'), 'first needle');
		const service = new SessionFiles(root, {} as Session['client']);
		const files = service.files.bind(service);
		let listings = 0;
		service.files = async (...args) => {
			listings++;
			return files(...args);
		};
		await service.searchText('needle');
		await writeFile(join(root, 'sample.txt'), 'second needle');
		const result = await service.searchText('needle');
		assert.equal(listings, 1, 'unchanged directories should be listed only once');
		assert.equal(result.matches[0].text, 'second needle');
		await writeFile(join(root, '.gitignore'), 'sample.txt\n');
		assert.equal((await service.searchText('needle')).matches.length, 0);
		await writeFile(join(root, 'new.txt'), 'new needle');
		const stamp = new Date(Date.now() + 2000);
		await utimes(root, stamp, stamp);
		assert.equal((await service.searchText('needle')).matches[0].path, 'new.txt');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('search workers are reused after success and replaced after cancellation', async () => {
	const first = new SearchMatcher('needle', defaultSearchOptions);
	await first.find('needle');
	const worker = Reflect.get(first, 'worker');
	first.close();
	const second = new SearchMatcher('猫', defaultSearchOptions);
	assert.equal((await second.find('猫'))[0].text, '猫');
	assert.equal(Reflect.get(second, 'worker'), worker);
	second.close();
	const slow = new SearchMatcher('(a+)+$', { ...defaultSearchOptions, regex: true });
	const running = slow.find('a'.repeat(80) + '!');
	slow.close();
	await assert.rejects(running, /cancelled/);
	const next = new SearchMatcher('fresh', defaultSearchOptions);
	try {
		assert.equal((await next.find('fresh'))[0].text, 'fresh');
		assert.notEqual(Reflect.get(next, 'worker'), worker);
	} finally {
		first.close();
		second.close();
		slow.close();
		next.close();
	}
});

async function withSession(check: (session: Session) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'nido-feature-performance-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.txt'), 'one\ntwo\n');
		session = await Session.create(root, () => {});
		await session.openFile('sample.txt');
		await check(session);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}

test('workspace grep skips line inspection in large nonmatching files', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-grep-performance-'));
	const query = 'grep-performance-target';
	const indexOf = String.prototype.indexOf;
	const includes = String.prototype.includes;
	let inspected = 0;
	try {
		for (let index = 0; index < 8; index++) {
			await writeFile(join(root, `empty-${index}.txt`), 'ordinary row\n'.repeat(4000));
		}
		await writeFile(join(root, 'match.txt'), `first\n日本語 ${query}\nlast\n`);
		const files = new SessionFiles(await realpath(root), {} as Session['client']);
		String.prototype.indexOf = function (search, position) {
			if (search === query) inspected++;
			return indexOf.call(this, search, position);
		};
		String.prototype.includes = function (search, position) {
			if (search === query) inspected++;
			return includes.call(this, search, position);
		};
		const result = await files.searchText(query);
		assert.deepEqual(result, {
			matches: [{ path: 'match.txt', line: 2, column: 11, text: `日本語 ${query}` }],
			truncated: false
		});
		assert.equal(inspected, 10, 'one search per file plus one after the matching line');
	} finally {
		String.prototype.includes = includes;
		String.prototype.indexOf = indexOf;
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('literal search stops scanning dense files at the result limit without splitting them', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-literal-search-')));
	const text = '猫 needle needle\r\nother\r\n'.repeat(30_000);
	const split = String.prototype.split;
	const indexOf = String.prototype.indexOf;
	let splits = 0;
	let boundaries = 0;
	try {
		await writeFile(join(root, 'dense.txt'), text);
		const files = new SessionFiles(root, {} as Session['client']);
		String.prototype.split = function (this: string, ...args: unknown[]) {
			if (String(this) === text) splits++;
			return Reflect.apply(split, this, args);
		} as typeof split;
		String.prototype.indexOf = function (search, position) {
			if (search === '\n' && String(this) === text) boundaries++;
			return indexOf.call(this, search, position);
		};
		const result = await files.searchText('needle');
		assert.equal(result.matches.length, 200);
		assert.equal(result.truncated, true);
		assert.deepEqual(result.matches.at(-1), {
			path: 'dense.txt',
			line: 399,
			column: 5,
			text: '猫 needle needle'
		});
		assert.equal(splits, 0, 'literal search must not split an entire matching file');
		assert.equal(boundaries, 401, 'line scanning stops as soon as truncation is known');
	} finally {
		String.prototype.split = split;
		String.prototype.indexOf = indexOf;
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('worker search caps dense results at the first 201 matching lines', async () => {
	const matcher = new SearchMatcher('needle', { ...defaultSearchOptions, regex: true });
	try {
		const matches = await matcher.find('日本語 needle\r\nordinary line\r\n'.repeat(15_000));
		assert.equal(matches.length, 201);
		assert.deepEqual(matches.at(-1), {
			line: 401,
			index: 4,
			column: 11,
			text: '日本語 needle'
		});
	} finally {
		matcher.close();
	}
});

test('worker search returns byte columns without splitting matching files again on the main thread', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-columns-')));
	const text = 'ordinary row\n'.repeat(10000) + '日本語 🦊 needle\n';
	const split = String.prototype.split;
	let mainSplits = 0;
	try {
		await writeFile(join(root, 'match.txt'), text);
		const files = new SessionFiles(root, {} as Session['client']);
		String.prototype.split = function (this: string, ...args: unknown[]) {
			if (String(this) === text) mainSplits++;
			return Reflect.apply(split, this, args);
		} as typeof split;
		const result = await files.searchText('needle', defaultSearchOptions);
		assert.deepEqual(result.matches, [
			{ path: 'match.txt', line: 10001, column: 16, text: '日本語 🦊 needle' }
		]);
		assert.ok(result.token, 'replacement tokens must remain available');
		assert.equal(mainSplits, 0, 'matching text must be split only in the search worker');
	} finally {
		String.prototype.split = split;
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('workspace search avoids clearing scratch buffers and inspects only bytes read from disk', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-scratch-')));
	const allocate = Buffer.alloc;
	const allocateUnsafe = Buffer.allocUnsafe;
	let cleared = 0;
	let buffers = 0;
	try {
		await writeFile(join(root, 'match.txt'), '日本語 needle\n');
		await writeFile(join(root, 'binary.txt'), Buffer.from('needle\0'));
		await writeFile(join(root, 'invalid.txt'), Buffer.from([0xff, ...Buffer.from('needle')]));
		await writeFile(join(root, 'empty.txt'), '');
		Buffer.alloc = (size, ...args) => {
			if (size === 1024 * 1024 + 1) cleared += size;
			return allocate(size, ...args);
		};
		Buffer.allocUnsafe = (size) => {
			const buffer = allocateUnsafe(size);
			if (size === 1024 * 1024 + 1) {
				buffers++;
				buffer.fill(0xff);
			}
			return buffer;
		};
		const files = new SessionFiles(root, {} as Session['client']);
		const result = await files.searchText('needle');
		assert.deepEqual(result, {
			matches: [{ path: 'match.txt', line: 1, column: 11, text: '日本語 needle' }],
			truncated: false
		});
		assert.equal(cleared, 0, 'search must not zero-fill scratch space');
		assert.equal(buffers, 4, 'a four-file search only needs four buffers');
	} finally {
		Buffer.alloc = allocate;
		Buffer.allocUnsafe = allocateUnsafe;
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('workspace grep batches directory ignores, bounds parallel reads and cancels in-flight searches', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-grep-batches-')));
	const previousTrace = process.env.GIT_TRACE2_EVENT;
	try {
		execFileSync('git', ['init', '-q', root], { windowsHide: true });
		await writeFile(join(root, '.gitignore'), '*.log\nignored/\n!dir-31/ignored.log\n');
		await mkdir(join(root, 'ignored'));
		await writeFile(join(root, 'ignored', 'secret.txt'), 'batch-target');
		await writeFile(join(root, 'tracked.log'), 'batch-target');
		execFileSync('git', ['add', '-f', '--', 'tracked.log'], { cwd: root, windowsHide: true });
		for (let i = 0; i < 32; i++) {
			const directory = join(root, `dir-${i}`);
			await mkdir(directory);
			await Promise.all(
				['one.txt', 'two.txt', 'ignored.log'].map((name) =>
					writeFile(join(directory, name), '日本語 batch-target\n')
				)
			);
		}
		const service = new SessionFiles(root, {} as Session['client']);
		const files = service.files.bind(service);
		const path = service.path.bind(service);
		let reading = 0;
		let maximum = 0;
		let cancel = false;
		service.files = async (directory, checkIgnored) => {
			assert.equal(checkIgnored, false, 'directories must share a Git ignore check');
			assert.notEqual(directory, 'ignored');
			return files(directory, checkIgnored);
		};
		service.path = async (relative) => {
			if (!relative.endsWith('.txt')) return path(relative);
			assert(!relative.includes('ignored'));
			reading++;
			maximum = Math.max(maximum, reading);
			try {
				if (cancel) {
					cancel = false;
					service.cancelFindFiles();
				}
				await new Promise((resolve) => setTimeout(resolve, 2));
				return await path(relative);
			} finally {
				reading--;
			}
		};
		const trace = join(root, '.git', 'nido-grep-trace.jsonl');
		process.env.GIT_TRACE2_EVENT = trace;
		const result = await service.searchText('batch-target');
		const commands = (await readFile(trace, 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as { event: string; argv?: string[] });
		assert.equal(
			commands.filter(
				({ event, argv }) => event === 'start' && argv?.includes('check-ignore')
			).length,
			1,
			'one native ignore process should serve all directory batches'
		);
		assert.equal(result.matches.length, 66);
		assert.equal(result.truncated, false);
		assert(maximum > 1 && maximum <= 8, `unexpected concurrency: ${maximum}`);
		assert(
			result.matches
				.filter((match) => match.path !== 'tracked.log')
				.every((match) => match.column === 11)
		);
		assert.deepEqual(
			await service.searchText('batch-target'),
			result,
			'parallel completion must not reorder results'
		);
		await writeFile(join(root, '.gitignore'), '*.log\nignored/\ndir-3/two.txt\n');
		assert.equal((await service.searchText('batch-target')).matches.length, 64);
		cancel = true;
		assert.deepEqual(await service.searchText('batch-target'), {
			matches: [],
			truncated: false
		});
	} finally {
		if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
		else process.env.GIT_TRACE2_EVENT = previousTrace;
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('line ending detection scans only changed lines and tracks inserts, deletes, options and reloads', () =>
	withSession(async (session) => {
		await session.client.request('nvim_exec_lua', [
			`
local api, module = vim.api, require('nido_eol')
local lines = {}
for i=1,10000 do lines[i] = 'row ' .. i end
api.nvim_buf_set_lines(0, 0, -1, false, lines)
assert(module.detect() == 'LF')
local get_lines = api.nvim_buf_get_lines
local full, read = 0, 0
api.nvim_buf_get_lines = function(buffer, first, last, strict)
  local result = get_lines(buffer, first, last, strict)
  if first == 0 and last == -1 then full = full + 1 end
  read = read + #result
  return result
end
local ok, err = pcall(function()
  for i=1,20 do
    api.nvim_buf_set_lines(0, 0, 1, false, {'edit ' .. i})
    assert(module.detect() == 'LF')
  end
  assert(full == 0 and read == 20, '20 edits read only 20 changed lines')
  api.nvim_buf_set_lines(0, 0, -1, false, {'one\\r', 'two'})
  assert(module.detect() == 'Mixed')
  vim.bo.endofline = false
  assert(module.detect() == 'CRLF')
  api.nvim_buf_set_lines(0, 0, 0, false, {'inserted'})
  assert(module.detect() == 'Mixed')
  api.nvim_buf_set_lines(0, 1, 2, false, {})
  assert(module.detect() == 'LF')
  vim.bo.fileformat = 'dos'
  assert(module.detect() == 'CRLF')
  vim.bo.fileformat = 'unix'
  assert(module.detect() == 'LF')
  vim.fn.writefile({'one\\r', 'two'}, api.nvim_buf_get_name(0))
  vim.cmd('edit! ++ff=unix')
  assert(module.detect() == 'Mixed', 'reload rebuilds line-ending metadata')
end)
api.nvim_buf_get_lines = get_lines
assert(ok, err)
`,
			[]
		]);
	}));

test('line ending detection follows scattered edits, joins and undo in a mixed file', () =>
	withSession(async (session) => {
		await session.client.request('nvim_exec_lua', [
			`
local api, module = vim.api, require('nido_eol')
local seed = 7
local function random(n) seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n end
local function line() return random(2) == 0 and ('cr ' .. random(9) .. '\\r') or ('lf ' .. random(9)) end
local function expected()
  local lines = api.nvim_buf_get_lines(0, 0, -1, false)
  local count, cr = #lines, 0
  for _, text in ipairs(lines) do if text:sub(-1) == '\\r' then cr = cr + 1 end end
  if not vim.bo.endofline then
    count = count - 1
    if lines[#lines]:sub(-1) == '\\r' then cr = cr - 1 end
  end
  return cr == 0 and 'LF' or cr < count and 'Mixed' or 'CRLF'
end
local lines = {}
for i = 1, 60 do lines[i] = line() end
api.nvim_buf_set_lines(0, 0, -1, false, lines)
vim.bo.undolevels = 1000
assert(module.detect() == expected())
for step = 1, 1500 do
  local count, kind = api.nvim_buf_line_count(0), random(7)
  if kind <= 1 then
    local first = random(count + 1)
    local last = math.min(count, first + random(4))
    local new = {}
    for i = 1, random(5) do new[i] = line() end
    if count - (last - first) + #new == 0 then new = {line()} end
    api.nvim_buf_set_lines(0, first, last, false, new)
  elseif kind == 2 then
    local row = random(count)
    local text = api.nvim_buf_get_lines(0, row, row + 1, false)[1]
    local column = random(#text + 1)
    local inserted = ({{'\\r'}, {'a'}, {'', ''}, {'b\\r', ''}})[random(4) + 1]
    api.nvim_buf_set_text(0, row, column, row, column, inserted)
  elseif kind == 3 and count > 1 then
    api.nvim_win_set_cursor(0, {random(count - 1) + 1, 0})
    vim.cmd('normal! J')
  elseif kind == 4 then
    pcall(vim.cmd, 'silent undo')
  elseif kind == 5 then
    pcall(vim.cmd, 'silent redo')
  else
    vim.bo.endofline = not vim.bo.endofline
  end
  vim.bo.undolevels = vim.bo.undolevels
  assert(module.detect() == expected(), 'line endings diverged at step ' .. step)
end
`,
			[]
		]);
	}));

test('reference searches cancel old requests, publish partial results and finish after a timeout', () =>
	withSession(async (session) => {
		await session.client.request('nvim_exec_lua', [
			`
local module = require('nido_references')
local clients, locations, notify, defer = vim.lsp.get_clients, vim.lsp.util.locations_to_items, vim.rpcnotify, vim.defer_fn
local latest, callbacks, cancelled = {}, {}, 0
vim.rpcnotify = function(channel, method, state, ...)
  if method == 'nido:references' then latest = vim.deepcopy(state); return end
  return notify(channel, method, state, ...)
end
vim.lsp.util.locations_to_items = function(items) return items end
vim.defer_fn = function(callback, delay) return defer(callback, delay == 10000 and 50 or delay) end
vim.lsp.get_clients = function(options)
  if not options or options.method ~= 'textDocument/references' then return clients(options) end
  return {
    {offset_encoding='utf-16', request=function(_, _, _, callback)
      callback(nil, {{filename=vim.api.nvim_buf_get_name(0), lnum=1, col=1, text='one'}})
      return true, 1
    end},
    {offset_encoding='utf-16', request=function(_, _, _, callback)
      table.insert(callbacks, callback); return true, #callbacks
    end, cancel_request=function() cancelled = cancelled + 1 end},
  }
end
local ok, err = pcall(function()
  module.find()
  assert(latest.loading and #latest.items == 1, 'fast server publishes results before slow server')
  local old_version = latest.version
  module.find()
  assert(cancelled == 1, 'new search cancels the old slow request')
  assert(not pcall(module.preview, 1, old_version), 'old result indices are rejected')
  callbacks[1](nil, {})
  assert(latest.loading, 'stale callbacks cannot finish a new search')
  assert(vim.wait(1000, function() return not latest.loading end, 5))
  assert(cancelled == 2 and #latest.items == 1 and latest.error:find('timed out'))
  callbacks[2](nil, {})
  assert(#latest.items == 1, 'late callbacks cannot replace the timeout result')
end)
vim.lsp.get_clients, vim.lsp.util.locations_to_items, vim.rpcnotify, vim.defer_fn = clients, locations, notify, defer
assert(ok, err)
`,
			[]
		]);
	}));

test('references retry ContentModified once when the source buffer is unchanged', () =>
	withSession(async (session) => {
		await session.client.request('nvim_exec_lua', [
			`
local module = require('nido_references')
local clients, locations, notify = vim.lsp.get_clients, vim.lsp.util.locations_to_items, vim.rpcnotify
local latest, requests = {}, {}
local modified = {code=vim.lsp.protocol.ErrorCodes.ContentModified, message='content modified'}
vim.rpcnotify = function(channel, method, state, ...)
  if method == 'nido:references' then latest = vim.deepcopy(state); return end
  return notify(channel, method, state, ...)
end
vim.lsp.util.locations_to_items = function(items) return items end
vim.lsp.get_clients = function(options)
  if not options or options.method ~= 'textDocument/references' then return clients(options) end
  return {{offset_encoding='utf-16', request=function(_, _, params, callback)
    requests[#requests+1] = {params=params, callback=callback}
    return true, #requests
  end}}
end
local ok, err = pcall(function()
  module.find()
  requests[1].callback(modified)
  assert(vim.wait(1000, function() return #requests == 2 end, 5), 'reference request was not retried')
  assert(latest.loading and latest.error == '', 'a retry must keep the list loading')
  assert(vim.deep_equal(requests[1].params, requests[2].params))
  requests[2].callback(nil, {{filename=vim.api.nvim_buf_get_name(0), lnum=1, col=1, text='one'}})
  assert(not latest.loading and #latest.items == 1 and latest.error == '')

  module.find()
  vim.api.nvim_buf_set_lines(0, 0, 1, false, {'edited'})
  requests[3].callback(modified)
  assert(vim.wait(1000, function() return not latest.loading end, 5))
  assert(#requests == 3 and latest.error == modified.message, 'changed content must not be retried')

  module.find()
  requests[4].callback(modified)
  assert(vim.wait(1000, function() return #requests == 5 end, 5))
  requests[5].callback(modified)
  assert(not latest.loading and latest.error == modified.message, 'only one retry is allowed')
end)
vim.lsp.get_clients, vim.lsp.util.locations_to_items, vim.rpcnotify = clients, locations, notify
assert(ok, err)
`,
			[]
		]);
	}));

test('debugger batches output bursts while final state and last output are immediate', () =>
	withSession(async (session) => {
		await session.client.request('nvim_exec_lua', [
			`
require('nido_debug').action('breakpoint', vim.g.nido_channel)
local dap, notify = require('dap'), vim.rpcnotify
local count, latest = 0, {}
vim.rpcnotify = function(channel, method, state, ...)
  if method == 'nido:debug' then count = count + 1; latest = vim.deepcopy(state); return end
  return notify(channel, method, state, ...)
end
local ok, err = pcall(function()
  for _=1,20 do dap.listeners.after.event_output.nido(nil, {output=string.rep('x', 1000)}) end
  assert(count == 0, 'output bursts wait for a single flush')
  assert(vim.wait(1000, function() return count == 1 end, 5))
  assert(#latest.output == 20000)
  dap.listeners.after.event_output.nido(nil, {output='tail'})
  dap.listeners.after.event_terminated.nido()
  assert(count == 2 and latest.status == 'finished' and latest.output:sub(-4) == 'tail')
  vim.wait(100, function() return false end, 5)
  assert(count == 2, 'final publication cancels the pending output flush')
end)
vim.rpcnotify = notify
assert(ok, err)
`,
			[]
		]);
	}));

test('Markdown snapshots skip unchanged text and follow unsaved edits', () =>
	withSession(async (session) => {
		await session.client.request('nvim_exec_lua', [
			"vim.bo.filetype='markdown'; vim.api.nvim_buf_set_lines(0, 0, -1, false, {'# Draft'})",
			[]
		]);
		const first = await session.markdownPreview();
		assert.equal(first.text, '# Draft');
		const unchanged = await session.markdownPreview(first.token);
		assert.equal(unchanged.text, undefined);
		assert.equal(unchanged.token, first.token);
		await session.client.request('nvim_exec_lua', [
			"vim.api.nvim_buf_set_lines(0, 0, 1, false, {'# Changed'})",
			[]
		]);
		const changed = await session.markdownPreview(first.token);
		assert.equal(changed.text, '# Changed');
		assert.notEqual(changed.token, first.token);
		assert.equal(await session.modified(), true);
	}));

test('queued history previews only calculate the latest request', async () => {
	let calculated = 0;
	const snapshot = {
		path: '/notes.txt',
		buffer: 1,
		tick: 1,
		fileformat: 'unix',
		endOfLine: true,
		modified: false,
		text: 'current\n'
	};
	const session = {
		historyCurrent: async () => snapshot,
		historyDiff: async () => {
			calculated++;
			return '';
		}
	} as unknown as Session;
	const store = {
		version: async (_path: string, id: string) => ({
			id,
			timestamp: 1,
			kind: 'draft',
			bytes: 8,
			lines: 1,
			text: 'before\n'
		})
	} as unknown as LocalHistory;
	const service = new HistoryService(store);
	const results = await Promise.allSettled(
		Array.from({ length: 20 }, (_, i) => service.preview(session, snapshot.path, String(i)))
	);
	assert.equal(calculated, 1);
	assert.equal(results.filter((result) => result.status === 'rejected').length, 19);
	assert.equal(results[19].status, 'fulfilled');
});

test('file search finds matches past 5000 entries and twelve levels, supports cancellation and refreshes cached directories', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-file-search-'));
	try {
		await mkdir(join(root, 'a'));
		for (let start = 0; start < 5100; start += 100) {
			await Promise.all(
				Array.from({ length: 100 }, (_, i) =>
					writeFile(join(root, 'a', `file-${start + i}.txt`), '')
				)
			);
		}
		const deep = Array(14).fill('deep').join('/');
		await mkdir(join(root, deep), { recursive: true });
		await writeFile(join(root, deep, 'unique-target.ts'), '');
		const files = new SessionFiles(await realpath(root), {} as Session['client']);
		assert.equal((await files.findFiles()).length, 100);
		assert.equal((await files.findFiles('file-5099')).length, 1);
		assert.equal((await files.findFiles('unique-target')).length, 1);
		const pending = files.findFiles('no-match');
		files.cancelFindFiles();
		assert.deepEqual(await pending, []);
		const small = join(root, 'small');
		await mkdir(small);
		await writeFile(join(small, 'before.txt'), '');
		const cached = new SessionFiles(await realpath(small), {} as Session['client']);
		let reads = 0;
		const read = cached.files.bind(cached);
		cached.files = async (...args) => {
			reads++;
			return read(...args);
		};
		await cached.findFiles();
		await cached.findFiles();
		assert.equal(reads, 1, 'unchanged directory entries are reused');
		await writeFile(join(small, 'added.txt'), '');
		const changedTime = new Date(Date.now() + 1000);
		await utimes(small, changedTime, changedTime);
		assert.equal((await cached.findFiles('added')).length, 1);
		await unlink(join(small, 'added.txt'));
		const removedTime = new Date(Date.now() + 2000);
		await utimes(small, removedTime, removedTime);
		assert.equal((await cached.findFiles('added')).length, 0);
		await cached.fileAction('createFile', 'created.txt', '', async () => {});
		assert.equal((await cached.findFiles('created')).length, 1);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
