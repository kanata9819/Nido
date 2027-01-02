import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { Session } from '../src/main/session/session';

// Programs Nido starts by name come from PATH, even when the workspace folder holds a program
// with the same name. Here a copy of hostname.exe named git.exe is that program.

const variable = 'NoDefaultCurrentDirectoryInExePath';
// Start like Nido opened from Explorer. Git Bash sets the variable for everything it starts,
// which would hide whether Nido sets it, so the modules below load only after this.
delete process.env[variable];

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const noLanguagePacks = { packs: [], disabled: [], errors: [] };

/** Load the main-process modules in the order src/main/index.ts does. */
async function load(): Promise<{
	addedVariables: string[];
	gitInvocation: typeof import('../src/main/git/gitProcess').gitInvocation;
	Session: typeof Session;
}> {
	const { addedVariables } = await import('../src/main/platform/executableSearch');
	const { gitInvocation } = await import('../src/main/git/gitProcess');
	const { Session } = await import('../src/main/session/session');
	return { addedVariables, gitInvocation, Session };
}

/** A workspace folder holding the stand-in git.exe. */
async function workspace(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
	await copyFile(join(system32, 'hostname.exe'), join(root, 'git.exe'));
	return root;
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
	for (let attempt = 0; attempt < 200 && !check(); attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.ok(check(), message);
}

test(
	'Git and Neovim run the git on PATH, not a git.exe in the workspace folder',
	{ timeout: 30000, skip: !windows && 'The current folder search is Windows only' },
	async () => {
		const { gitInvocation, Session } = await load();
		const root = await workspace('nido-executable-search-');
		let session: Session | undefined;
		try {
			const command = gitInvocation(root, ['--version']);
			const { stdout } = await exec(command.file, command.args, {
				...command.options,
				encoding: 'utf8'
			});
			assert.match(stdout, /^git version /);

			// Neovim starts in the workspace folder and passes the setting on to its own jobs.
			session = await Session.create(root, () => {}, undefined, noLanguagePacks);
			const [path, version] = (await session.client.request('nvim_exec_lua', [
				"return {vim.fn.exepath('git'), vim.system({'git', '--version'}, {text = true}):wait().stdout}",
				[]
			])) as [string, string];
			assert.notEqual(path, '');
			assert.notEqual(
				(await realpath(path)).toLowerCase(),
				(await realpath(join(root, 'git.exe'))).toLowerCase()
			);
			assert.match(version, /^git version /);
		} finally {
			await session?.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test(
	'a terminal shell still finds programs in its current folder',
	{ timeout: 30000, skip: !windows && 'The current folder search is Windows only' },
	async () => {
		const { addedVariables, Session } = await load();
		assert.deepEqual(addedVariables, [variable]);
		const root = await mkdtemp(join(tmpdir(), 'nido-terminal-search-'));
		// cmd.exe looks in the current folder first, so typing the name runs this file.
		await writeFile(join(root, 'nido-search-probe.cmd'), '@echo ran> "%~dp0probe.txt"\r\n');
		let owner: Session | undefined;
		try {
			owner = await Session.create(root, () => {}, undefined, noLanguagePacks);
			const terminal = await owner.openTerminal('cmd.exe');
			await terminal.input('nido-search-probe<CR>');
			await waitFor(
				() => existsSync(join(root, 'probe.txt')),
				'cmd.exe did not run the program in its current folder'
			);
			// The shell's Neovim keeps the setting for the programs it starts itself.
			assert.equal(
				await terminal.client.request('nvim_exec_lua', [`return vim.env.${variable}`, []]),
				'1'
			);
		} finally {
			await owner?.stop();
			// The shell and its console host keep the folder in use for a moment after Neovim stops.
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		}
	}
);

test('Nido adds the setting on Windows unless the environment already has it', async () => {
	const { skipCurrentFolderSearch } = await import('../src/main/platform/executableSearch');
	const missing: NodeJS.ProcessEnv = {};
	assert.deepEqual(skipCurrentFolderSearch(missing, 'win32'), [variable]);
	assert.deepEqual(missing, { [variable]: '1' });
	// The user's own value stays, also in terminal shells: Nido did not add it.
	const inherited: NodeJS.ProcessEnv = { [variable]: '' };
	assert.deepEqual(skipCurrentFolderSearch(inherited, 'win32'), []);
	assert.deepEqual(inherited, { [variable]: '' });
	const linux: NodeJS.ProcessEnv = {};
	assert.deepEqual(skipCurrentFolderSearch(linux, 'linux'), []);
	assert.deepEqual(linux, {});
});

test('non-WSL editor sessions strip inherited NIDO_TERMINAL and Neovim env vars', async () => {
	const { Session } = await load();
	const root = await mkdtemp(join(tmpdir(), 'nido-env-isolation-'));
	const previous = {
		NIDO_TERMINAL: process.env.NIDO_TERMINAL,
		NVIM: process.env.NVIM,
		NVIM_LISTEN_ADDRESS: process.env.NVIM_LISTEN_ADDRESS
	};
	process.env.NIDO_TERMINAL = '1';
	process.env.NVIM = 'outer-nvim';
	process.env.NVIM_LISTEN_ADDRESS = 'outer-addr';
	let session: Session | undefined;
	try {
		session = await Session.create(root, () => {}, undefined, noLanguagePacks);
		const [nidoTerminal, outerNvim, numberEnabled] = (await session.client.request(
			'nvim_exec_lua',
			['return {vim.env.NIDO_TERMINAL, vim.env.NVIM, vim.o.number}', []]
		)) as [string | null, string | null, boolean];
		assert.equal(nidoTerminal, null);
		assert.equal(outerNvim, null);
		assert.equal(numberEnabled, true);
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
});
