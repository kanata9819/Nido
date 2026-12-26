import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitBlameCardState, GitHunkPreviewState } from '../src/shared/types';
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

test('nido_git_signs preview_hunk emits structured diff, steps hunks, and opens on gutter sign click', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-hunk-preview-'));
	let session: Session | undefined;
	const previews: (GitHunkPreviewState | null)[] = [];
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

		session = await Session.create(root, (event) => {
			if (event.type === 'gitHunkPreview') {
				previews.push(event.preview);
			}
		});
		await session.attach(80, 24);
		await session.openFile('app.txt');
		await session.client.request('nvim_exec_lua', [
			`assert(vim.wait(2000, function()
  local signs = require('nido_git_signs')
  return signs.has_hunk_at(0, 2) and signs.has_hunk_at(0, 12)
end, 20))`,
			[]
		]);

		// Clicking the Git sign column (col 0) on line 2 (grid row 1) opens hunk preview instead of toggling a breakpoint.
		await session.click(1, 0);
		await session.client.request('nvim_eval', ['1']);
		const first = previews.at(-1);
		assert.ok(first, 'Expected gitHunkPreview from gutter click');
		assert.equal(first.index, 1);
		assert.equal(first.total, 2);
		assert.equal(first.kind, 'changed');
		assert.equal(first.startLine, 2);
		assert.equal(first.relativePath, 'app.txt');
		assert.deepEqual(first.oldLines, ['line 2']);
		assert.deepEqual(first.newLines, ['line 2 edited']);
		assert.equal(first.canStage, true);

		// Step to next hunk (line 12).
		await session.stepGitHunkPreview(1);
		const second = previews.at(-1);
		assert.ok(second);
		assert.equal(second.index, 2);
		assert.equal(second.startLine, 12);
		assert.deepEqual(second.oldLines, ['line 12']);
		assert.deepEqual(second.newLines, ['line 12 edited']);

		// Revert hunk at line 12 and verify preview clears.
		await session.revertGitHunk(12);
		await session.client.request('nvim_eval', ['1']);
		assert.equal(previews.at(-1), null);
		const line12 = await session.client.request('nvim_exec_lua', [
			'return vim.api.nvim_buf_get_lines(0, 11, 12, false)[1]',
			[]
		]);
		assert.equal(line12, 'line 12');
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_git_blame renders eol ghost extmark, tracks unsaved edits via --contents -, and shows commit detail card', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-inline-blame-'));
	let session: Session | undefined;
	const cards: (GitBlameCardState | null)[] = [];
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);

		await writeFile(join(root, 'app.ts'), 'const a = 1;\nconst b = 2;\n');
		await runGit(root, ['add', 'app.ts']);
		await runGit(root, [
			'commit',
			'-m',
			'Add initial constants',
			'-m',
			'Detailed commit body line 1\nDetailed commit body line 2'
		]);

		session = await Session.create(root, (event) => {
			if (event.type === 'gitBlameCard') {
				cards.push(event.card);
			}
		});
		await session.attach(80, 24);
		await session.openFile('app.ts');
		await session.setInlineGitBlame(true);

		// Wait for NidoGitBlame extmark on line 1.
		const committedText = (await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_get_namespaces().nido_git_blame
local ok = vim.wait(3000, function()
  local marks = vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })
  return #marks == 1
end, 20)
assert(ok, 'Expected NidoGitBlame extmark')
local marks = vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })
return marks[1][4].virt_text[1][1]`,
			[]
		])) as string;
		assert.match(committedText, /Alice Dev/);
		assert.match(committedText, /Add initial constants/);

		// Request commit detail card via keyboard.
		await session.showGitBlameCard();
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline && !cards.some((c) => c !== null)) {
			await new Promise((r) => setTimeout(r, 20));
		}
		const card = cards.at(-1);
		assert.ok(card, 'Expected gitBlameCard event');
		assert.equal(card.info.author, 'Alice Dev');
		assert.equal(card.info.summary, 'Add initial constants');
		assert.equal(card.info.uncommitted, false);
		assert.match(card.body, /Detailed commit body line 1/);

		// Unsaved edit on line 1 updates blame via --contents - to uncommitted.
		await session.client.request('nvim_buf_set_lines', [0, 0, 1, false, ['const a = 99;']]);
		await session.client.request('nvim_exec_lua', [
			`vim.api.nvim_exec_autocmds('CursorMoved', { buffer = 0 })`,
			[]
		]);
		const uncommittedText = (await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_get_namespaces().nido_git_blame
local ok = vim.wait(3000, function()
  local marks = vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })
  return #marks == 1 and string.find(marks[1][4].virt_text[1][1], 'Uncommitted', 1, true) ~= nil
end, 20)
assert(ok, 'Expected uncommitted blame extmark')
local marks = vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })
return marks[1][4].virt_text[1][1]`,
			[]
		])) as string;
		assert.match(uncommittedText, /Uncommitted changes/);

		// Disabling inline Git blame removes the extmark.
		await session.setInlineGitBlame(false);
		const remaining = await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_get_namespaces().nido_git_blame
return #vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, {})`,
			[]
		]);
		assert.equal(remaining, 0);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_git_blame suppresses hover_at when diagnostic hides extmark, restores on DiagnosticChanged, and clears mouse card on hover move / CursorMoved', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-blame-hover-coord-'));
	let session: Session | undefined;
	const cards: (GitBlameCardState | null)[] = [];
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await writeFile(join(root, 'app.ts'), 'const a = 1;\nconst b = 2;\n');
		await runGit(root, ['add', 'app.ts']);
		await runGit(root, ['commit', '-m', 'Initial commit']);

		session = await Session.create(root, (event) => {
			if (event.type === 'gitBlameCard') {
				cards.push(event.card);
			}
		});
		await session.attach(80, 24);
		await session.openFile('app.ts');

		// Add diagnostic on line 1 before enabling inline blame.
		await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_create_namespace('test_diag_blame')
vim.diagnostic.set(ns, 0, { { lnum = 0, col = 0, severity = vim.diagnostic.severity.ERROR, message = 'err' } })`,
			[]
		]);
		await session.setInlineGitBlame(true);

		const hiddenHover = await session.client.request('nvim_exec_lua', [
			`local blame = require('nido_git_blame')
local sp = vim.fn.screenpos(0, 1, 12)
vim.wait(300)
return blame.hover_at(sp.row, sp.endcol + 4)`,
			[]
		]);
		assert.equal(hiddenHover, false);

		// Clearing diagnostic restores extmark via DiagnosticChanged, allowing hover_at.
		await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_create_namespace('test_diag_blame')
vim.diagnostic.reset(ns, 0)
local bns = vim.api.nvim_get_namespaces().nido_git_blame
assert(vim.wait(2000, function() return #vim.api.nvim_buf_get_extmarks(0, bns, 0, -1, {}) == 1 end, 20))
local sp = vim.fn.screenpos(0, 1, 12)
assert(require('nido_git_blame').hover_at(sp.row, sp.endcol + 4), 'Expected hover_at to open mouse blame card')`,
			[]
		]);
		const waitCard = async (wantNull: boolean): Promise<void> => {
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				const last = cards.at(-1);
				if (wantNull ? last === null : last !== undefined && last !== null) {
					return;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
		};
		await waitCard(false);
		assert.equal(cards.at(-1)?.source, 'mouse');

		// Hovering over text/whitespace on line 1 clears the mouse blame card.
		await session.hoverAt(0, 6);
		await waitCard(true);
		assert.equal(cards.at(-1), null);

		// CursorMoved also clears a keyboard blame card even when inline blame is disabled.
		await session.setInlineGitBlame(false);
		await session.showGitBlameCard();
		await waitCard(false);
		assert.equal(cards.at(-1)?.source, 'keyboard');
		await session.input('j');
		await waitCard(true);
		assert.equal(cards.at(-1), null);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_git_blame isolates inline blame and detail card processes', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-blame-slots-'));
	let session: Session | undefined;
	const cards: (GitBlameCardState | null)[] = [];
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await writeFile(join(root, 'demo.ts'), 'const a = 1;\nconst b = 2;\n');
		await runGit(root, ['add', 'demo.ts']);
		await runGit(root, ['commit', '-m', 'initial commit']);

		session = await Session.create(root, (event) => {
			if (event.type === 'gitBlameCard') {
				cards.push(event.card);
			}
		});
		await session.attach(80, 24);
		await session.openFile('demo.ts');
		await session.setInlineGitBlame(true);

		// Wait for inline blame cache to populate.
		const hasMark = await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_get_namespaces().nido_git_blame
return vim.wait(4000, function()
  return #vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, {}) > 0
end, 20)`,
			[]
		]);
		assert.equal(hasMark, true);

		// Move to line 2 and let CursorMoved settle before starting show_card + FocusGained.
		await session.client.request('nvim_exec_lua', [
			`vim.api.nvim_win_set_cursor(0, { 2, 0 })
vim.api.nvim_exec_autocmds('CursorMoved', { buffer = 0 })`,
			[]
		]);

		// Start show_card on line 2 (misses cache, runs card-slot blame + show) while FocusGained invalidates inline slot.
		await session.client.request('nvim_exec_lua', [
			`require('nido_git_blame').show_card('keyboard')
vim.api.nvim_exec_autocmds('FocusGained', {})`,
			[]
		]);
		const deadline = Date.now() + 4000;
		while (Date.now() < deadline && !cards.some((c) => c !== null)) {
			await new Promise((r) => setTimeout(r, 20));
		}
		const card = cards.at(-1);
		assert.ok(card, 'Expected gitBlameCard event');
		assert.equal(card.line, 2);
		assert.equal(card.info.summary, 'initial commit');
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
