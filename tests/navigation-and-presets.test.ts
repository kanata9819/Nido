import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { languagePackPresets } from '../src/shared/languagePackPresets';
import {
	checkLanguagePackHealth,
	findExecutableOnPath
} from '../src/main/languagePacks/languagePackHealth';
import { Session } from '../src/main/session/session';
import { removeSessionWorkspace } from './helpers/files';

test('findExecutableOnPath and checkLanguagePackHealth detect available and missing binaries', async () => {
	assert.equal(await findExecutableOnPath(process.execPath), true);
	const nodeDir = dirname(process.execPath);
	assert.equal(await findExecutableOnPath('node', nodeDir), true);
	assert.equal(await findExecutableOnPath('nido-nonexistent-lsp-binary', nodeDir), false);

	const health = await checkLanguagePackHealth([
		{
			schemaVersion: 1,
			id: 'bundled',
			version: '1.0.0',
			title: 'Bundled',
			description: 'Uses bundled node',
			filetypes: ['json'],
			serverName: 'bundled',
			command: ['${node}', 'server.js'],
			bundled: true
		},
		{
			schemaVersion: 1,
			id: 'missing-lsp',
			version: '1.0.0',
			title: 'Missing',
			description: 'Missing server',
			filetypes: ['zig'],
			serverName: 'zls-missing',
			command: ['nido-nonexistent-lsp-binary'],
			bundled: false
		}
	]);
	assert.deepEqual(health, [
		{ id: 'bundled', executable: '${node}', available: true },
		{ id: 'missing-lsp', executable: 'nido-nonexistent-lsp-binary', available: false }
	]);
	assert.ok(languagePackPresets.some((preset) => preset.id === 'python'));
	assert.ok(languagePackPresets.some((preset) => preset.id === 'go'));
});

test('pinnedFiles helper manages up to 9 pins per workspace', async () => {
	const store = new Map<string, string>();
	(globalThis as { localStorage?: unknown }).localStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value)
	};
	try {
		const { getPinnedFiles, removePinnedFile, togglePinnedFile } =
			await import('../src/renderer/src/palette/pinnedFiles');
		assert.deepEqual(getPinnedFiles('/repoA'), []);
		for (let i = 1; i <= 11; i++) {
			togglePinnedFile('/repoA', `file${i}.ts`);
		}
		assert.equal(getPinnedFiles('/repoA').length, 9);
		assert.equal(getPinnedFiles('/repoA')[0], 'file3.ts');

		assert.deepEqual(togglePinnedFile('/repoA', 'file5.ts').pinned, false);
		assert.equal(getPinnedFiles('/repoA').includes('file5.ts'), false);

		removePinnedFile('/repoA', 'file6.ts');
		assert.equal(getPinnedFiles('/repoA').includes('file6.ts'), false);
		assert.deepEqual(getPinnedFiles('/repoB'), []);
	} finally {
		delete (globalThis as { localStorage?: unknown }).localStorage;
	}
});

test('session.jumpList returns recent Neovim jump locations', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-jumplist-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'a.ts'), 'const a = 1;\nconst a2 = 2;\n');
		await writeFile(join(root, 'b.ts'), 'const b1 = 1;\nconst b2 = 2;\nconst b3 = 3;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('a.ts');
		await session.client.request('nvim_exec_lua', [
			`vim.cmd('edit ' .. vim.fn.fnameescape(${JSON.stringify(join(root, 'b.ts'))}))
vim.cmd('normal! 3G')
vim.cmd("normal! m'")
vim.cmd('edit ' .. vim.fn.fnameescape(${JSON.stringify(join(root, 'a.ts'))}))`,
			[]
		]);

		const jumps = await session.jumpList();
		assert.ok(jumps.some((item) => item.path.endsWith('b.ts') && item.line === 3));
		assert.ok(jumps.some((item) => item.path.endsWith('a.ts')));
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('session.jumpList and openJump handle files outside the workspace root', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-jumplist-ext-ws-'));
	const externalRoot = await mkdtemp(join(tmpdir(), 'nido-jumplist-ext-lib-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'main.ts'), 'const main = 1;\n');
		const extFile = join(externalRoot, 'lib.ts');
		await writeFile(extFile, 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('main.ts');
		await session.client.request('nvim_exec_lua', [
			`vim.cmd('edit ' .. vim.fn.fnameescape(${JSON.stringify(extFile)}))
vim.cmd('normal! 3G')
vim.cmd("normal! m'")
vim.cmd('edit ' .. vim.fn.fnameescape(${JSON.stringify(join(root, 'main.ts'))}))`,
			[]
		]);

		const jumps = await session.jumpList();
		const extJump = jumps.find((item) => item.path.endsWith('lib.ts') && item.line === 3);
		assert.ok(extJump, 'Expected external file in jumpList');
		await session.openJump(extJump.path, extJump.line, extJump.column);
		const pos = (await session.client.request('nvim_exec_lua', [
			'return { path = vim.api.nvim_buf_get_name(0), cursor = vim.api.nvim_win_get_cursor(0) }',
			[]
		])) as { path: string; cursor: [number, number] };
		assert.ok(pos.path.endsWith('lib.ts'));
		assert.equal(pos.cursor[0], 3);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
		await removeSessionWorkspace(externalRoot);
	}
});

test('pinnedFiles normalizes Windows/WSL roots, deduplicates slashes, and rejects absolute paths', async () => {
	const store = new Map<string, string>();
	(globalThis as { localStorage?: unknown }).localStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value),
		removeItem: (key: string) => store.delete(key)
	};
	try {
		const { getPinnedFiles, togglePinnedFile } =
			await import('../src/renderer/src/palette/pinnedFiles');
		assert.deepEqual(togglePinnedFile('C:\\Repo\\', 'src\\a.ts'), {
			pinned: true,
			files: ['src/a.ts']
		});
		assert.deepEqual(getPinnedFiles('c:/repo'), ['src/a.ts']);
		// Toggling with forward slash removes the same entry.
		assert.deepEqual(togglePinnedFile('c:/repo/', 'src/a.ts'), {
			pinned: false,
			files: []
		});
		assert.deepEqual(getPinnedFiles('C:\\Repo'), []);

		// WSL UNC aliases normalize to the same key.
		togglePinnedFile('\\\\wsl$\\Ubuntu\\home\\dev\\proj\\', 'lib\\x.ts');
		assert.deepEqual(getPinnedFiles('\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj'), [
			'lib/x.ts'
		]);

		// Absolute paths and parent traversal segments are rejected.
		assert.deepEqual(togglePinnedFile('C:\\Repo', 'D:\\outside\\file.ts'), {
			pinned: false,
			files: []
		});
		assert.deepEqual(togglePinnedFile('C:\\Repo', '/etc/passwd'), {
			pinned: false,
			files: []
		});
		assert.deepEqual(togglePinnedFile('C:\\Repo', '../secret.ts'), {
			pinned: false,
			files: []
		});
		assert.deepEqual(togglePinnedFile('C:\\Repo', 'src/../../secret.ts'), {
			pinned: false,
			files: []
		});
	} finally {
		delete (globalThis as { localStorage?: unknown }).localStorage;
	}
});

test('lastTask normalizes Windows workspace roots and resists prototype property lookups', async () => {
	const store = new Map<string, string>();
	(globalThis as { localStorage?: unknown }).localStorage = {
		getItem: (key: string): string | null => store.get(key) ?? null,
		setItem: (key: string, value: string): void => {
			store.set(key, value);
		}
	};
	try {
		const { getLastTask, setLastTask } = await import('../src/renderer/src/palette/lastTask');
		assert.equal(getLastTask('constructor'), undefined);
		setLastTask('C:\\Repo\\Project\\', {
			id: 'npm:test',
			label: 'npm: test',
			command: 'npm run test',
			source: 'npm'
		});
		assert.equal(getLastTask('c:/repo/project')?.id, 'npm:test');
	} finally {
		delete (globalThis as { localStorage?: unknown }).localStorage;
	}
});

test('findExecutableOnPath rejects directories, strips quoted PATH entries, and handles dotted Windows names', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-path-health-'));
	try {
		const dirAsCmd = join(root, 'sub');
		await mkdir(dirAsCmd);
		assert.equal(await findExecutableOnPath(dirAsCmd), false);
		assert.equal(await findExecutableOnPath('node', `"${dirname(process.execPath)}"`), true);
		if (process.platform === 'win32') {
			await writeFile(join(root, 'tool-1.2.cmd'), '@echo off\r\n');
			assert.equal(await findExecutableOnPath('tool-1.2', root), true);
			assert.equal(await findExecutableOnPath(process.execPath.replace(/\.exe$/i, '')), true);
		}
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('resolvePinnedFilesState keeps cached files for same workspace and reloads when workspaceRoot changes', async () => {
	const { resolvePinnedFilesState } = await import('../src/renderer/src/palette/pinnedFiles');
	const cached = { root: '/repoA', files: ['src/a.ts'] };
	assert.deepEqual(
		resolvePinnedFilesState(cached, '/repoA', () => ['should-not-read']),
		['src/a.ts']
	);
	assert.deepEqual(
		resolvePinnedFilesState(cached, '/repoB', (root) => [`${root}/b.ts`]),
		['/repoB/b.ts']
	);
});
