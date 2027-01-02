import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EditorOverviewState } from '../src/shared/types';
import { Session } from '../src/main/session/session';
import { removeSessionWorkspace } from './helpers/files';

const exec = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await exec('git', args, { cwd, windowsHide: true });
	return stdout;
}

test('nido_overview publishes diagnostics, Git hunks, search lines, and scrollToLine jumps/drags', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-overview-'));
	let session: Session | undefined;
	const overviews: EditorOverviewState[] = [];
	try {
		await runGit(root, ['init']);
		await runGit(root, ['config', 'user.name', 'Test User']);
		await runGit(root, ['config', 'user.email', 'test@example.com']);

		const lines = Array.from({ length: 120 }, (_, i) => `const item_${i + 1} = ${i + 1};`);
		lines[19] = 'const target = "needle";';
		lines[89] = 'const other = "needle";';
		await writeFile(join(root, 'sample.ts'), lines.join('\n') + '\n');
		await runGit(root, ['add', 'sample.ts']);
		await runGit(root, ['commit', '-m', 'Initial commit']);

		// Modify line 5 so Git signs produce a hunk.
		lines[4] = 'const item_5_changed = 999;';
		await writeFile(join(root, 'sample.ts'), lines.join('\n') + '\n');

		session = await Session.create(root, (event) => {
			if (event.type === 'overview') {
				overviews.push(event.state);
			}
		});
		await session.attach(80, 20);
		await session.openFile('sample.ts');

		// Wait for Git hunk to be detected.
		await session.client.request('nvim_exec_lua', [
			`assert(vim.wait(3000, function() return #require('nido_git_signs').get_hunks(0) > 0 end, 20))`,
			[]
		]);

		// Add a diagnostic on line 40 and activate search for "needle".
		await session.client.request('nvim_exec_lua', [
			`local ns = vim.api.nvim_create_namespace('test_overview_diag')
vim.diagnostic.set(ns, 0, { { lnum = 39, col = 0, severity = vim.diagnostic.severity.ERROR, message = 'err' } })
vim.fn.setreg('/', 'needle')
vim.v.hlsearch = 1
vim.api.nvim_exec_autocmds('User', { pattern = 'NidoSearch' })`,
			[]
		]);

		const deadline = Date.now() + 3000;
		let latest: EditorOverviewState | undefined;
		while (Date.now() < deadline) {
			latest = overviews.at(-1);
			if (
				latest &&
				latest.totalLines === 120 &&
				latest.diagnostics.some((d) => d.line === 40 && d.severity === 1) &&
				latest.gitHunks.some((h) => h.start === 5 && h.kind === 'changed') &&
				latest.searchLines.includes(20) &&
				latest.searchLines.includes(90)
			) {
				break;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(latest, 'Expected overview event');
		assert.equal(latest.totalLines, 120);
		assert.ok(latest.diagnostics.some((d) => d.line === 40 && d.severity === 1));
		assert.ok(latest.gitHunks.some((h) => h.start === 5 && h.kind === 'changed'));
		assert.deepEqual(latest.searchLines, [20, 90]);

		// Center-jump to line 80.
		await session.scrollToLine(80, true);
		const cursorAfterJump = (await session.client.request('nvim_exec_lua', [
			'return vim.api.nvim_win_get_cursor(0)[1]',
			[]
		])) as number;
		assert.equal(cursorAfterJump, 80);

		// Drag-scroll to topLine 10 without centering.
		await session.scrollToLine(10, false);
		const topAfterDrag = (await session.client.request('nvim_exec_lua', [
			"return vim.fn.line('w0')",
			[]
		])) as number;
		assert.equal(topAfterDrag, 10);

		// Clearing hlsearch clears searchLines.
		await session.input('<Esc>');
		await session.client.request('nvim_eval', ['1']);
		const clearedDeadline = Date.now() + 2000;
		while (Date.now() < clearedDeadline) {
			if ((overviews.at(-1)?.searchLines.length ?? -1) === 0) {
				break;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.deepEqual(overviews.at(-1)?.searchLines, []);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_overview computes wrapped maxTopLine and drags cleanly to EOF when wrap is enabled', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-overview-wrap-'));
	let session: Session | undefined;
	const overviews: EditorOverviewState[] = [];
	try {
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[29] = 'last ' + 'wrapped_word '.repeat(25);
		await writeFile(join(root, 'wrapped.txt'), lines.join('\n') + '\n');

		session = await Session.create(root, (event) => {
			if (event.type === 'overview') {
				overviews.push(event.state);
			}
		});
		await session.attach(40, 12);
		await session.openFile('wrapped.txt');
		await session.setWordWrap(true);
		await session.client.request('nvim_eval', ['1']);

		await session.scrollToLine(30, false);
		const view = (await session.client.request('nvim_exec_lua', [
			"return { w0 = vim.fn.line('w0'), w_end = vim.fn.line('w$') }",
			[]
		])) as { w0: number; w_end: number };
		assert.equal(view.w_end, 30);
		const latest = overviews.at(-1);
		assert.ok(
			latest?.maxTopLine && latest.maxTopLine > 19,
			'wrapped EOF must exceed unwrapped maxTopLine'
		);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});

test('nido_overview respects smartcase in searchLines and counts closed folds as one row', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-overview-smartcase-'));
	let session: Session | undefined;
	const overviews: EditorOverviewState[] = [];
	try {
		const lines = [
			'alpha',
			'Needle',
			'needle',
			'NEEDLE',
			...Array.from({ length: 20 }, (_, i) => `fold_${i + 1}`)
		];
		await writeFile(join(root, 'smartcase.txt'), lines.join('\n') + '\n');

		session = await Session.create(root, (event) => {
			if (event.type === 'overview') {
				overviews.push(event.state);
			}
		});
		await session.attach(80, 12);
		await session.openFile('smartcase.txt');
		await session.setWordWrap(true);

		// Enable ignorecase + smartcase and search with an uppercase letter.
		await session.client.request('nvim_exec_lua', [
			`vim.o.ignorecase = true
vim.o.smartcase = true
vim.fn.setreg('/', 'Needle')
vim.v.hlsearch = 1
vim.wo.foldenable = true
vim.wo.foldmethod = 'manual'
vim.cmd('5,24fold')
vim.api.nvim_exec_autocmds('User', { pattern = 'NidoSearch' })`,
			[]
		]);

		const deadline = Date.now() + 3000;
		let latest: EditorOverviewState | undefined;
		while (Date.now() < deadline) {
			latest = overviews.at(-1);
			if (latest && latest.searchLines.length > 0 && latest.maxTopLine === 1) {
				break;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(latest, 'Expected overview event');
		// Only line 2 ("Needle") matches under smartcase; lines 3 ("needle") and 4 ("NEEDLE") must not.
		assert.deepEqual(latest.searchLines, [2]);
		// 4 visible lines + 1 closed fold = 5 rows < 11 viewport height, so maxTopLine must be 1.
		assert.equal(latest.maxTopLine, 1);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
