import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gitStashApply, gitStashDrop, gitStashes, gitStashPush } from '../src/main/git/git';
import { Session } from '../src/main/session/session';
import { removeSessionWorkspace } from './helpers/files';

const exec = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await exec('git', args, { cwd, windowsHide: true });
	return stdout;
}

test('gitStashPush, gitStashes, gitStashApply, and gitStashDrop manage stashes cleanly', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-stash-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Test User']);
		await runGit(root, ['config', 'user.email', 'test@example.com']);

		await writeFile(join(root, 'notes.txt'), 'base\n');
		await runGit(root, ['add', 'notes.txt']);
		await runGit(root, ['commit', '-m', 'Initial commit']);

		await writeFile(join(root, 'notes.txt'), 'modified\n');

		await gitStashPush(root, 'WIP feature');
		assert.equal(
			(await readFile(join(root, 'notes.txt'), 'utf8')).replace(/\r\n/g, '\n'),
			'base\n'
		);

		const list = await gitStashes(root);
		assert.equal(list.length, 1);
		assert.equal(list[0].ref, 'stash@{0}');
		assert.match(list[0].message, /WIP feature/);

		// Apply without dropping, then drop explicitly.
		await gitStashApply(root, 'stash@{0}', false);
		assert.equal(
			(await readFile(join(root, 'notes.txt'), 'utf8')).replace(/\r\n/g, '\n'),
			'modified\n'
		);
		assert.equal((await gitStashes(root)).length, 1);

		await gitStashDrop(root, 'stash@{0}');
		assert.equal((await gitStashes(root)).length, 0);

		await assert.rejects(() => gitStashDrop(root, 'invalid'), /Invalid stash reference/);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('nido_conflicts navigates and resolves 2-way and diff3 conflict blocks', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-conflicts-'));
	let session: Session | undefined;
	try {
		const content = [
			'top',
			'<<<<<<< HEAD',
			'ours 1',
			'=======',
			'theirs 1',
			'>>>>>>> feature',
			'middle',
			'<<<<<<< HEAD',
			'ours 2',
			'||||||| base',
			'base 2',
			'=======',
			'theirs 2',
			'>>>>>>> feature',
			'bottom'
		].join('\n');
		await writeFile(join(root, 'conflict.txt'), content + '\n');

		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('conflict.txt');

		const res = (await session.client.request('nvim_exec_lua', [
			`local c = require('nido_conflicts')
assert(c.jump(1))
local line1 = vim.api.nvim_win_get_cursor(0)[1]
assert(c.resolve('ours'))
assert(c.jump(1))
local line2 = vim.api.nvim_win_get_cursor(0)[1]
assert(c.resolve('both'))
return { line1 = line1, line2 = line2, lines = vim.api.nvim_buf_get_lines(0, 0, -1, false) }`,
			[]
		])) as { line1: number; line2: number; lines: string[] };

		assert.equal(res.line1, 2);
		assert.equal(res.line2, 4);
		assert.deepEqual(res.lines, ['top', 'ours 1', 'middle', 'ours 2', 'theirs 2', 'bottom']);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_conflicts supports custom conflict-marker-size > 7 and guards unmodifiable buffers', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-conflicts-size-'));
	let session: Session | undefined;
	try {
		await writeFile(
			join(root, 'doc.md'),
			[
				'<<<<<<<<<< HEAD',
				'Heading',
				'=======',
				'|||||||||| base',
				'base',
				'==========',
				'theirs',
				'>>>>>>>>>> feature'
			].join('\n') + '\n'
		);
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('doc.md');

		const res = (await session.client.request('nvim_exec_lua', [
			`local c = require('nido_conflicts')
vim.bo.modifiable = false
local unmod = c.resolve('ours')
vim.bo.modifiable = true
assert(c.jump(1))
assert(c.resolve('ours'))
return { unmod = unmod, lines = vim.api.nvim_buf_get_lines(0, 0, -1, false) }`,
			[]
		])) as { unmod: boolean; lines: string[] };

		assert.equal(res.unmod, false);
		assert.deepEqual(res.lines, ['Heading', '=======']);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('stashPaletteViewState marks busy and hides stale failure/empty state during pendingAction', async () => {
	const { stashPaletteViewState } = await import('../src/renderer/src/palette/stashPaletteState');
	assert.deepEqual(
		stashPaletteViewState({
			loading: false,
			pendingAction: { kind: 'push' },
			failure: 'Previous error',
			filteredCount: 0
		}),
		{
			busy: true,
			showFailure: false,
			showEmpty: false
		}
	);
	assert.deepEqual(
		stashPaletteViewState({
			loading: false,
			pendingAction: undefined,
			failure: 'Stash failed',
			filteredCount: 2
		}),
		{
			busy: false,
			showFailure: true,
			showEmpty: false
		}
	);
	assert.deepEqual(
		stashPaletteViewState({
			loading: false,
			pendingAction: undefined,
			failure: '',
			filteredCount: 0
		}),
		{
			busy: false,
			showFailure: false,
			showEmpty: true
		}
	);
});
