import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitBlameCardState, GitHunkPreviewState } from '../src/shared/types';
import {
	extractHunkPatch,
	gitBlameLine,
	gitDiff,
	gitFileCommitDiff,
	gitFileHistory,
	gitFileShow,
	gitStageHunk,
	gitWorktreeAdd,
	gitWorktreeRemove,
	gitWorktrees
} from '../src/main/git/git';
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
			.replace('line 2\n', 'line 2 edited  \n')
			.replace('line 12\n', 'line 12 edited\n');
		await writeFile(join(root, 'app.txt'), edited);

		// Stage only hunk 1 (line 2).
		await runGit(root, ['config', 'apply.whitespace', 'fix']);
		await runGit(root, ['config', 'diff.interHunkContext', '12']);
		await gitStageHunk(root, 'app.txt', 2, false);
		const stagedDiff = await gitDiff(root, 'app.txt', true);
		const unstagedDiff = await gitDiff(root, 'app.txt', false);
		assert.match(stagedDiff, /\+line 2 edited {2}\n/);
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

test('gitStageHunk places isolated insertions and reversed deletions at index coordinates', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-hunk-offset-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'core.autocrlf', 'false']);
		const file = join(root, 'notes.txt');
		await writeFile(file, 'a\nb\nc\nd\ne\n');
		await runGit(root, ['add', 'notes.txt']);
		await runGit(root, [
			'-c',
			'user.name=Test',
			'-c',
			'user.email=test@example.com',
			'commit',
			'-m',
			'base'
		]);

		await writeFile(file, 'first\na\nb\nsecond\nc\nd\ne\n');
		await gitStageHunk(root, 'notes.txt', 4, false);
		assert.equal(await runGit(root, ['show', ':notes.txt']), 'a\nb\nsecond\nc\nd\ne\n');

		await writeFile(file, 'b\nc\ne\n');
		await runGit(root, ['add', 'notes.txt']);
		await gitStageHunk(root, 'notes.txt', 2, true);
		assert.equal(await runGit(root, ['show', ':notes.txt']), 'b\nc\nd\ne\n');
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('gitStageHunk preserves Shift_JIS bytes and isolates adjacent pure-deletion hunks', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-hunk-bytes-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'core.autocrlf', 'false']);
		await runGit(root, ['config', 'user.name', 'Test']);
		await runGit(root, ['config', 'user.email', 'test@example.com']);

		// Shift_JIS bytes for "あ\nい\n" (82 A0 0A 82 A2 0A) -> add "う\n" (82 A4 0A)
		const sjisBase = Buffer.from([0x82, 0xa0, 0x0a, 0x82, 0xa2, 0x0a]);
		const sjisEdited = Buffer.from([0x82, 0xa0, 0x0a, 0x82, 0xa4, 0x0a, 0x82, 0xa2, 0x0a]);
		await writeFile(join(root, 'sjis.txt'), sjisBase);
		await runGit(root, ['add', 'sjis.txt']);
		await runGit(root, ['commit', '-m', 'sjis base']);

		await writeFile(join(root, 'sjis.txt'), sjisEdited);
		await gitStageHunk(root, 'sjis.txt', 2, false);
		const { stdout: stagedBytes } = await exec('git', ['show', ':sjis.txt'], {
			cwd: root,
			encoding: 'buffer',
			windowsHide: true
		});
		assert.deepEqual(stagedBytes, sjisEdited);

		// Two pure deletions separated by one line, with the second at EOF: L1, L2, L3, L4 -> L1, L3.
		await writeFile(join(root, 'del.txt'), 'L1\nL2\nL3\nL4\n');
		await runGit(root, ['add', 'del.txt']);
		await runGit(root, ['commit', '-m', 'del base']);
		await writeFile(join(root, 'del.txt'), 'L1\nL3\n');

		// Line 2 (L3) must target the EOF deletion (L4) rather than being swallowed by the L2 deletion.
		await gitStageHunk(root, 'del.txt', 2, false);
		assert.equal(await runGit(root, ['show', ':del.txt']), 'L1\nL2\nL3\n');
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

		// Move to line 2 and let Neovim flush CursorMoved before starting show_card + FocusGained.
		await session.client.request('nvim_exec_lua', [
			`vim.api.nvim_win_set_cursor(0, { 2, 0 })`,
			[]
		]);
		await session.client.request('nvim_eval', ['1']);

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

test('gitStageHunk unstages shifted/new hunks, preserves CRLF, separates nearby hunks (-U0), and resolves subfolder paths', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-stage-hunk-fixes-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await runGit(root, ['config', 'core.autocrlf', 'false']);
		await runGit(root, ['config', 'color.diff', 'always']);
		await runGit(root, ['config', 'diff.noprefix', 'true']);

		const baseLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
		await writeFile(join(root, 'app.txt'), `${baseLines.join('\r\n')}\r\n`);
		await mkdir(join(root, 'packages', 'web', 'src'), { recursive: true });
		await writeFile(join(root, 'packages', 'web', 'src', 'index.ts'), 'const a = 1;\n');
		await runGit(root, ['add', '.']);
		await runGit(root, ['commit', '-m', 'init']);

		// 1. New staged file: unstage hunk at line 5 (must match + side, not HEAD 0,0).
		await writeFile(
			join(root, 'new.txt'),
			Array.from({ length: 10 }, (_, i) => `new ${i + 1}`).join('\n') + '\n'
		);
		await runGit(root, ['add', 'new.txt']);
		await gitStageHunk(root, 'new.txt', 5, true);
		const newStaged = await runGit(root, ['diff', '--cached', '--', 'new.txt']);
		assert.equal(newStaged, '');

		// 2. Nearby edits at lines 2 & 5 in CRLF file: staging line 2 leaves line 5 unstaged, and line 3 fails.
		const editedLines = [...baseLines];
		editedLines[1] = 'line 2 edited';
		editedLines[4] = 'line 5 edited';
		await writeFile(join(root, 'app.txt'), `${editedLines.join('\r\n')}\r\n`);
		await assert.rejects(gitStageHunk(root, 'app.txt', 3, false), /No Git hunk/);
		await gitStageHunk(root, 'app.txt', 2, false);
		const stagedApp = await runGit(root, ['show', ':app.txt']);
		assert.match(stagedApp, /line 2 edited\r\n/);
		assert.doesNotMatch(stagedApp, /line 5 edited/);

		// 3. Shifted staged insertion + second hunk: unstaging at new line 13 unstages Hunk 1 only.
		const inserted = [
			'line 1',
			...Array.from({ length: 10 }, (_, i) => `ins ${i + 1}`),
			...baseLines.slice(1)
		];
		inserted[24] = 'line 15 edited';
		await writeFile(join(root, 'app.txt'), `${inserted.join('\r\n')}\r\n`);
		await runGit(root, ['add', 'app.txt']);
		await gitStageHunk(root, 'app.txt', 5, true);
		const afterUnstage1 = await runGit(root, [
			'diff',
			'--no-color',
			'--cached',
			'--',
			'app.txt'
		]);
		assert.doesNotMatch(afterUnstage1, /\+ins 1/);
		assert.match(afterUnstage1, /\+line 15 edited/);

		// 4. Subfolder workspace cwd with absolute buffer path resolves repo root cleanly.
		const subCwd = join(root, 'packages', 'web');
		const subFile = join(subCwd, 'src', 'index.ts');
		const blame = await gitBlameLine(subCwd, subFile, 1);
		assert.equal(blame.uncommitted, false);
		assert.equal(blame.summary, 'init');
		await writeFile(subFile, 'const a = 2;\n');
		await gitStageHunk(subCwd, subFile, 1, false);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('nido_git_signs handles pure-deletion jumps/reverts, full-file deletion revert, and unmodifiable buffers', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-signs-deletions-'));
	let session: Session | undefined;
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await writeFile(join(root, 'del.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n');
		await runGit(root, ['add', 'del.txt']);
		await runGit(root, ['commit', '-m', 'init']);

		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('del.txt');

		// Delete lines 2 and 4 -> two deletion hunks at sign lines 2 and 3.
		const res = (await session.client.request('nvim_exec_lua', [
			`
local signs = require('nido_git_signs')
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'line 1', 'line 3', 'line 5' })
signs.refresh(0, true)
assert(vim.wait(3000, function() return #signs.get_hunks(0) == 2 end, 20))
vim.api.nvim_win_set_cursor(0, { 1, 0 })
assert(signs.jump_hunk(1))
local j1 = vim.api.nvim_win_get_cursor(0)[1]
assert(signs.jump_hunk(1))
local j2 = vim.api.nvim_win_get_cursor(0)[1]
assert(signs.revert_hunk(3))
local after_revert_2 = vim.api.nvim_buf_get_lines(0, 0, -1, false)

-- Full-file deletion revert must not leave trailing blank line.
vim.api.nvim_buf_set_lines(0, 0, -1, false, {})
signs.refresh(0, true)
assert(vim.wait(3000, function() return #signs.get_hunks(0) == 1 end, 20))
assert(signs.revert_hunk(1))
local after_full_revert = vim.api.nvim_buf_get_lines(0, 0, -1, false)

-- Unmodifiable buffer returns false without throwing.
vim.bo.modifiable = false
local unmod = signs.revert_hunk(1)
vim.bo.modifiable = true
return { j1 = j1, j2 = j2, afterRevert2 = after_revert_2, afterFullRevert = after_full_revert, unmod = unmod }
`,
			[]
		])) as {
			j1: number;
			j2: number;
			afterRevert2: string[];
			afterFullRevert: string[];
			unmod: boolean;
		};

		assert.equal(res.j1, 2);
		assert.equal(res.j2, 3);
		assert.deepEqual(res.afterRevert2, ['line 1', 'line 3', 'line 4', 'line 5']);
		assert.deepEqual(res.afterFullRevert, ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
		assert.equal(res.unmod, false);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_git_blame cancels pending mouse card on clear_card(true), preserves BOM, and reschedules on TextChanged / InsertLeave', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-blame-bom-race-'));
	let session: Session | undefined;
	const cards: (GitBlameCardState | null)[] = [];
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await runGit(root, ['config', 'core.autocrlf', 'false']);
		await writeFile(join(root, 'bom.ts'), '\uFEFFconst a = 1;\nconst b = 2;\n');
		await runGit(root, ['add', 'bom.ts']);
		await runGit(root, ['commit', '-m', 'bom commit']);

		session = await Session.create(root, (event) => {
			if (event.type === 'gitBlameCard') {
				cards.push(event.card);
			}
		});
		await session.attach(80, 24);
		await session.openFile('bom.ts');
		await session.setInlineGitBlame(true);

		// Wait for inline blame on UTF-8 BOM file and confirm it is NOT marked uncommitted.
		const blameText = (await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_get_namespaces().nido_git_blame
assert(vim.wait(4000, function() return #vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, {}) == 1 end, 20))
return vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })[1][4].virt_text[1][1]`,
			[]
		])) as string;
		assert.match(blameText, /Alice Dev/);

		// Normal-mode edit without CursorMoved must reschedule inline blame.
		await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_get_namespaces().nido_git_blame
vim.api.nvim_buf_set_lines(0, 0, 1, false, { 'const a = 99;' })
vim.api.nvim_exec_autocmds('TextChanged', { buffer = 0 })
assert(vim.wait(4000, function()
  local marks = vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })
  return #marks == 1 and string.find(marks[1][4].virt_text[1][1], 'Uncommitted', 1, true) ~= nil
end, 20))`,
			[]
		]);

		// In-flight mouse show_card on committed line 2 cancelled by clear_card(true) must not emit gitBlameCard.
		cards.length = 0;
		const cancelled = (await session.client.request('nvim_exec_lua', [
			`
local blame = require('nido_git_blame')
vim.api.nvim_win_set_cursor(0, { 2, 0 })
local orig_sys = vim.system
local deferred_cb
local killed = false
vim.system = function(cmd, opts, cb)
  if vim.tbl_contains(cmd, 'show') then
    deferred_cb = cb
    return { kill = function() killed = true end, wait = function() end }
  end
  return orig_sys(cmd, opts, cb)
end
blame.show_card('mouse')
vim.wait(2000, function() return deferred_cb ~= nil end, 10)
blame.clear_card(true)
if deferred_cb then
  deferred_cb({ code = 0, stdout = 'body' })
end
vim.system = orig_sys
return killed
`,
			[]
		])) as boolean;
		assert.equal(cancelled, true);
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(
			cards.some((c) => c !== null),
			false
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('gitFileShow decodes text like the editor and refuses binary revisions', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-history-encoding-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Test']);
		await runGit(root, ['config', 'user.email', 'test@example.com']);
		await writeFile(join(root, 'utf8.txt'), '\uFEFF日本語');
		await writeFile(join(root, 'utf16.txt'), Buffer.from('\uFEFFHello', 'utf16le'));
		await writeFile(join(root, 'big.txt'), Buffer.from('\uFEFFHello', 'utf16le').swap16());
		await writeFile(join(root, 'sjis.txt'), Buffer.from('93fa967b8cea', 'hex'));
		await writeFile(join(root, 'latin.txt'), Buffer.from('café', 'latin1'));
		await writeFile(join(root, 'binary.dat'), 'abc\0def');
		await runGit(root, ['add', '.']);
		await runGit(root, ['commit', '-m', 'encodings']);
		const hash = (await runGit(root, ['rev-parse', 'HEAD'])).trim();
		assert.equal(await gitFileShow(root, hash, 'sjis.txt'), '日本語');
		assert.equal(await gitFileShow(root, hash, 'latin.txt'), 'café');
		assert.equal(await gitFileShow(root, hash, 'utf8.txt'), '日本語');
		assert.equal(await gitFileShow(root, hash, 'utf16.txt'), 'Hello');
		assert.equal(await gitFileShow(root, hash, 'big.txt'), 'Hello');
		await assert.rejects(gitFileShow(root, hash, 'binary.dat', 'binary.dat'), /binary/);
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('gitFileHistory, gitFileCommitDiff, and gitFileShow track file revisions', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-file-history-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await writeFile(join(root, 'notes.txt'), 'v1\nline2\n');
		await runGit(root, ['add', 'notes.txt']);
		await runGit(root, ['commit', '-m', 'first']);
		await writeFile(join(root, 'notes.txt'), 'v2\nline2\n');
		await runGit(root, ['add', 'notes.txt']);
		await runGit(root, ['commit', '-m', 'second']);
		await writeFile(join(root, 'notes.txt'), 'working\nline2\n');

		const history = await gitFileHistory(root, 'notes.txt');
		assert.equal(history.path, 'notes.txt');
		assert.equal(history.total, 2);
		assert.equal(history.commits[0].subject, 'second');
		assert.equal(history.commits[1].subject, 'first');

		const commitDiff = await gitFileCommitDiff(
			root,
			history.commits[0].hash,
			'notes.txt',
			false
		);
		assert.match(commitDiff, /-v1/);
		assert.match(commitDiff, /\+v2/);

		const wtDiff = await gitFileCommitDiff(root, history.commits[1].hash, 'notes.txt', true);
		assert.match(wtDiff, /-v1/);
		assert.match(wtDiff, /\+working/);

		const v1Content = await gitFileShow(root, history.commits[1].hash, 'notes.txt');
		assert.equal(v1Content, 'v1\nline2\n');
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('gitFileHistory, gitFileCommitDiff, and gitFileShow follow renamed files', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-file-history-rename-'));
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await writeFile(join(root, 'old-name.txt'), 'alpha\nbeta\n');
		await runGit(root, ['add', 'old-name.txt']);
		await runGit(root, ['commit', '-m', 'create old']);
		await runGit(root, ['mv', 'old-name.txt', 'new-name.txt']);
		await runGit(root, ['commit', '-m', 'rename to new']);
		await writeFile(join(root, 'new-name.txt'), 'alpha\ngamma\n');

		const history = await gitFileHistory(root, 'new-name.txt');
		assert.equal(history.path, 'new-name.txt');
		assert.equal(history.total, 2);
		assert.equal(history.commits[0].subject, 'rename to new');
		assert.equal(history.commits[0].filePath, 'new-name.txt');
		assert.equal(history.commits[1].subject, 'create old');
		assert.equal(history.commits[1].filePath, 'old-name.txt');

		const oldCommitDiff = await gitFileCommitDiff(
			root,
			history.commits[1].hash,
			'new-name.txt',
			false,
			history.commits[1].filePath
		);
		assert.match(oldCommitDiff, /\+alpha/);

		const wtDiff = await gitFileCommitDiff(
			root,
			history.commits[1].hash,
			'new-name.txt',
			true,
			history.commits[1].filePath
		);
		assert.match(wtDiff, /-beta/);
		assert.match(wtDiff, /\+gamma/);

		const oldContent = await gitFileShow(
			root,
			history.commits[1].hash,
			'new-name.txt',
			history.commits[1].filePath
		);
		assert.equal(oldContent, 'alpha\nbeta\n');
	} finally {
		await removeSessionWorkspace(root);
	}
});

test('gitWorktrees, gitWorktreeAdd, and gitWorktreeRemove manage sibling worktrees safely', async () => {
	const parent = await mkdtemp(join(tmpdir(), 'nido-worktree-suite-'));
	const root = join(parent, 'repo');
	await mkdir(root, { recursive: true });
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Alice Dev']);
		await runGit(root, ['config', 'user.email', 'alice@example.com']);
		await writeFile(join(root, 'app.ts'), 'export const x = 1;\n');
		await runGit(root, ['add', 'app.ts']);
		await runGit(root, ['commit', '-m', 'init']);

		const initial = await gitWorktrees(root);
		assert.equal(initial.length, 1);
		assert.equal(initial[0].main, true);

		await assert.rejects(() => gitWorktreeRemove(root, initial[0].path), /main worktree/i);

		const created = await gitWorktreeAdd(root, 'feat/demo', true);
		assert.ok(created.path.includes('repo-feat-demo'));

		const listed = await gitWorktrees(root);
		assert.equal(listed.length, 2);
		assert.equal(listed[1].main, false);
		assert.equal(listed[1].branch, 'feat/demo');

		await gitWorktreeRemove(root, created.path);
		const afterRemove = await gitWorktrees(root);
		assert.equal(afterRemove.length, 1);
	} finally {
		await removeSessionWorkspace(parent);
	}
});
