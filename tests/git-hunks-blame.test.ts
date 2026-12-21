import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { extractHunkPatch, gitBlameLine, gitDiff, gitStageHunk } from '../src/main/git/git';
import { Session } from '../src/main/session/session';
import { removeSessionWorkspace } from './helpers/files';

const exec = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await exec('git', args, { cwd, windowsHide: true });
	return stdout;
}

test('extractHunkPatch selects only the hunk covering the requested line', () => {
	const sampleDiff = [
		'diff --git a/file.txt b/file.txt',
		'index 1111111..2222222 100644',
		'--- a/file.txt',
		'+++ b/file.txt',
		'@@ -2,1 +2,1 @@',
		'-old two',
		'+new two',
		'@@ -10,1 +10,1 @@',
		'-old ten',
		'+new ten'
	].join('\n');

	const first = extractHunkPatch(sampleDiff, 2, false);
	assert.ok(first);
	assert.match(first, /\+new two/);
	assert.doesNotMatch(first, /\+new ten/);

	const second = extractHunkPatch(sampleDiff, 10, false);
	assert.ok(second);
	assert.match(second, /\+new ten/);
	assert.doesNotMatch(second, /\+new two/);

	assert.equal(extractHunkPatch(sampleDiff, 6, false), null);
});

test('gitStageHunk stages and unstages individual hunks, and gitBlameLine returns commit metadata', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-hunks-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Test User']);
		await runGit(root, ['config', 'user.email', 'test@example.com']);

		const initial = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
		await writeFile(join(root, 'app.txt'), initial);
		await runGit(root, ['add', 'app.txt']);
		await runGit(root, ['commit', '-m', 'Initial commit']);

		// Modify line 2 and line 12 (two separate hunks).
		const edited = initial
			.replace('line 2\n', 'line 2 edited\n')
			.replace('line 12\n', 'line 12 edited\n');
		await writeFile(join(root, 'app.txt'), edited);

		// Stage only hunk 1 (line 2).
		await gitStageHunk(root, 'app.txt', 2, false);
		const stagedDiff = await gitDiff(root, 'app.txt', true);
		const unstagedDiff = await gitDiff(root, 'app.txt', false);
		assert.match(stagedDiff, /\+line 2 edited/);
		assert.doesNotMatch(stagedDiff, /\+line 12 edited/);
		assert.match(unstagedDiff, /\+line 12 edited/);
		assert.doesNotMatch(unstagedDiff, /\+line 2 edited/);

		// Unstage hunk 1 (line 2).
		await gitStageHunk(root, 'app.txt', 2, true);
		const stagedAfter = await runGit(root, ['diff', '--cached', '--', 'app.txt']);
		assert.equal(stagedAfter.trim(), '');

		// Blame committed line vs uncommitted edited line.
		const committedBlame = await gitBlameLine(root, 'app.txt', 5);
		assert.equal(committedBlame.uncommitted, false);
		assert.equal(committedBlame.author, 'Test User');
		assert.equal(committedBlame.summary, 'Initial commit');
		assert.equal(committedBlame.shortHash.length, 7);

		const editedBlame = await gitBlameLine(root, 'app.txt', 2);
		assert.equal(editedBlame.uncommitted, true);
		assert.equal(editedBlame.shortHash, '0000000');
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('nido_git_signs jump_hunk and revert_hunk navigate and revert hunks in Neovim', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-signs-hunk-'));
	let session: Session | undefined;
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Test User']);
		await runGit(root, ['config', 'user.email', 'test@example.com']);

		const initial = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
		await writeFile(join(root, 'app.txt'), initial);
		await runGit(root, ['add', 'app.txt']);
		await runGit(root, ['commit', '-m', 'Initial commit']);

		const edited = initial
			.replace('line 2\n', 'line 2 edited\n')
			.replace('line 12\n', 'line 12 edited\n');
		await writeFile(join(root, 'app.txt'), edited);

		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('app.txt');
		// Wait briefly for async git sign refresh to populate buffer_hunks.
		await session.client.request('nvim_exec_lua', [
			`local ok = vim.wait(2000, function() return require('nido_git_signs').jump_hunk(1) end, 20)
assert(ok, 'Expected git hunk to be available')`,
			[]
		]);

		const lineAfterFirstJump = (await session.client.request('nvim_exec_lua', [
			'return vim.api.nvim_win_get_cursor(0)[1]',
			[]
		])) as number;
		assert.equal(lineAfterFirstJump, 2);

		await session.input(']c');
		const lineAfterSecondJump = (await session.client.request('nvim_exec_lua', [
			'return vim.api.nvim_win_get_cursor(0)[1]',
			[]
		])) as number;
		assert.equal(lineAfterSecondJump, 12);

		// Revert hunk at line 12.
		const reverted = (await session.client.request('nvim_exec_lua', [
			`local ok = require('nido_git_signs').revert_hunk()
return { ok = ok, line12 = vim.api.nvim_buf_get_lines(0, 11, 12, false)[1] }`,
			[]
		])) as { ok: boolean; line12: string };
		assert.deepEqual(reverted, { ok: true, line12: 'line 12' });
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
