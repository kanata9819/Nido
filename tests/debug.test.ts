import { removeSessionWorkspace } from './helpers/files';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';

test('breakpoint commands list and clear locations across files before debugging', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-breakpoints-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		for (const file of ['first.txt', 'second.txt']) {
			await writeFile(join(root, file), 'one\ntwo\n');
			await session.openFile(file);
			await session.debug('breakpoint');
		}
		assert.equal(session.state.debug?.breakpoints?.length, 2);
		await session.debug('gotoBreakpoint', 1);
		assert.match(String(await session.client.request('nvim_buf_get_name', [0])), /first\.txt$/);
		await session.debug('listBreakpoints');
		const lua = (code: string): Promise<unknown> =>
			session!.client.request('nvim_exec_lua', [code, []]);
		assert.equal(await lua('return vim.bo.buftype'), 'quickfix');
		assert.equal(await lua('return #vim.fn.getqflist()'), 2);
		await session.debug('clearBreakpoints');
		assert.equal(await lua('return #vim.fn.getqflist()'), 0);
		assert.equal(await lua("return vim.tbl_isempty(require('dap.breakpoints').get())"), true);
		await session.debug('clearBreakpoints');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('runnable handles nil executableArgs and truncates multibyte output on UTF-8 boundaries', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-debug-utf8-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		const result = (await session.client.request('nvim_exec_lua', [
			`local debugger = require('nido_debug')
local spawned
local orig_system = vim.system
vim.system = function(cmd, opts, on_exit)
  spawned = { cmd = cmd, opts = opts }
  -- Emit >20000 bytes of 3-byte UTF-8 box-drawing / Japanese text so a naive byte slice splits mid-rune.
  local chunk = string.rep('あ', 7000) -- 21000 bytes
  opts.stdout(nil, chunk)
  vim.schedule(function()
    on_exit({ code = 0, signal = 0 })
  end)
  return { kill = function() end }
end
local ok, err = pcall(function()
  debugger.runnable({
    kind = 'cargo',
    label = 'cargo run',
    args = { cargoArgs = { 'run' } }
  }, false, vim.g.nido_channel)
end)
assert(ok, tostring(err))
vim.wait(1000, function() return spawned ~= nil end)
vim.wait(200, function() return false end)
vim.system = orig_system
return spawned.cmd`,
			[]
		])) as string[];
		assert.deepEqual(result, ['cargo', 'run']);

		// Wait briefly for the 50ms debounced nido:debug notification to publish.
		for (let i = 0; i < 40 && !session.state.debug?.output.includes('あ'); i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		const debugOutput = session.state.debug?.output ?? '';
		assert.ok(debugOutput.length > 0);
		// Must not contain U+FFFD replacement character or broken UTF-8 sequences.
		assert.equal(debugOutput.includes('\uFFFD'), false);
		assert.ok(Buffer.byteLength(debugOutput, 'utf8') <= 20000);
		assert.match(debugOutput, /^あ+(Process exited: 0\n)?$/);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test(
	'Rust runnables execute main, individual tests and modules with lenses only on tests',
	{ timeout: 90000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-runnables-'));
		let session: Session | undefined;
		const notices: string[] = [];
		try {
			await mkdir(join(root, 'src'));
			await writeFile(
				join(root, 'Cargo.toml'),
				'[package]\nname="nido_runnable_test"\nversion="0.1.0"\nedition="2021"\n'
			);
			await writeFile(
				join(root, 'src/main.rs'),
				[
					'fn main() {',
					'    println!("main-ran");',
					'}',
					'#[cfg(test)]',
					'mod tests {',
					'    #[test]',
					'    fn first() {',
					'        let value = 42;',
					'        println!("first-ran={value}");',
					'    }',
					'    #[test]',
					'    fn second() { println!("second-ran"); }',
					'}',
					''
				].join('\n')
			);
			session = await Session.create(root, (event) => {
				if (event.type === 'notification' || event.type === 'error')
					notices.push(event.message);
			});
			await session.openFile('src/main.rs');
			const lua = (code: string): Promise<unknown> =>
				session!.client.request('nvim_exec_lua', [code, []]);
			const wait = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
				for (let i = 0; i < 300; i++) {
					if (await condition()) return;
					if (session!.state.debug?.status === 'error')
						throw new Error(session!.state.debug.output);
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				throw new Error(JSON.stringify({ debug: session!.state.debug, notices }));
			};
			await wait(
				async () =>
					Number(
						await lua(
							`local client = vim.lsp.get_clients({bufnr=0, name='rust_analyzer'})[1]
if not client or not client.initialized then return 0 end
local response = client:request_sync('experimental/runnables',
  {textDocument={uri=vim.uri_from_bufnr(0)}, position=vim.NIL}, 1000, 0)
return response and response.result and #vim.tbl_filter(function(item)
  return item.kind == 'cargo' and item.location and item.location.targetRange
end, response.result) or 0`
						)
					) >= 4
			);
			await wait(
				async () =>
					(await lua(
						"return #vim.api.nvim_buf_get_extmarks(0, vim.api.nvim_create_namespace('nido_runnables'), 0, -1, {})"
					)) === 2
			);
			assert.deepEqual(
				await lua(
					"return vim.tbl_map(function(m) return m[2] end, vim.api.nvim_buf_get_extmarks(0, vim.api.nvim_create_namespace('nido_runnables'), 0, -1, {}))"
				),
				[6, 11]
			);
			const run = async (line: number): Promise<void> => {
				const previous = session!.state.debug;
				await session!.input(`${line}Gg`);
				if (line === 8) {
					// Pause past timeoutlen before Shift+R inside the individual test.
					await new Promise((resolve) => setTimeout(resolve, 450));
				}
				await session!.input('R');
				await wait(
					() =>
						session!.state.debug !== previous &&
						session!.state.debug?.status === 'finished'
				);
			};
			await run(2);
			assert.match(session.state.debug!.output, /main-ran/);
			await run(8);
			assert.match(session.state.debug!.output, /first-ran=42/);
			assert.doesNotMatch(session.state.debug!.output, /second-ran/);
			await run(5);
			assert.match(session.state.debug!.output, /first-ran=42/);
			assert.match(session.state.debug!.output, /second-ran/);
			await session.input('9G');
			await wait(async () => (await lua('return vim.api.nvim_win_get_cursor(0)[1]')) === 9);
			await session.debug('breakpoint');
			await session.input('gD');
			await wait(
				() => session!.state.debug?.status === 'paused' && !!session!.state.debug.location
			);
			assert.match(session.state.debug!.location!, /main.rs:9$/);
			// println! can resolve to several breakpoint locations on the same source line.
			await session.debug('breakpoint');
			await session.debug('start');
			await wait(() => session!.state.debug?.status === 'finished');
			await wait(() => /first-ran=42/.test(session!.state.debug?.terminal || ''));
			assert.doesNotMatch(session.state.debug!.terminal || '', /second-ran/);
			await lua("vim.api.nvim_buf_set_lines(0, 0, -1, false, {'fn main() {}'})");
			await session.input('gggR');
			await wait(() => notices.some((message) => /Save modified files/.test(message)));
		} finally {
			await session?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
);

test(
	'CodeLLDB builds Rust, stops at a breakpoint, steps and reports variables',
	{ timeout: 90000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-debug-'));
		let session: Session | undefined;
		try {
			await mkdir(join(root, 'src'));
			await writeFile(
				join(root, 'Cargo.toml'),
				'[package]\nname="nido_debug_test"\nversion="0.1.0"\nedition="2021"\n'
			);
			await writeFile(
				join(root, 'src/main.rs'),
				'fn double(x: i32) -> i32 {\n    x * 2\n}\nfn main() {\n    let mut number = 21; let mut pair = [number, 22];\n    let answer = double(number);\n    println!("answer={answer}");\n    number += 1;\n    pair[0] = number;\n    println!("{pair:?} {number}");\n}\n'
			);
			session = await Session.create(root, () => {});
			await session.openFile('src/main.rs');
			await session.client.request('nvim_win_set_cursor', [0, [6, 4]]);
			await session.debug('breakpoint');
			const wait = async (condition: () => boolean): Promise<void> => {
				for (let i = 0; i < 300; i++) {
					if (condition()) return;
					if (session!.state.debug?.status === 'error')
						throw new Error(session!.state.debug.output);
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				throw new Error(JSON.stringify(session!.state.debug));
			};
			await session.debug('start');
			await wait(
				() =>
					session!.state.debug?.status === 'paused' &&
					!!session!.state.debug?.variables.length
			);
			assert.match(session.state.debug!.location!, /main.rs:6$/);
			assert.ok(
				session.state.debug!.variables.some((v) => v.name === 'number' && v.value === '21')
			);
			assert.ok(
				session.state.debug?.frames?.some((frame) => frame.current && frame.line === 6)
			);
			await session.debug('watch', 'number');
			await wait(() => session!.state.debug?.watches?.[0]?.value === '21');
			await session.debug('unwatch', 1);
			await wait(() => session!.state.debug?.watches?.length === 0);
			const pair = session.state.debug!.variables.find((v) => v.name === 'pair')!;
			assert.equal(pair.expandable, true);
			await session.debug('variable', pair.id);
			await wait(() => session!.state.debug!.variables.some((v) => v.parent === pair.id));
			assert.ok(
				session.state.debug!.variables.some((v) => v.parent === pair.id && v.value === '21')
			);
			await session.debug('into');
			await wait(() => /main.rs:2$/.test(session!.state.debug?.location || ''));
			await session.debug('frame', 2);
			await wait(() => session!.state.debug?.frames?.[1]?.current === true);
			await session.debug('frame', 1);
			await wait(() => session!.state.debug?.frames?.[0]?.current === true);
			await session.debug('out');
			await wait(() => /main.rs:[67]$/.test(session!.state.debug?.location || ''));
			await session.debug('over');
			await wait(
				() =>
					session!.state.debug?.variables.some(
						(v) => v.name === 'answer' && v.value === '42'
					) || false
			);
			await session.debug('over');
			await wait(() => /main.rs:8$/.test(session!.state.debug?.location || ''));
			await session.debug('over');
			await wait(() =>
				session!.state.debug!.variables.some(
					(v) => v.name === 'number' && v.value === '22' && v.changed
				)
			);
			await session.debug('over');
			await wait(() =>
				session!.state.debug!.variables.some(
					(v) => v.depth === 1 && v.value === '22' && v.changed
				)
			);
			const expandedPair = session.state.debug!.variables.find((v) => v.name === 'pair')!;
			assert.equal(expandedPair.expanded, true, 'expanded arrays survive stepping');
			await session.debug('variable', expandedPair.id);
			await wait(() => !session!.state.debug!.variables.some((v) => v.depth === 1));
			await session.debug('start');
			await wait(() => session!.state.debug?.status === 'finished');
			await wait(() => /answer=42/.test(session!.state.debug?.terminal || ''));
			assert.equal(
				await session.modified(),
				false,
				'debug output is not an unsaved source file'
			);
			await session.debug('start');
			await wait(() => session!.state.debug?.status === 'paused');
			await session.debug('stop');
			for (let i = 0; i < 100; i++) {
				if (
					await session.client.request('nvim_exec_lua', [
						"return require('dap').session() == nil",
						[]
					])
				)
					break;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			assert.equal(
				await session.client.request('nvim_exec_lua', [
					"return require('dap').session() == nil",
					[]
				]),
				true
			);
			await session.client.request('nvim_exec_lua', [
				"vim.api.nvim_buf_set_lines(0, 0, -1, false, {'not valid rust'})",
				[]
			]);
			await assert.rejects(session.debug('start'), /Save modified files/);
			await session.save();
			await session.debug('start');
			for (let i = 0; i < 100 && session.state.debug?.status !== 'error'; i++)
				await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(session.state.debug?.status, 'error');
			assert.match(session.state.debug!.output, /Cargo build failed/);
		} finally {
			await session?.stop();
			await removeSessionWorkspace(root);
		}
	}
);

test('runnable transitions debug state to error when spawning cargo fails synchronously', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-debug-spawn-fail-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		for (const debug of [false, true]) {
			const error = (await session.client.request('nvim_exec_lua', [
				`local debug = ...
local debugger = require('nido_debug')
local orig_system = vim.system
vim.system = function()
  error('ENOENT: cargo not found', 0)
end
local ok, err = pcall(debugger.runnable, {
  kind = 'cargo',
  label = 'cargo test',
  args = { cargoArgs = { 'test' } }
}, debug, vim.g.nido_channel)
vim.system = orig_system
assert(not ok, 'expected spawn failure')
return tostring(err)`,
				[debug]
			])) as string;
			assert.match(error, /cargo not found/);
			for (let i = 0; i < 40 && session.state.debug?.status !== 'error'; i++) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(session.state.debug?.status, 'error');
			assert.match(session.state.debug?.output ?? '', /cargo not found/);
		}
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('debug build ignores non-table JSON lines and malformed Cargo artifacts in stdout', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-debug-json-'));
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {});
		await session.client.request('nvim_exec_lua', [
			`local debugger = require('nido_debug')
local orig_system = vim.system
vim.system = function(_cmd, _opts, on_exit)
  vim.schedule(function()
    on_exit({
      code = 0,
      signal = 0,
      stdout = table.concat({
        '123',
        'true',
        'null',
        '"plain string"',
        '{"reason":"compiler-artifact","executable":"/tmp/no-profile"}',
        '{"reason":"compiler-message","message":null}',
        '{"reason":"compiler-message","message":{"rendered":"warning: sample\\\\n"}}',
        '{"reason":"compiler-artifact","executable":"/tmp/bin-a","profile":{"test":false},"target":{"name":"alpha"}}',
        '{"reason":"compiler-artifact","executable":"/tmp/bin-b","profile":{"test":false},"target":{"name":"beta"}}',
      }, '\\n'),
      stderr = '',
    })
  end)
  return { kill = function() end }
end
local ok, err = pcall(debugger.action, 'start', vim.g.nido_channel)
vim.system = orig_system
assert(ok, tostring(err))`,
			[]
		]);
		for (let i = 0; i < 40 && session.state.debug?.status !== 'select'; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(session.state.debug?.status, 'select');
		assert.deepEqual(session.state.debug?.targets, [
			{ name: 'alpha', path: '/tmp/bin-a' },
			{ name: 'beta', path: '/tmp/bin-b' }
		]);
		assert.match(session.state.debug?.output ?? '', /warning: sample/);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
