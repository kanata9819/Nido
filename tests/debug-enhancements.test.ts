import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import type { DebugState } from '../src/shared/types';
import { removeSessionWorkspace } from './helpers/files';

test('conditionalBreakpoint stores condition and eval evaluates expressions when paused', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-debug-enhancements-'));
	let session: Session | undefined;
	const debugStates: DebugState[] = [];
	try {
		await writeFile(join(root, 'main.rs'), 'fn main() {\n  let x = 42;\n}\n');
		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.debug) {
				debugStates.push(event.state.debug);
			} else if (event.type === 'state' && event.state.debug) {
				debugStates.push(event.state.debug);
			}
		});
		await session.attach(80, 24);
		await session.openFile('main.rs');
		await session.client.request('nvim_win_set_cursor', [0, [2, 0]]);

		// Set conditional breakpoint.
		await session.debug('conditionalBreakpoint', 'x > 10');
		await session.client.request('nvim_eval', ['1']);
		const withCond = debugStates.at(-1);
		assert.ok(withCond?.breakpoints?.length === 1);
		assert.equal(withCond.breakpoints[0].line, 2);
		assert.equal(withCond.breakpoints[0].condition, 'x > 10');

		// Eval fails cleanly when not paused.
		await assert.rejects(() => session!.debug('eval', 'x + 1'), /Pause the debugger/);

		// Stub a paused DAP session and evaluate an expression.
		await session.client.request('nvim_exec_lua', [
			`local dap = require('dap')
local original_session = dap.session
dap.session = function()
  return {
    stopped_thread_id = 1,
    current_frame = { id = 7 },
    request = function(_, method, params, cb)
      if method == 'evaluate' then
        cb(nil, { result = params.expression .. ' => 43' })
      end
    end
  }
end
_G.__restore_nido_debug_eval = function() dap.session = original_session end`,
			[]
		]);

		await session.debug('eval', 'x + 1');
		await session.client.request('nvim_eval', ['1']);
		const afterEval = debugStates.at(-1);
		assert.ok(afterEval);
		assert.match(afterEval.output, /> x \+ 1\nx \+ 1 => 43/);

		await session.client.request('nvim_exec_lua', ['_G.__restore_nido_debug_eval()', []]);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('start reads .nido/launch.json and offers multiple configurations for selection', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-launch-json-'));
	let session: Session | undefined;
	const debugStates: DebugState[] = [];
	try {
		await mkdir(join(root, '.nido'));
		await writeFile(
			join(root, '.nido', 'launch.json'),
			JSON.stringify({
				configurations: [
					{ name: 'App Server', type: 'node', request: 'launch' },
					{ name: 'Worker', type: 'node', request: 'launch' }
				]
			})
		);
		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.debug) {
				debugStates.push(event.state.debug);
			} else if (event.type === 'state' && event.state.debug) {
				debugStates.push(event.state.debug);
			}
		});
		await session.attach(80, 24);
		await session.debug('start');
		await session.client.request('nvim_eval', ['1']);

		const selectState = debugStates.at(-1);
		assert.ok(selectState);
		assert.equal(selectState.status, 'select');
		assert.deepEqual(selectState.targets, [
			{ name: 'App Server', path: 'node' },
			{ name: 'Worker', path: 'node' }
		]);

		// Stopping clears launch_configs so a subsequent launch does not hijack Cargo targets.
		await session.debug('stop');
		await assert.rejects(session.debug('launch', 1), /No target selection pending/);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('launch.json validates unknown adapters, parses JSONC, rejects malformed JSON, and removes stale custom adapters', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-launch-json-fixes-'));
	let session: Session | undefined;
	const debugStates: DebugState[] = [];
	try {
		await mkdir(join(root, '.nido'));
		await writeFile(
			join(root, '.nido', 'launch.json'),
			'\uFEFF{\n  // JSONC comment\n  "adapters": { "custom_dbg": { "type": "server", "port": 1234 } },\n  "configurations": [\n    { "name": "Missing", "type": "missing_adapter", "request": "launch" },\n  ],\n}\n'
		);
		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.debug) {
				debugStates.push(event.state.debug);
			} else if (event.type === 'state' && event.state.debug) {
				debugStates.push(event.state.debug);
			}
		});
		await session.attach(80, 24);

		// Unregistered adapter must reject instead of sticking in 'starting'.
		await assert.rejects(session.debug('start'), /Unknown debug adapter: missing_adapter/);
		assert.notEqual(debugStates.at(-1)?.status, 'starting');

		// Custom adapter was registered from JSONC; removing it from launch.json cleans dap.adapters.
		const hasCustom = await session.client.request('nvim_exec_lua', [
			"return require('dap').adapters.custom_dbg ~= nil",
			[]
		]);
		assert.equal(hasCustom, true);

		await writeFile(join(root, '.nido', 'launch.json'), '{ invalid json');
		await assert.rejects(session.debug('start'), /Invalid \.nido\/launch\.json/);
		const hasCustomAfter = await session.client.request('nvim_exec_lua', [
			"return require('dap').adapters.custom_dbg ~= nil",
			[]
		]);
		assert.equal(hasCustomAfter, false);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('watch ignores nil or empty expressions without throwing and adds valid string expressions', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-debug-watch-guard-'));
	let session: Session | undefined;
	const debugStates: DebugState[] = [];
	try {
		session = await Session.create(root, (event) => {
			if (event.type === 'statePatch' && event.state.debug) {
				debugStates.push(event.state.debug);
			} else if (event.type === 'state' && event.state.debug) {
				debugStates.push(event.state.debug);
			}
		});
		await session.attach(80, 24);

		await session.debug('watch', '');
		await session.client.request('nvim_exec_lua', [
			"require('nido_debug').action('watch', 0, nil)",
			[]
		]);
		await session.debug('watch', '  counter + 1  ');
		await session.client.request('nvim_eval', ['1']);

		const latest = debugStates.at(-1);
		assert.ok(latest);
		assert.deepEqual(
			latest.watches?.map((w) => w.expression),
			['counter + 1']
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
