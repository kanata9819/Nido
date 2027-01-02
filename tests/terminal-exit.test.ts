import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/main/session/session';
import type { NidoEvent } from '../src/shared/types';

test(
	'shell exit closes only its terminal, clears ownership and allows a fresh shell',
	{ timeout: 30000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-terminal-exit-'));
		const events: NidoEvent[] = [];
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, (event) => events.push(event));
			const terminal = await owner.openTerminal('cmd.exe');
			// Each restart stops the previous job; its callback must leave the replacement alive.
			await terminal.startTerminal('cmd.exe');
			await terminal.startTerminal('powershell.exe');
			assert.equal(await terminal.inputMode(), 't');
			const closed = once(terminal.process, 'close');
			await terminal.input('exit<CR>');
			await closed;
			assert.equal(terminal.process.exitCode, 0);
			assert.equal(owner.process.exitCode, null);
			assert.equal(owner.terminal, undefined);
			assert.equal(owner.workspace.terminalId, undefined);
			assert.equal((await owner.snapshot()).terminal, false);
			assert.equal(
				events.filter(
					(event) => event.type === 'exit' && event.id === terminal.workspace.id
				).length,
				1
			);
			assert.deepEqual(
				events.filter((event) => event.type === 'error'),
				[]
			);

			const reopened = await owner.openTerminal('cmd.exe');
			assert.notEqual(reopened.workspace.id, terminal.workspace.id);
			assert.equal(await reopened.inputMode(), 't');
			const reopenedClosed = once(reopened.process, 'close');
			await reopened.input('exit /b 7<CR>');
			await reopenedClosed;
			assert.equal(owner.terminal, undefined);
			assert.deepEqual(
				events.filter((event) => event.type === 'error'),
				[]
			);
		} finally {
			await owner?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
);

/** Whether the process with this ID is still running. */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test(
	'stopping a terminal ends its shells, including restarted ones, before Neovim exits',
	{ timeout: 30000, skip: process.platform !== 'win32' && 'Windows console behavior' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-terminal-stop-'));
		const pids: number[] = [];
		let terminal: Session | undefined;
		try {
			terminal = await Session.create(root, () => {});
			const session = terminal;
			// A shell that is still starting when its console closes misses the close and keeps
			// running. This stand-in waits in its close handler instead (Node.js with a SIGHUP
			// listener), so only a kill ends it while the test runs.
			const command = [
				process.execPath,
				'-e',
				"process.on('SIGHUP', () => {}); setInterval(() => {}, 1000); console.log('ready')"
			];
			for (let shell = 0; shell < 2; shell++) {
				// The second start restarts the shell, which stops the first one.
				pids.push(
					(await session.client.request('nvim_exec_lua', [
						"require('nido_terminal').start('cmd.exe', ...) return vim.fn.jobpid(vim.b.terminal_job_id)",
						[command]
					])) as number
				);
				for (let attempt = 0; ; attempt++) {
					const text = (await session.client.request('nvim_exec_lua', [
						"return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n')",
						[]
					])) as string;
					if (text.includes('ready')) {
						break;
					}
					assert.ok(attempt < 500, 'The stand-in shell did not start.');
					await new Promise((done) => setTimeout(done, 10));
				}
			}
			await session.stop();
			assert.equal(session.process.exitCode, 0);
			assert.equal(session.process.signalCode, null);
			assert.deepEqual(pids.filter(running), []);
		} finally {
			await terminal?.stop();
			for (const pid of pids.filter(running)) {
				process.kill(pid);
			}
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
);

test(
	'a standalone shell exits through the normal workspace lifecycle',
	{ timeout: 15000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-standalone-exit-'));
		const events: NidoEvent[] = [];
		let terminal: Session | undefined;
		try {
			terminal = await Session.create(root, (event) => events.push(event));
			await terminal.startTerminal('cmd.exe');
			const closed = once(terminal.process, 'close');
			await terminal.input('exit<CR>');
			await closed;
			assert.equal(terminal.process.exitCode, 0);
			assert.equal(events.filter((event) => event.type === 'exit').length, 1);
			assert.deepEqual(
				events.filter((event) => event.type === 'error'),
				[]
			);
		} finally {
			await terminal?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
);

test(
	'openTerminal immediately after closeTerminal starts fresh instead of failing with Terminal was closed',
	{ timeout: 30000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-terminal-reopen-race-'));
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, () => {});
			const first = owner.openTerminal(process.platform === 'win32' ? 'cmd.exe' : 'auto');
			const closing = owner.closeTerminal();
			const second = owner.openTerminal(process.platform === 'win32' ? 'cmd.exe' : 'auto');
			await assert.rejects(first, /Terminal was closed/);
			await closing;
			const terminal = await second;
			assert.equal(terminal.running, true);
			assert.equal(owner.workspace.terminalId, terminal.workspace.id);
		} finally {
			await owner?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}
);
