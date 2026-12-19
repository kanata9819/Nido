import assert from 'node:assert/strict';
import fsp, {
	mkdtemp,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { NeovimClient } from 'neovim';
import { SessionFiles } from '../src/main/session/sessionFiles';
import { SearchMatcher } from '../src/main/search/searchMatcher';
import { defaultSearchOptions } from '../src/shared/search';

for (const action of ['rename', 'copy'] as const) {
	for (const folder of [false, true]) {
		for (const modified of [false, true]) {
			test(`${action} protects a ${modified ? 'modified hidden buffer' : 'tab'} at an unopened ${folder ? 'folder child' : 'file'} destination`, async () => {
				const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-move-target-')));
				try {
					if (folder) await mkdir(join(root, 'source'));
					const source = folder ? 'source/file.txt' : 'source.txt';
					const destination = folder ? 'target/file.txt' : 'target.txt';
					await writeFile(join(root, source), 'source contents\n');
					const client = {
						request: async (_method: string, args: unknown[]) => {
							if (String(args[0]).includes('local result = {}')) {
								return [
									{
										id: 1,
										name: join(root, destination),
										listed: !modified,
										modified
									}
								];
							}
							return false;
						}
					} as unknown as NeovimClient;
					const files = new SessionFiles(root, client);
					await assert.rejects(
						files.fileAction(
							action,
							folder ? 'source' : source,
							folder ? 'target' : destination,
							async () => {}
						),
						/Close the destination file tab first/
					);
					assert.equal(await readFile(join(root, source), 'utf8'), 'source contents\n');
					await assert.rejects(stat(join(root, folder ? 'target' : destination)), {
						code: 'ENOENT'
					});
				} finally {
					await rm(root, { recursive: true, force: true });
				}
			});
		}
	}
}

for (const action of ['rename', 'copy'] as const) {
	test(`${action} permits an unedited hidden destination and a tab with a shared path prefix`, async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-target-sibling-')));
		try {
			await writeFile(join(root, 'source.txt'), 'source contents\n');
			const client = {
				request: async (_method: string, args: unknown[]) => {
					if (String(args[0]).includes('local result = {}')) {
						return [
							{
								id: 1,
								name: join(root, 'target.txt'),
								listed: false,
								modified: false
							},
							{
								id: 2,
								name: join(root, 'target.txt-other'),
								listed: true,
								modified: true
							}
						];
					}
					return false;
				}
			} as unknown as NeovimClient;
			const files = new SessionFiles(root, client);
			assert.equal(
				await files.fileAction(action, 'source.txt', './target.txt', async () => {}),
				'target.txt'
			);
			assert.equal(await readFile(join(root, 'target.txt'), 'utf8'), 'source contents\n');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('a folder-scoped search preserves trailing spaces in the folder name', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-folder-')));
	try {
		const folder = 'project\u3000';
		for (const name of ['project', folder]) {
			await mkdir(join(root, name));
			await writeFile(join(root, name, 'sample.txt'), 'needle\n');
		}
		const files = new SessionFiles(root, {} as NeovimClient);
		const result = await files.searchText('needle', { ...defaultSearchOptions, folder });
		assert.deepEqual(
			result.matches.map((match) => match.path),
			[join(folder, 'sample.txt')]
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('a root separator cannot expand a folder search to the entire workspace', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-scope-')));
	try {
		await writeFile(join(root, 'sample.txt'), 'needle');
		const files = new SessionFiles(root, {} as NeovimClient);
		for (const folder of ['/', '\\']) {
			await assert.rejects(
				files.searchText('needle', { ...defaultSearchOptions, folder }),
				/inside this workspace/
			);
		}
		for (const folder of ['', './']) {
			const result = await files.searchText('needle', { ...defaultSearchOptions, folder });
			assert.deepEqual(
				result.matches.map((match) => match.path),
				['sample.txt']
			);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('saved-text search keeps embedded CR characters inside LF and CRLF rows', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-cr-')));
	try {
		const files = new SessionFiles(root, {} as NeovimClient);
		for (const text of [
			'prefix\rneedle\nnext\n',
			'prefix\rneedle\r\nnext\r\n',
			'prefix\rneedle\r\nnext\n'
		]) {
			await writeFile(join(root, 'sample.txt'), text);
			for (const options of [undefined, defaultSearchOptions]) {
				const result = await files.searchText('needle', options);
				assert.deepEqual(
					result.matches.map(({ line, column }) => ({ line, column })),
					[{ line: 1, column: 8 }]
				);
			}
			const anchored = await files.searchText('^needle', {
				...defaultSearchOptions,
				regex: true
			});
			assert.deepEqual(anchored.matches, [], 'An embedded CR must not introduce a row.');
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('text search lists shallower files first, each level in name order', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-order-')));
	try {
		// More folders than one batch of 16 listings, each with a subfolder.
		const folders = Array.from(
			{ length: 20 },
			(_, index) => `f${String(index).padStart(2, '0')}`
		);
		await writeFile(join(root, 'top.txt'), 'needle\n');
		for (const folder of folders) {
			await mkdir(join(root, folder, 'sub'), { recursive: true });
			await writeFile(join(root, folder, 'x.txt'), 'needle\n');
			await writeFile(join(root, folder, 'sub', 'x.txt'), 'needle\n');
		}
		const files = new SessionFiles(root, {} as NeovimClient);
		const expected = [
			'top.txt',
			...folders.map((folder) => join(folder, 'x.txt')),
			...folders.map((folder) => join(folder, 'sub', 'x.txt'))
		];
		for (const options of [undefined, defaultSearchOptions]) {
			const result = await files.searchText('needle', options);
			assert.deepEqual(
				result.matches.map((match) => match.path),
				expected
			);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('match previews never cut a surrogate pair in half', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-search-preview-')));
	try {
		// A preview starts 80 UTF-16 units before its match and ends 220 units after the match
		// starts. On these lines, each cut falls between the two halves of an emoji.
		const before = '😀'.repeat(60) + '!needle';
		const after = 'needle!' + '😀'.repeat(150);
		await writeFile(join(root, 'sample.txt'), `${before}\n${after}\n`);
		const files = new SessionFiles(root, {} as NeovimClient);
		for (const options of [
			undefined,
			defaultSearchOptions,
			{ ...defaultSearchOptions, caseSensitive: false },
			{ ...defaultSearchOptions, regex: true }
		]) {
			const result = await files.searchText('needle', options);
			assert.deepEqual(
				result.matches.map((match) => match.text),
				['😀'.repeat(39) + '!needle', 'needle!' + '😀'.repeat(106)]
			);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('selected-line replacement includes matches on both sides of an embedded CR', async () => {
	const matcher = new SearchMatcher('needle', defaultSearchOptions);
	try {
		const text = 'needle\rneedle\nlast\n';
		assert.deepEqual(
			(await matcher.find(text)).map(({ line }) => line),
			[1]
		);
		assert.deepEqual(await matcher.replace(text, [1], 'changed'), {
			text: 'changed\rchanged\nlast\n',
			count: 2,
			edits: [
				[0, 6, 'changed'],
				[7, 13, 'changed']
			]
		});
	} finally {
		matcher.close();
	}
});

test('whole-word search validates a regex before adding boundary groups', () => {
	assert.throws(
		() => new SearchMatcher('a)(b', { ...defaultSearchOptions, regex: true, wholeWord: true }),
		/Invalid regular expression/
	);
});

test('whole-word search and replacement keep combining marks with their word', async () => {
	const options = { ...defaultSearchOptions, wholeWord: true };
	const matcher = new SearchMatcher('か', options);
	try {
		const text = 'か\u3099\nか か\u3099 か\n';
		assert.deepEqual(
			(await matcher.find(text)).map(({ line, column }) => ({ line, column })),
			[{ line: 2, column: 1 }]
		);
		assert.deepEqual(await matcher.replace(text, [2], 'き'), {
			text: 'か\u3099\nき か\u3099 き\n',
			count: 2,
			edits: [
				[7, 10, 'き'],
				[18, 21, 'き']
			]
		});
	} finally {
		matcher.close();
	}
});

test('renaming may change only the letter case on disks that ignore it', async (t) => {
	// Windows and macOS disks find readme.md when asked for README.md.
	const onDisk = async (path: string): Promise<string> => {
		const names = await readdir(dirname(path)).catch(() => []);
		const name = names.find((entry) => entry.toLowerCase() === basename(path).toLowerCase());
		return name ? join(dirname(path), name) : path;
	};
	const { lstat, realpath: resolveLinks } = fsp;
	t.mock.method(fsp, 'lstat', async (path: string) => lstat(await onDisk(path)));
	t.mock.method(fsp, 'realpath', async (path: string) => resolveLinks(await onDisk(path)));
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-case-rename-')));
	try {
		await mkdir(join(root, 'docs'));
		await writeFile(join(root, 'docs', 'readme.md'), 'contents\n');
		await writeFile(join(root, 'notes.md'), 'notes\n');
		const client = {
			request: async (_method: string, args: unknown[]) =>
				String(args[0]).includes('local result = {}') ? [] : false
		} as unknown as NeovimClient;
		const files = new SessionFiles(root, client);
		assert.equal(
			await files.fileAction('rename', 'docs/readme.md', 'docs/README.md', async () => {}),
			join('docs', 'README.md')
		);
		assert.equal(await files.fileAction('rename', 'docs', 'Docs', async () => {}), 'Docs');
		assert.deepEqual((await readdir(root)).sort(), ['Docs', 'notes.md']);
		assert.deepEqual(await readdir(join(root, 'Docs')), ['README.md']);
		// Another entry with the same name in a different case is still taken.
		await assert.rejects(
			files.fileAction('rename', 'notes.md', 'docs', async () => {}),
			/already exists/
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('fileAction refuses modifying symbolic links or overwriting a link pointing to the source', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'nido-symlink-action-')));
	try {
		await mkdir(join(root, 'actual'));
		await writeFile(join(root, 'actual', 'keep.txt'), 'important\n');
		await symlink(
			join(root, 'actual'),
			join(root, 'alias'),
			process.platform === 'win32' ? 'junction' : 'dir'
		);
		const trashed: string[] = [];
		const trash = async (target: string): Promise<void> => {
			trashed.push(target);
		};
		const client = {
			request: async (_method: string, args: unknown[]) =>
				String(args[0]).includes('local result = {}') ? [] : false
		} as unknown as NeovimClient;
		const files = new SessionFiles(root, client);

		await assert.rejects(
			files.fileAction('delete', 'alias', '', trash),
			/Symbolic links cannot be modified/
		);
		await assert.rejects(
			files.fileAction('rename', 'alias', 'moved', async () => {}),
			/Symbolic links cannot be modified/
		);
		await assert.rejects(
			files.fileAction('copy', 'alias', 'copied', async () => {}),
			/Symbolic links cannot be modified/
		);
		// Renaming the real target onto a symlink pointing at it must not treat it as a case-only rename.
		await assert.rejects(
			files.fileAction('rename', 'actual', 'alias', async () => {}),
			/already exists/
		);

		assert.deepEqual(trashed, []);
		assert.equal(await readFile(join(root, 'actual', 'keep.txt'), 'utf8'), 'important\n');
		assert.equal((await fsp.lstat(join(root, 'alias'))).isSymbolicLink(), true);

		// Also verify file symlinks when the OS permits creating them.
		await writeFile(join(root, 'real.txt'), 'real file\n');
		let createdFileLink = false;
		try {
			await symlink(join(root, 'real.txt'), join(root, 'file-link.txt'), 'file');
			createdFileLink = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EPERM') {
				throw error;
			}
		}
		if (createdFileLink) {
			await assert.rejects(
				files.fileAction('delete', 'file-link.txt', '', trash),
				/Symbolic links cannot be modified/
			);
			await assert.rejects(
				files.fileAction('rename', 'real.txt', 'file-link.txt', async () => {}),
				/already exists/
			);
			assert.equal(trashed.length, 0);
			assert.equal(await readFile(join(root, 'real.txt'), 'utf8'), 'real file\n');
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
