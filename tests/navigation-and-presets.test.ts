import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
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
