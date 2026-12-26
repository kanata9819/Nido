import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/main/session/session';
import { removeSessionWorkspace } from './helpers/files';

test('replaceBufferContent preserves endofline/fixendofline and exits insert mode', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-file-history-restore-'));
	let session: Session | undefined;
	try {
		const filePath = join(root, 'sample.txt');
		await writeFile(filePath, 'initial\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.txt');

		// Enter Insert mode first to verify replaceBufferContent exits Insert mode cleanly.
		await session.input('i');
		await session.replaceBufferContent(filePath, 'alpha\nbeta');
		const noEol = (await session.client.request('nvim_exec_lua', [
			'return { lines = vim.api.nvim_buf_get_lines(0, 0, -1, false), eol = vim.bo.endofline, fixeol = vim.bo.fixendofline, mode = vim.fn.mode(1) }',
			[]
		])) as { lines: string[]; eol: boolean; fixeol: boolean; mode: string };
		assert.deepEqual(noEol.lines, ['alpha', 'beta']);
		assert.equal(noEol.eol, false);
		assert.equal(noEol.fixeol, false);
		assert.equal(noEol.mode, 'n');

		// Restoring a version with a trailing newline sets endofline back to true.
		await session.replaceBufferContent(filePath, 'gamma\n');
		const withEol = (await session.client.request('nvim_exec_lua', [
			'return { lines = vim.api.nvim_buf_get_lines(0, 0, -1, false), eol = vim.bo.endofline }',
			[]
		])) as { lines: string[]; eol: boolean };
		assert.deepEqual(withEol.lines, ['gamma']);
		assert.equal(withEol.eol, true);

		// Restoring empty string clears buffer and sets endofline = false.
		await session.replaceBufferContent(filePath, '');
		const empty = (await session.client.request('nvim_exec_lua', [
			'return { lines = vim.api.nvim_buf_get_lines(0, 0, -1, false), eol = vim.bo.endofline }',
			[]
		])) as { lines: string[]; eol: boolean };
		assert.deepEqual(empty.lines, ['']);
		assert.equal(empty.eol, false);
	} finally {
		await session?.stop();
		await removeSessionWorkspace(root);
	}
});
