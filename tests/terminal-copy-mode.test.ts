import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/main/session/session';
import { clipboardWriter } from '../src/main/platform/clipboardWriter';
import type { NidoEvent, SessionState } from '../src/shared/types';

const shell = process.platform === 'win32' ? 'cmd.exe' : 'auto';

/** The copy mode the session last reported to the renderer. */
function reportedCopyMode(events: NidoEvent[], id: string): boolean | undefined {
	let copyMode: boolean | undefined;
	for (const event of events) {
		if ((event.type === 'state' || event.type === 'statePatch') && event.id === id) {
			const state = event.state as Partial<SessionState>;
			if ('copyMode' in state) {
				copyMode = state.copyMode;
			}
		}
	}
	return copyMode;
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
	for (let attempt = 0; attempt < 100 && !check(); attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.ok(check(), message);
}

test(
	'terminal copy mode accepts a multi-key command one key at a time',
	{ timeout: 15000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-copy-mode-prefix-'));
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, () => {});
			const terminal = await owner.openTerminal(shell);
			await terminal.enterCopyMode();
			await terminal.input('G');
			const first = terminal.input('g');
			const second = terminal.input('g');
			const completed = await Promise.race([
				Promise.all([first, second]).then(() => true),
				new Promise<boolean>((resolve) => {
					setTimeout(() => resolve(false), 2000).unref();
				})
			]);
			assert.equal(completed, true);
			assert.equal(await terminal.inputMode(), 'nt');
			assert.equal(await terminal.client.request('nvim_eval', ['line(".")']), 1);
			const closed = once(terminal.process, 'close');
			await terminal.input('q');
			await terminal.input('exit<CR>');
			await closed;
		} finally {
			await owner?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test(
	'closing a different shell keeps copy mode in the displayed shell',
	{ timeout: 30000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-copy-mode-close-shell-'));
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, () => {});
			const terminal = await owner.openTerminal(shell);
			await terminal.addTerminalShell(shell);
			await terminal.enterCopyMode();
			assert.equal(await terminal.inputMode(), 'nt');

			await terminal.closeTerminalShell(terminal.state.terminalShells!.jobs[0]);
			await waitFor(
				() => terminal.state.terminalShells?.names.length === 1,
				'background shell closed'
			);
			assert.equal(terminal.state.copyMode, true);
			await terminal.input('j');
			assert.equal(await terminal.inputMode(), 'nt', 'movement stays in copy mode');

			await terminal.addTerminalShell(shell);
			await terminal.enterCopyMode();
			await terminal.closeTerminalShell(terminal.state.terminalShells!.jobs[1]);
			await waitFor(
				() => terminal.state.terminalShells?.names.length === 1,
				'displayed shell closed'
			);
			assert.equal(terminal.state.copyMode, false);
			assert.equal(
				await terminal.inputMode(),
				't',
				'the newly displayed shell accepts input'
			);
		} finally {
			await owner?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test(
	'shell actions still target the original tab after an earlier shell exits',
	{ timeout: 30000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-terminal-tab-target-'));
		let terminal: Session | undefined;
		try {
			terminal = await Session.create(root, () => {});
			await terminal.startTerminal(shell);
			await terminal.addTerminalShell(shell);
			await terminal.addTerminalShell(shell);
			const [first, second, third] = terminal.state.terminalShells!.jobs;
			assert.notEqual(second, third);
			const instance = terminal;
			await instance.closeTerminalShell(first);
			await waitFor(
				() => instance.state.terminalShells?.names.length === 2,
				'first shell closed'
			);

			// Simulate receiving the action from a UI that still shows all three tabs.
			await instance.selectTerminalShell(second);
			assert.equal(await instance.client.request('nvim_eval', ['b:terminal_job_id']), second);
			await instance.closeTerminalShell(second);
			await waitFor(
				() => instance.state.terminalShells?.names.length === 1,
				'second shell closed'
			);
			assert.equal(await instance.client.request('nvim_eval', ['b:terminal_job_id']), third);
			await instance.enterCopyMode();
			await instance.selectTerminalShell(second);
			await instance.closeTerminalShell(second);
			assert.equal(
				await instance.inputMode(),
				'nt',
				'actions for an exited shell are ignored'
			);
			// Switching to another live shell leaves copy mode and returns to terminal input.
			await instance.addTerminalShell(shell);
			const [remaining, added] = instance.state.terminalShells!.jobs;
			await instance.enterCopyMode();
			assert.equal(instance.state.copyMode, true);
			await instance.selectTerminalShell(remaining);
			assert.equal(instance.state.copyMode, false);
			assert.equal(await instance.inputMode(), 't');
			await instance.selectTerminalShell(added);
			assert.equal(await instance.inputMode(), 't');
		} finally {
			await terminal?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test(
	'q and Escape belong to the search prompt in terminal copy mode',
	{ timeout: 15000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-copy-mode-search-'));
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, () => {});
			const terminal = await owner.openTerminal(shell);
			await terminal.enterCopyMode();
			await terminal.input('/');
			assert.equal(await terminal.inputMode(), 'c');
			await terminal.input('q');
			assert.equal(await terminal.client.request('nvim_eval', ['getcmdline()']), 'q');
			assert.equal(terminal.state.copyMode, true);
			await terminal.input('<Esc>');
			assert.equal(await terminal.inputMode(), 'nt');
			assert.equal(terminal.state.copyMode, true);
			// Pasting into a search prompt keeps copy mode active after submitting the search.
			await terminal.input('/');
			assert.equal(await terminal.inputMode(), 'c');
			await terminal.paste('prompt-term');
			assert.equal(
				await terminal.client.request('nvim_eval', ['getcmdline()']),
				'prompt-term'
			);
			assert.equal(terminal.state.copyMode, true);
			await terminal.input('<CR>');
			assert.equal(await terminal.inputMode(), 'nt');
			assert.equal(terminal.state.copyMode, true);
			await terminal.input('q');
			assert.equal(await terminal.inputMode(), 't');
			assert.equal(terminal.state.copyMode, false);
			// End the shell before cleanup: on Windows a lingering shell keeps the folder busy.
			const closed = once(terminal.process, 'close');
			await terminal.input('exit<CR>');
			await closed;
		} finally {
			await owner?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test(
	'terminal copy mode selects output with Vim keys, copies it and returns to the shell',
	{ timeout: 60000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-copy-mode-'));
		const events: NidoEvent[] = [];
		const copied: string[] = [];
		const write = clipboardWriter.write;
		clipboardWriter.write = async (text) => void copied.push(text);
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, (event) => events.push(event));
			const terminal = await owner.openTerminal(shell);
			const id = terminal.workspace.id;
			await terminal.input('echo nido-copy-marker<CR>');
			const marker = async (): Promise<boolean> =>
				(
					(await terminal.client.request('nvim_exec_lua', [
						"return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n')",
						[]
					])) as string
				).includes('nido-copy-marker');
			for (let attempt = 0; attempt < 100 && !(await marker()); attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			assert.ok(await marker(), 'the shell printed the marker');

			// Ctrl+Shift+C: keys now move in the output instead of reaching the shell. Normal mode
			// in a terminal buffer is reported as nt.
			await terminal.enterCopyMode();
			assert.equal(await terminal.inputMode(), 'nt');
			await waitFor(() => reportedCopyMode(events, id) === true, 'copy mode is shown');
			await terminal.input('gg');
			await terminal.input('/nido-copy-marker<CR>');
			assert.equal(await terminal.inputMode(), 'nt', 'search keys did not reach the shell');

			// v and y select and copy; the yank returns to the shell.
			await terminal.input('v');
			await terminal.input('E');
			await terminal.input('y');
			await waitFor(() => copied.length === 1, 'the selection reached the clipboard');
			assert.equal(copied[0], 'nido-copy-marker');
			await waitFor(() => reportedCopyMode(events, id) === false, 'copy mode ends');
			assert.equal(await terminal.inputMode(), 't');

			// Neovim's own Ctrl+\ Ctrl+N enters copy mode too, and q leaves it.
			await terminal.input('<C-\\>');
			await terminal.input('<C-n>');
			assert.equal(await terminal.inputMode(), 'nt');
			assert.equal(reportedCopyMode(events, id), true);
			await terminal.input('q');
			assert.equal(await terminal.inputMode(), 't');
			assert.equal(reportedCopyMode(events, id), false);

			// Ctrl+\ followed by another key still reaches the shell as both keys.
			await terminal.input('<C-\\>');
			await terminal.input('x');
			assert.equal(await terminal.inputMode(), 't');
			assert.deepEqual(
				events.filter((event) => event.type === 'error'),
				[]
			);
		} finally {
			clipboardWriter.write = write;
			await owner?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test(
	'shell actions refuse instead of deadlocking when copy mode is waiting for a key',
	{ timeout: 20000, skip: process.platform !== 'win32' && 'Requires a Windows shell' },
	async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-copy-mode-shell-guard-'));
		let terminal: Session | undefined;
		try {
			terminal = await Session.create(root, () => {});
			await terminal.startTerminal(shell);
			await terminal.enterCopyMode();
			await terminal.input('f');

			await assert.rejects(
				terminal.addTerminalShell(shell),
				/Finish the current Neovim command/
			);
			await assert.rejects(
				terminal.selectTerminalShell(terminal.state.terminalShells!.jobs[0]),
				/Finish the current Neovim command/
			);

			// Input queue remains unblocked so <Esc> completes/cancels the pending command.
			await terminal.input('<Esc>');
			assert.equal(await terminal.inputMode(), 'nt');
			await terminal.input('q');
			assert.equal(await terminal.inputMode(), 't');
		} finally {
			await terminal?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);
