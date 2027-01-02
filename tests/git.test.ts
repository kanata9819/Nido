import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile, mkdir, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitDiff } from '../src/renderer/src/git/diff/splitDiff';
import { changeStarts } from '../src/renderer/src/git/diff/diffModel';
import { changedRange, diffViewRows } from '../src/renderer/src/git/diff/diffView';
import { registerGitHandlers } from '../src/main/ipc/gitHandlers';
import type { Session } from '../src/main/session/session';
import type { NidoEvent } from '../src/shared/types';
import {
	gitStatus,
	gitStage,
	gitStageAll,
	gitDiff,
	gitCommit,
	gitHistory,
	gitCommitFiles,
	gitCommitDiff,
	gitFileCommitDiff,
	gitFileShow,
	gitBranches,
	gitSwitch,
	gitPushBranch,
	gitDeleteBranchAtHead,
	gitCurrentBranch,
	gitRemoteInfo,
	gitRemoteAction,
	gitSyncState,
	gitIgnored,
	gitWorkTreeRoot
} from '../src/main/git/git';

test('Git status resolves repository roots that end in a full-width space', async () => {
	const parent = await mkdtemp(join(tmpdir(), 'nido-git-root-'));
	const root = join(parent, 'project\u3000');
	const nested = join(root, 'nested');
	try {
		await mkdir(nested, { recursive: true });
		execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, windowsHide: true });
		await writeFile(join(nested, 'notes.txt'), 'new file\n');
		const status = await gitStatus(nested);
		assert.equal(status.branch, 'main');
		assert.deepEqual(
			status.changes.map((change) => change.path),
			['nested/notes.txt']
		);
		execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/(detached)'], {
			cwd: root,
			windowsHide: true
		});
		assert.equal((await gitStatus(root)).branch, '(detached)');
		const originalRoot = await gitWorkTreeRoot(root);
		execFileSync('git', ['config', 'core.worktree', nested], {
			cwd: root,
			windowsHide: true
		});
		assert.equal(await gitWorkTreeRoot(root), `${originalRoot}/nested`);
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
});

test('Git IPC shares pending status reads but refreshes after changes and failures', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-status-sharing-'));
	const plain = await mkdtemp(join(tmpdir(), 'nido-status-plain-'));
	try {
		execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, windowsHide: true });
		const sessions = new Map(
			['current', 'mirror', 'plain'].map((id) => [
				id,
				{
					workspace: { id, root: id === 'plain' ? plain : root },
					refreshGitSigns: async () => {}
				} as Session
			])
		);
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerGitHandlers({
			handle: (name, action) => {
				handlers.set(name, action);
			},
			session: (id) => sessions.get(String(id))!,
			text: (value) => String(value),
			sessions,
			send: () => {}
		});
		const status = handlers.get('gitStatus')!;
		const first = status('current');
		assert.equal(status('mirror'), first);
		await first;
		await writeFile(join(root, 'new.txt'), 'new\n');
		const next = status('current');
		assert.notEqual(next, first);
		assert.equal(
			((await next) as Awaited<ReturnType<typeof gitStatus>>).changes[0].path,
			'new.txt'
		);
		await handlers.get('gitStageAll')!('current');
		assert.equal(
			((await status('mirror')) as Awaited<ReturnType<typeof gitStatus>>).changes[0].staged,
			true
		);
		const failed = status('plain') as Promise<unknown>;
		assert.equal(status('plain'), failed);
		await assert.rejects(failed);
		const retry = status('plain') as Promise<unknown>;
		assert.notEqual(retry, failed);
		await assert.rejects(retry);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		await rm(plain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('Git previews skip superseded requests while keeping sessions and failures independent', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-preview-queue-'));
	const previousTrace = process.env.GIT_TRACE2_EVENT;
	try {
		const git = (...args: string[]): string =>
			execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
		git('init', '-q', '-b', 'main');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'nido@example.test');
		git('config', 'commit.gpgsign', 'false');
		await writeFile(join(root, 'file.txt'), 'before\n');
		git('add', '.');
		git('commit', '-qm', 'Initial');
		const hash = git('rev-parse', 'HEAD').trim();
		await writeFile(join(root, 'file.txt'), 'after\n');
		const sessions = new Map(
			['current', 'other'].map((id) => [id, { workspace: { id, root } } as Session])
		);
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerGitHandlers({
			handle: (name, action) => handlers.set(name, action),
			session: (id) => sessions.get(String(id))!,
			text: (value) => String(value),
			sessions,
			send: () => {}
		});
		const working = (id = 'current', path = 'file.txt'): Promise<string> =>
			handlers.get('gitDiff')!(id, path, false) as Promise<string>;
		await handlers.get('gitStatus')!('current');
		const trace = join(root, 'trace.jsonl');
		process.env.GIT_TRACE2_EVENT = trace;
		const results = await Promise.allSettled(
			Array.from({ length: 20 }, (_, index) =>
				index % 2
					? working()
					: (handlers.get('gitCommitDiff')!(
							'current',
							hash,
							'file.txt'
						) as Promise<string>)
			)
		);
		const commands = (await readFile(trace, 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as { event: string; argv?: string[] });
		const diffs = commands.filter(
			({ event, argv }) => event === 'start' && argv?.includes('--unified=2147483647')
		);
		const statuses = commands.filter(
			({ event, argv }) => event === 'start' && argv?.includes('--porcelain=v2')
		);
		assert.equal(statuses.length, 1);
		assert.deepEqual(statuses[0].argv?.slice(-2), ['--', 'file.txt']);
		context.diagnostic(
			JSON.stringify({ previewRequests: results.length, nativeDiffs: diffs.length })
		);
		assert.equal(diffs.length, 1, 'Only the latest queued preview may start Git');
		assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
		for (const result of results.slice(0, -1)) {
			assert.equal(result.status, 'rejected');
			if (result.status === 'rejected') assert.match(String(result.reason), /superseded/);
		}
		assert.equal(results[19].status, 'fulfilled');
		if (results[19].status === 'fulfilled') assert.match(results[19].value, /\+after/);
		await assert.rejects(working('current', 'missing.txt'), /no longer exists/);
		const independent = await Promise.all([working(), working('other')]);
		assert.ok(independent.every((value) => value.includes('+after')));
		const closed = working();
		sessions.delete('current');
		await assert.rejects(closed, /closed/);
	} finally {
		if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
		else process.env.GIT_TRACE2_EVENT = previousTrace;
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('background Git status does not rewrite the index when file timestamps change', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-status-index-'));
	try {
		execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
		execFileSync('git', ['config', 'user.name', 'Nido Test'], { cwd: root });
		execFileSync('git', ['config', 'user.email', 'nido@example.test'], { cwd: root });
		execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: root });
		const file = join(root, 'main.txt');
		await writeFile(file, 'unchanged\n');
		execFileSync('git', ['add', '.'], { cwd: root });
		execFileSync('git', ['commit', '-qm', 'Initial'], { cwd: root });
		const index = join(root, '.git', 'index');
		const before = await readFile(index);
		const changedTime = new Date(Date.now() + 10000);
		await utimes(file, changedTime, changedTime);

		assert.deepEqual((await gitStatus(root)).changes, []);
		assert.deepEqual(
			await readFile(index),
			before,
			'status polling must not refresh the index and compete with staging for index.lock'
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('branch switches protect sessions in the same repository and leave other projects alone', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-switch-sessions-'));
	const repository = join(root, 'repository');
	const nested = join(repository, 'nested');
	const other = join(root, 'other');
	const plain = join(root, 'plain');
	const refreshed: string[] = [];
	const checked: string[] = [];
	const events: NidoEvent[] = [];
	let nestedModified = false;
	const mockSession = (id: string, path: string, modified: () => boolean): Session =>
		({
			workspace: { id, root: path, name: id },
			state: { buffers: [], current: 0, mode: 'n', line: 1, column: 1, filetype: '' },
			modified: async (): Promise<boolean> => {
				checked.push(id);
				return modified();
			},
			refreshFiles: async (): Promise<void> => {
				refreshed.push(id);
			},
			refreshGitSigns: async (): Promise<void> => {}
		}) as unknown as Session;
	try {
		await Promise.all([nested, other, plain].map((path) => mkdir(path, { recursive: true })));
		for (const cwd of [repository, other]) {
			execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
		}
		const sessions = new Map([
			['current', mockSession('current', repository, () => false)],
			['nested', mockSession('nested', nested, () => nestedModified)],
			['other', mockSession('other', other, () => true)],
			['plain', mockSession('plain', plain, () => true)]
		]);
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerGitHandlers({
			handle: (name, action): void => {
				handlers.set(name, action);
			},
			session: (id): Session => sessions.get(String(id))!,
			text: (value): string => String(value),
			sessions,
			send: (event): void => {
				events.push(event);
			}
		});
		const switchBranch = (name: string): Promise<void> =>
			handlers.get('gitSwitch')!('current', name, true) as Promise<void>;
		const branch = (): string =>
			execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
				cwd: repository,
				encoding: 'utf8'
			}).trim();

		await switchBranch('feature');
		assert.equal(branch(), 'feature');
		assert.deepEqual(checked, ['current', 'nested']);
		assert.deepEqual(refreshed, ['current', 'nested']);
		assert.deepEqual(events, [
			{ type: 'filesChanged', id: 'current' },
			{ type: 'filesChanged', id: 'nested' }
		]);

		nestedModified = true;
		await assert.rejects(switchBranch('blocked'), /Save unsaved editor changes/);
		assert.equal(branch(), 'feature');

		// A nested repository owns its buffers independently of the surrounding working tree.
		execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nested });
		checked.length = 0;
		refreshed.length = 0;
		events.length = 0;
		await switchBranch('next');
		assert.equal(branch(), 'next');
		assert.deepEqual(checked, ['current']);
		assert.deepEqual(refreshed, ['current']);
		assert.deepEqual(events, [{ type: 'filesChanged', id: 'current' }]);

		sessions.get('other')!.state.buffers = [
			{ id: 1, name: join(repository, 'external.txt'), modified: true }
		];
		await assert.rejects(switchBranch('external'), /Save unsaved editor changes/);
		assert.equal(branch(), 'next');

		// Junctions and Windows 8.3 paths can refer to this repository outside its lexical path.
		const alias = join(root, 'repository-alias');
		await symlink(repository, alias, process.platform === 'win32' ? 'junction' : 'dir');
		sessions.get('other')!.state.buffers = [
			{ id: 1, name: join(alias, 'external.txt'), modified: true }
		];
		await assert.rejects(switchBranch('aliased'), /Save unsaved editor changes/);
		assert.equal(branch(), 'next');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('staging a deletion leaves a replacement directory untracked', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-'));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const git = (...args: string[]): string =>
		execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgsign=false',
				...args
			],
			{ cwd: root, encoding: 'utf8', windowsHide: true }
		);
	git('init', '-q', '-b', 'main');
	await writeFile(join(root, 'config'), 'old\n');
	git('add', 'config');
	git('commit', '-qm', 'initial');
	await rm(join(root, 'config'));
	await mkdir(join(root, 'config'));
	await writeFile(join(root, 'config', 'new.txt'), 'new\n');
	await gitStage(root, 'config', false);
	assert.equal(git('diff', '--cached', '--name-status'), 'D\tconfig\n');
	assert.equal(git('ls-files', '--others', '--exclude-standard'), 'config/new.txt\n');
});

for (const wasFolder of [false, true]) {
	test(`single-file staging protects the index when a ${wasFolder ? 'folder becomes a file' : 'file becomes a folder'}`, async (t) => {
		const root = await mkdtemp(join(tmpdir(), 'nido-index-conflict-'));
		t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
		const git = (...args: string[]): string =>
			execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
		const oldPath = wasFolder ? 'config/item' : 'config';
		const newPath = wasFolder ? 'config' : 'config/item';
		git('init', '-q');
		if (wasFolder) await mkdir(join(root, 'config'));
		await writeFile(join(root, oldPath), 'initial\n');
		git('add', '-A');
		git(
			'-c',
			'user.name=Test',
			'-c',
			'user.email=test@example.com',
			'-c',
			'commit.gpgsign=false',
			'commit',
			'-qm',
			'initial'
		);
		await writeFile(join(root, oldPath), 'staged old\n');
		git('add', '-A');
		await rm(join(root, 'config'), { recursive: true });
		if (!wasFolder) await mkdir(join(root, 'config'));
		await writeFile(join(root, newPath), 'staged new\n');
		await assert.rejects(
			gitStage(root, newPath, false, await gitStatus(root)),
			/Stage the deletion/
		);
		assert.equal(git('show', ':' + oldPath), 'staged old\n');

		await gitStage(root, oldPath, false);
		await gitStage(root, newPath, false);
		await writeFile(join(root, newPath), 'working copy\n');
		await assert.rejects(
			gitStage(root, oldPath, true, await gitStatus(root)),
			/Unstage the replacement/
		);
		assert.equal(git('show', ':' + newPath), 'staged new\n');
		await gitStage(root, newPath, true);
		assert.equal(git('ls-files'), '');
		await gitStage(root, oldPath, true);
		assert.equal(git('show', ':' + oldPath), 'initial\n');
	});
}

test('stage all includes the whole repository, deletions and literal names but excludes ignored files', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-stage-all-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	try {
		git('init', '-q');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'nido@example.test');
		git('config', 'commit.gpgsign', 'false');
		await mkdir(join(root, 'nested'));
		await writeFile(join(root, '.gitignore'), 'ignored.log\n');
		await writeFile(join(root, 'deleted.txt'), 'delete me\n');
		await writeFile(join(root, 'modified.txt'), 'before\n');
		git('add', '.');
		git('commit', '-qm', 'Initial');
		await rm(join(root, 'deleted.txt'));
		await writeFile(join(root, 'modified.txt'), 'staged version\n');
		await gitStage(root, 'modified.txt', false);
		await writeFile(join(root, 'modified.txt'), 'latest version\n');
		await writeFile(join(root, '[日本語].txt'), 'literal\n');
		await writeFile(join(root, 'nested/new.txt'), 'new\n');
		await writeFile(join(root, 'ignored.log'), 'ignored\n');
		await gitStageAll(join(root, 'nested'));
		const status = await gitStatus(root);
		assert.equal(status.changes.length, 4);
		assert.ok(status.changes.every((change) => change.staged));
		assert.equal(git('show', ':modified.txt'), 'latest version\n');
		assert.ok(
			status.changes.some((change) => change.path === 'deleted.txt' && change.status === 'D')
		);
		assert.ok(status.changes.some((change) => change.path === '[日本語].txt'));
		assert.ok(!git('ls-files').includes('ignored.log'));
		assert.equal(git('log', '--format=%s', '-1').trim(), 'Initial');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('background Git status leaves the index unchanged and respects required write locks', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-read-locks-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	const tracked = join(root, 'tracked.txt');
	const index = join(root, '.git/index');
	const lock = join(root, '.git/index.lock');
	try {
		git('init', '-q');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'nido@example.test');
		git('config', 'commit.gpgsign', 'false');
		git('config', 'core.autocrlf', 'false');
		await writeFile(tracked, 'before\n');
		git('add', '.');
		git('commit', '-qm', 'Initial');
		const originalIndex = await readFile(index);
		const later = new Date(Date.now() + 60_000);
		await utimes(tracked, later, later);
		assert.deepEqual((await gitStatus(root)).changes, []);
		assert.deepEqual(
			await readFile(index),
			originalIndex,
			'background status must not write cached file timestamps to the index'
		);
		await writeFile(tracked, 'changed\n');
		await Promise.all([...Array.from({ length: 8 }, () => gitStatus(root)), gitStageAll(root)]);
		assert.equal(git('show', ':tracked.txt'), 'changed\n');
		await writeFile(lock, 'another Git operation');
		await assert.rejects(gitStageAll(root), /index\.lock.*File exists/s);
		assert.equal(await readFile(lock, 'utf8'), 'another Git operation');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('ignore decorations follow Git rules, exceptions and tracked files', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-ignore-'));
	try {
		execFileSync('git', ['init', '-q'], { cwd: root });
		await mkdir(join(root, 'build'));
		await writeFile(join(root, 'tracked.log'), 'tracked\n');
		execFileSync('git', ['add', 'tracked.log'], { cwd: root });
		await writeFile(join(root, '.gitignore'), 'build/\n*.log\n!keep.log\n');
		await writeFile(join(root, 'build', 'output.txt'), 'generated\n');
		await writeFile(join(root, 'debug.log'), 'ignored\n');
		await writeFile(join(root, 'keep.log'), 'kept\n');
		assert.deepEqual(
			await gitIgnored(root, [
				'build',
				'build/output.txt',
				'debug.log',
				'keep.log',
				'tracked.log',
				'.gitignore'
			]),
			new Set(['build', 'build/output.txt', 'debug.log'])
		);
		assert.deepEqual(await gitIgnored(root, ['keep.log', 'tracked.log']), new Set());
		assert.deepEqual(await gitIgnored(root, []), new Set());
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('a new branch name that Git does not accept is reported as such', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-branch-name-'));
	try {
		execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, windowsHide: true });
		for (const name of ['two..dots', 'with space', 'ends.lock', 'tilde~1']) {
			await assert.rejects(gitSwitch(root, name, true), { message: 'Invalid branch name.' });
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('Git that exits before reading a long path list reports its failure without a pipe error', async () => {
	const plain = await mkdtemp(join(tmpdir(), 'nido-ignore-plain-'));
	const ceiling = process.env.GIT_CEILING_DIRECTORIES;
	// Keep the folder outside any repository, wherever the temporary directory lives.
	process.env.GIT_CEILING_DIRECTORIES = tmpdir();
	try {
		// More than a pipe holds: Git has exited by the time the rest is written.
		const paths = Array.from({ length: 60_000 }, (_, index) => `folder/file-${index}.txt`);
		await assert.rejects(gitIgnored(plain, paths), /not a git repository/i);
		// An unhandled pipe error arrives as an uncaught exception, which fails this test.
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		if (ceiling === undefined) {
			delete process.env.GIT_CEILING_DIRECTORIES;
		} else {
			process.env.GIT_CEILING_DIRECTORIES = ceiling;
		}
		await rm(plain, { recursive: true, force: true });
	}
});

test('splitDiff flushes the last replacement with or without a trailing newline', () => {
	const diff = '@@ -1 +1 @@\n-old\n+新しい';
	assert.deepEqual(splitDiff(''), []);
	assert.deepEqual(splitDiff(diff), splitDiff(diff + '\n'));
	assert.equal(splitDiff(diff)[0].after?.text, '新しい');
});

test('side-by-side diffs align replacements, additions, deletions and source line numbers', () => {
	const rows = splitDiff(
		'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1,4 +1,5 @@\n context\n-old\n+new\n+extra\n tail\n-last\n+end\n+final\n\\ No newline at end of file\n'
	);
	assert.deepEqual(
		rows.map((row) => [row.before?.text, row.after?.text]),
		[
			['context', 'context'],
			['old', 'new'],
			[undefined, 'extra'],
			['tail', 'tail'],
			['last', 'end'],
			[undefined, 'final']
		]
	);
	assert.deepEqual(
		rows.map((row) => [row.before?.number, row.after?.number]),
		[
			[1, 1],
			[2, 2],
			[undefined, 3],
			[3, 4],
			[4, 5],
			[undefined, 6]
		]
	);
	assert.equal(rows[0].before?.changed, undefined);
	assert.equal(rows[1].before?.changed, true);
	assert.deepEqual(splitDiff('@@ -0,0 +1 @@\n+new\n')[0].after, {
		number: 1,
		text: 'new',
		changed: true
	});
	assert.deepEqual(splitDiff('@@ -9 +8,0 @@\n-old\n')[0].before, {
		number: 9,
		text: 'old',
		changed: true
	});
	assert.equal(
		splitDiff('Binary files a/file and b/file differ')[0].heading,
		'Binary files a/file and b/file differ'
	);
});

test('staged and commit previews keep a replaced file separate from its new children', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-diff-directory-'));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	git('init', '-q');
	git('config', 'user.name', 'Test');
	git('config', 'user.email', 'test@example.com');
	git('config', 'commit.gpgsign', 'false');
	const path = 'file[1]';
	git('config', 'status.renames', 'true');
	await writeFile(join(root, path), 'original\n');
	git('add', '-A');
	git('commit', '-qm', 'initial');
	await rm(join(root, path));
	await mkdir(join(root, path));
	await writeFile(join(root, path, 'child.txt'), 'nested\n');
	await writeFile(join(root, path, 'extra.txt'), 'sibling\n');
	await writeFile(join(root, 'file1'), 'unrelated\n');
	git('add', '-A');
	const staged = await gitDiff(root, path, true, await gitStatus(root));
	git('commit', '-qm', 'replace file');
	const hash = git('rev-parse', 'HEAD').trim();
	for (const diff of [staged, await gitCommitDiff(root, hash, path)]) {
		assert.match(diff, /-original/);
		assert.doesNotMatch(diff, /nested|unrelated|sibling/);
	}
	assert.match(await gitCommitDiff(root, hash, path + '/child.txt'), /\+nested/);
	await rename(join(root, path, 'child.txt'), join(root, 'moved'));
	await rm(join(root, path), { recursive: true });
	await rename(join(root, 'moved'), join(root, path));
	git('add', '-A');
	const moved = await gitDiff(root, path, true);
	assert.match(moved, /rename from file\[1\]\/child.txt/);
	assert.doesNotMatch(moved, /sibling/);
});

test('Git previews keep blank context lines even when Git is configured to suppress their prefix', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-diff-blank-context-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	const verify = (diff: string, source: string): void => {
		assert.deepEqual(
			splitDiff(diff).map((row) => [
				row.before?.number,
				row.before?.text,
				row.after?.number,
				row.after?.text
			]),
			[
				[1, 'old first', 1, 'new first'],
				[2, '', 2, ''],
				[3, 'middle', 3, 'middle'],
				[4, '', 4, ''],
				[5, 'old last', 5, 'new last']
			],
			source
		);
	};
	try {
		git('init', '-q');
		git('config', 'core.autocrlf', 'false');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'nido@example.test');
		git('config', 'commit.gpgsign', 'false');
		git('config', 'diff.suppressBlankEmpty', 'true');
		await writeFile(join(root, 'file.txt'), 'old first\n\nmiddle\n\nold last\n');
		git('add', '.');
		git('commit', '-qm', 'Initial');
		await writeFile(join(root, 'file.txt'), 'new first\n\nmiddle\n\nnew last\n');
		verify(await gitDiff(root, 'file.txt', false), 'working tree diff');
		await gitStage(root, 'file.txt', false);
		verify(await gitDiff(root, 'file.txt', true), 'staged diff');
		await gitCommit(root, 'Update');
		const { commits } = await gitHistory(root, 0);
		verify(await gitCommitDiff(root, commits[0].hash, 'file.txt'), 'commit diff');
		assert.equal(git('config', '--get', 'diff.suppressBlankEmpty').trim(), 'true');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('commit previews reuse the listed paths only for the selected commit', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-'));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const git = (...args: string[]): string =>
		execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgsign=false',
				...args
			],
			{ cwd: root, encoding: 'utf8', windowsHide: true }
		);
	git('init', '-q', '-b', 'main');
	await writeFile(join(root, 'a.txt'), 'first\n');
	await writeFile(join(root, 'b.txt'), 'second\n');
	git('add', '.');
	git('commit', '-qm', 'pair');
	const hash = git('rev-parse', 'HEAD').trim();
	const trace = join(root, '.git', 'preview-trace.jsonl');
	const previous = process.env.GIT_TRACE2_EVENT;
	process.env.GIT_TRACE2_EVENT = trace;
	try {
		const files = await gitCommitFiles(root, hash);
		files.push('unlisted.txt');
		assert.match(await gitCommitDiff(root, hash, 'a.txt'), /\+first/);
		assert.match(await gitCommitDiff(root, hash, 'b.txt'), /\+second/);
		const starts = (await readFile(trace, 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as { event: string; argv?: string[] });
		assert.equal(
			starts.filter(({ event, argv }) => event === 'start' && argv?.includes('--name-only'))
				.length,
			1
		);
		await assert.rejects(gitCommitDiff(root, hash, 'unlisted.txt'), /not part/);
		git('commit', '-qm', 'empty', '--allow-empty');
		await assert.rejects(
			gitCommitDiff(root, git('rev-parse', 'HEAD').trim(), 'a.txt'),
			/not part/
		);
	} finally {
		if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
		else process.env.GIT_TRACE2_EVENT = previous;
	}
});

test('older history pages stay anchored when HEAD moves', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-history-page-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	try {
		git('init', '-q', '-b', 'main');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		git('commit', '-q', '--allow-empty', '-m', 'First commit');
		git('commit', '-q', '--allow-empty', '-m', 'Second commit');
		const firstPage = await gitHistory(root, 0);
		git('commit', '-q', '--allow-empty', '-m', 'New commit from another terminal');

		const older = await gitHistory(root, 1, firstPage.commits[0].hash);
		assert.deepEqual(older, { total: 2, commits: firstPage.commits.slice(1) });
		assert.equal((await gitHistory(root, 0)).total, 3);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('history, first-parent diffs and branch switches preserve conflicting edits', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-history-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	try {
		git('init', '-b', 'main');
		git('config', 'core.autocrlf', 'false');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		assert.deepEqual(await gitHistory(root, 0), { commits: [], total: 0 });
		const context = Array.from({ length: 12 }, (_, i) => `context ${i}\n`).join('');
		const initialSource = `initial\n${context}`;
		await writeFile(join(root, '日本語.txt'), initialSource);
		git('add', '.');
		git('commit', '-m', 'Initial subject');
		const initialHistory = await gitHistory(root, 0);
		assert.equal(initialHistory.total, 1);
		const initial = initialHistory.commits[0];
		assert.equal(initial.subject, 'Initial subject');
		assert.deepEqual(await gitCommitFiles(root, initial.hash), ['日本語.txt']);
		assert.match(await gitCommitDiff(root, initial.hash, '日本語.txt'), /\+initial/);
		await gitSwitch(root, 'feature', true);
		await writeFile(join(root, '日本語.txt'), `feature\n${context}`);
		git('commit', '-am', 'Feature subject');
		const featureHistory = await gitHistory(root, 1);
		assert.equal(featureHistory.total, 2);
		assert.equal(featureHistory.commits[0].hash, initial.hash);
		assert.ok(
			(await gitBranches(root)).some((branch) => branch.name === 'feature' && branch.current)
		);
		await gitSwitch(root, 'refs/heads/main', false);
		assert.equal((await gitHistory(root, 0)).total, 1);
		await writeFile(join(root, '日本語.txt'), 'unsaved work on disk\n');
		await assert.rejects(gitSwitch(root, 'refs/heads/feature', false), /overwritten/);
		assert.equal(await readFile(join(root, '日本語.txt'), 'utf8'), 'unsaved work on disk\n');
		await writeFile(join(root, '日本語.txt'), initialSource);
		git('merge', '--no-ff', 'feature', '-m', 'Merge feature');
		const mergedHistory = await gitHistory(root, 0);
		assert.equal(mergedHistory.total, 3);
		assert.deepEqual(await gitHistory(root, 3), { commits: [], total: 3 });
		const merge = mergedHistory.commits[0];
		assert.match(await gitCommitDiff(root, merge.hash, '日本語.txt'), /\+feature/);
		assert.match(await gitCommitDiff(root, merge.hash, '日本語.txt'), / context 11/);
		await writeFile(join(root, '日本語.txt'), `working\n${context}`);
		assert.match(await gitDiff(root, '日本語.txt', false), / context 11/);
		await gitStage(root, '日本語.txt', false);
		assert.match(await gitDiff(root, '日本語.txt', true), / context 11/);
		git('reset', '--hard', 'HEAD');
		git('update-ref', 'refs/remotes/origin/remote-test', 'HEAD');
		git('config', 'remote.origin.url', root);
		git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
		assert.ok(
			(await gitBranches(root)).some(
				(branch) => branch.remote && branch.name === 'origin/remote-test'
			)
		);
		await gitSwitch(root, 'refs/remotes/origin/remote-test', false);
		assert.equal((await gitStatus(root)).branch, 'remote-test');
		await assert.rejects(gitSwitch(root, '--discard-changes', true), /Invalid/);
		await assert.rejects(gitSwitch(root, '@{-1}', true));
		await assert.rejects(gitCommitDiff(root, initial.hash, '../outside'));
		await assert.rejects(gitCommitFiles(root, '--all'));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('pushing a PR branch updates only its own branch even with matching pushes configured', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-push-branch-'));
	const remote = join(root, 'remote.git');
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'feature');
		git('init', '-q', '--bare', remote);
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		git('remote', 'add', 'origin', remote);
		git('commit', '-qm', 'Initial', '--allow-empty');
		const initial = git('rev-parse', 'HEAD');
		git('branch', 'other');
		git('push', 'origin', 'refs/heads/other');
		await gitPushBranch(root);
		assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature');

		git('remote', 'add', 'fork', remote);
		git('push', '--set-upstream', 'fork', 'refs/heads/feature:refs/heads/published');
		git('config', 'push.default', 'matching');
		git('config', 'push.followTags', 'true');
		git('commit', '-qm', 'Update', '--allow-empty');
		const update = git('rev-parse', 'HEAD');
		git('branch', '-f', 'other', update);
		git('-c', 'tag.gpgsign=false', 'tag', '-am', 'Local tag', 'local-tag');

		// An upstream of another name is left alone; the branch is published under its own name.
		assert.deepEqual(await gitPushBranch(root), { branch: 'feature', remote: 'fork' });
		assert.deepEqual(
			git('--git-dir', remote, 'for-each-ref', '--format=%(refname) %(objectname)').split(
				/\r?\n/
			),
			[
				`refs/heads/feature ${update}`,
				`refs/heads/other ${initial}`,
				`refs/heads/published ${initial}`
			]
		);
		assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'fork/feature');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('a branch deletion preserves a newer remote commit and leaves the local branch intact', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-delete-branch-'));
	const remote = join(root, 'remote.git');
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'topic/v1#test');
		git('init', '-q', '--bare', remote);
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		git('commit', '-qm', 'Merged commit', '--allow-empty');
		const merged = git('rev-parse', 'HEAD');
		git('commit', '-qm', 'New work', '--allow-empty');
		const current = git('rev-parse', 'HEAD');
		const branch = 'topic/v1#test';
		const ref = `refs/heads/${branch}`;
		git('push', '-q', remote, ref);
		await assert.rejects(gitDeleteBranchAtHead(root, remote, branch, merged), /stale info/);
		assert.equal(git('--git-dir', remote, 'rev-parse', ref), current);
		await gitDeleteBranchAtHead(root, remote, branch, current);
		assert.equal(git('--git-dir', remote, 'for-each-ref', '--format=%(refname)', ref), '');
		assert.equal(git('rev-parse', ref), current);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('a PR branch made from its base branch is published under its own name, not pushed to the base', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-push-base-'));
	const remote = join(root, 'remote.git');
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'main');
		git('init', '-q', '--bare', remote);
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		git('remote', 'add', 'origin', remote);
		git('commit', '-qm', 'Initial', '--allow-empty');
		const initial = git('rev-parse', 'HEAD');
		git('push', '-q', 'origin', 'main');
		git('fetch', '-q', 'origin');
		await assert.rejects(gitPushBranch(root, 'main', 'feature'), /checked-out branch changed/);
		await assert.rejects(gitPushBranch(root, 'main', 'main'), /other than the base/);
		// `git switch -c feature origin/main` makes origin/main the branch's upstream.
		git('switch', '-q', '-c', 'feature', 'origin/main');
		git('commit', '-qm', 'Feature work', '--allow-empty');
		const work = git('rev-parse', 'HEAD');
		assert.deepEqual(await gitPushBranch(root, 'main', 'feature'), {
			branch: 'feature',
			remote: 'origin'
		});
		assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/main'), initial);
		assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/feature'), work);
		assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('a PR branch made from another shared branch is published under its own name', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-push-shared-'));
	const remote = join(root, 'remote.git');
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'main');
		git('init', '-q', '--bare', remote);
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		git('remote', 'add', 'origin', remote);
		git('commit', '-qm', 'Initial', '--allow-empty');
		git('push', '-q', 'origin', 'main');
		git('switch', '-q', '-c', 'develop');
		git('commit', '-qm', 'Develop work', '--allow-empty');
		const develop = git('rev-parse', 'HEAD');
		git('push', '-q', 'origin', 'develop');
		git('fetch', '-q', 'origin');
		// `git switch -c feature origin/develop` makes origin/develop the branch's upstream,
		// but the pull request merges into main: develop must not receive the feature's work.
		git('switch', '-q', '-c', 'feature', 'origin/develop');
		git('commit', '-qm', 'Feature work', '--allow-empty');
		const work = git('rev-parse', 'HEAD');
		assert.deepEqual(await gitPushBranch(root, 'main', 'feature'), {
			branch: 'feature',
			remote: 'origin'
		});
		assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/develop'), develop);
		assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/feature'), work);
		assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('PR publishing honors push remote precedence and preserves a separate fetch upstream', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-pr-push-remote-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'main');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		for (const remote of ['origin', 'fork', 'default-fork']) {
			git('init', '-q', '--bare', join(root, `${remote}.git`));
			git('remote', 'add', remote, join(root, `${remote}.git`));
		}
		git('commit', '-qm', 'Initial', '--allow-empty');
		git('push', '-q', 'origin', 'main');
		git('switch', '-qc', 'feature', 'origin/main');
		git('commit', '-qm', 'Feature', '--allow-empty');
		const head = git('rev-parse', 'HEAD');
		git('config', 'remote.pushDefault', 'default-fork');
		git('init', '-q', '--bare', join(root, 'other.git'));
		git('remote', 'add', 'fork\u3000', join(root, 'other.git'));
		git('config', 'branch.feature.pushRemote', 'fork\u3000');
		assert.equal((await gitPushBranch(root, 'main', 'feature')).remote, 'fork\u3000');
		assert.equal(git('--git-dir=fork.git', 'for-each-ref', 'refs/heads/feature'), '');
		assert.equal(git('--git-dir=other.git', 'rev-parse', 'refs/heads/feature'), head);

		git('config', 'branch.feature.pushRemote', 'fork');
		assert.deepEqual(await gitPushBranch(root, 'main', 'feature'), {
			branch: 'feature',
			remote: 'fork'
		});
		assert.equal(git('--git-dir=fork.git', 'rev-parse', 'refs/heads/feature'), head);
		assert.equal(git('--git-dir=default-fork.git', 'for-each-ref', 'refs/heads/feature'), '');

		git('config', '--unset', 'branch.feature.pushRemote');
		assert.deepEqual(await gitPushBranch(root, 'main', 'feature'), {
			branch: 'feature',
			remote: 'default-fork'
		});
		assert.equal(git('--git-dir=default-fork.git', 'rev-parse', 'refs/heads/feature'), head);
		assert.equal(git('--git-dir=origin.git', 'for-each-ref', 'refs/heads/feature'), '');
		assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/main');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('Git publishes, fetches without changing HEAD, and pulls only when safe', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'nido-git-remote-'));
	const root = join(directory, 'local');
	const remote = join(directory, 'remote.git');
	const writer = join(directory, 'writer');
	const git = (cwd: string, ...args: string[]): string =>
		execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
	const commit = (cwd: string, message: string): void => {
		git(
			cwd,
			'-c',
			'user.name=Nido Test',
			'-c',
			'user.email=test@example.invalid',
			'-c',
			'commit.gpgsign=false',
			'commit',
			'-qam',
			message,
			'--allow-empty'
		);
	};
	try {
		git(directory, 'init', '-q', '-b', 'main', root);
		git(directory, 'init', '-q', '--bare', remote);
		const file = join(root, 'tracked.txt');
		await writeFile(file, 'initial');
		git(root, 'add', '--', 'tracked.txt');
		commit(root, 'Initial');
		const initial = git(root, 'rev-parse', 'HEAD');
		assert.equal(await gitRemoteInfo(root), undefined);
		git(root, 'remote', 'add', 'review', remote);
		const firstPush = { branch: 'main', remote: 'review', upstream: '' };
		assert.deepEqual(await gitRemoteInfo(root), firstPush);
		await assert.rejects(
			gitRemoteAction(root, 'push', { ...firstPush, branch: 'other' }),
			/branch or remote changed/
		);
		await gitRemoteAction(root, 'push', firstPush);
		const tracked = { ...firstPush, upstream: 'refs/heads/main' };
		assert.deepEqual(await gitRemoteInfo(root), tracked);
		assert.equal(await gitSyncState(root, firstPush), undefined);
		assert.deepEqual(await gitSyncState(root, tracked), {
			upstream: 'review/main',
			head: initial,
			ahead: 0,
			behind: 0,
			outgoing: []
		});
		git(directory, 'clone', '-q', '-b', 'main', remote, writer);
		await writeFile(join(writer, 'tracked.txt'), 'remote update');
		commit(writer, 'Remote update');
		const update = git(writer, 'rev-parse', 'HEAD');
		git(writer, 'push', '-q', 'origin', 'main');
		await gitRemoteAction(root, 'fetch', tracked);
		assert.equal(git(root, 'rev-parse', '@{upstream}'), update);
		assert.equal(git(root, 'rev-parse', 'HEAD'), initial);

		let unsaved = true;
		let refreshed = false;
		const session = {
			workspace: { id: 'local', root },
			state: { buffers: [] },
			modified: async () => unsaved,
			refreshFiles: async () => {
				refreshed = true;
			},
			refreshGitSigns: async () => {}
		} as unknown as Session;
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerGitHandlers({
			handle: (name, action) => handlers.set(name, action),
			session: () => session,
			text: String,
			sessions: new Map([['local', session]]),
			send: () => {}
		});
		const pull = (): Promise<number> =>
			handlers.get('gitRemoteAction')!('local', 'pull', tracked) as Promise<number>;
		await assert.rejects(pull(), /Save unsaved editor changes before pulling/);
		assert.equal(await readFile(file, 'utf8'), 'initial');
		unsaved = false;
		// Pull fetches again, so it may receive more commits than the tracking ref shows.
		commit(writer, 'Another update since the last fetch');
		git(writer, 'push', '-q', 'origin', 'main');
		assert.equal((await gitSyncState(root, tracked))?.behind, 1);
		assert.equal(await pull(), 2);
		assert.equal(await pull(), 0);
		assert.equal(await readFile(file, 'utf8'), 'remote update');
		assert.equal(refreshed, true);

		commit(root, 'Local history');
		const local = git(root, 'rev-parse', 'HEAD');
		commit(writer, 'Divergent remote history');
		git(writer, 'push', '-q', 'origin', 'main');
		await assert.rejects(pull(), /fast-forward/i);
		assert.equal(git(root, 'rev-parse', 'HEAD'), local);
		// The failed pull fetched the remote: one commit to push, one to pull.
		const divergent = await gitSyncState(root, tracked);
		assert.equal(divergent?.ahead, 1);
		assert.equal(divergent?.behind, 1);
		assert.deepEqual(divergent?.outgoing, [local]);

		// A branch made from review/main is published under its own name, not pushed to main.
		const remoteMain = git(root, 'ls-remote', 'review', 'refs/heads/main').split('\t')[0];
		git(root, 'switch', '-q', '-c', 'feature', '--track', 'review/main');
		const feature = { branch: 'feature', remote: 'review', upstream: '' };
		assert.deepEqual(await gitRemoteInfo(root), feature);
		await gitRemoteAction(root, 'push', feature);
		assert.equal(
			git(root, 'ls-remote', 'review', 'refs/heads/main').split('\t')[0],
			remoteMain
		);
		assert.equal(
			git(root, 'ls-remote', 'review', 'refs/heads/feature').split('\t')[0],
			git(root, 'rev-parse', 'HEAD')
		);
		assert.deepEqual(await gitRemoteInfo(root), { ...feature, upstream: 'refs/heads/feature' });
	} finally {
		await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('Git stages literal paths, preserves working changes and commits only the index', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
	try {
		git('init');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'nido-test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		await mkdir(join(root, 'nested'));
		await writeFile(join(root, '[日本語].txt'), 'first\n');
		await writeFile(join(root, 'other.txt'), 'untouched\n');
		assert.match(await gitDiff(root, '[日本語].txt', false), /\+first/);
		await assert.rejects(gitStage(root, '*', false), /no longer exists/);
		await gitStage(root, '[日本語].txt', false);
		await writeFile(join(root, '[日本語].txt'), 'second\n');
		await gitStage(root, '[日本語].txt', true);
		assert.equal(await readFile(join(root, '[日本語].txt'), 'utf8'), 'second\n');
		await gitStage(root, '[日本語].txt', false);
		await gitCommit(root, 'Initial');
		assert.equal(git('ls-files', '-z'), '[日本語].txt\0');
		await writeFile(join(root, '[日本語].txt'), 'third\n');
		await gitStage(root, '[日本語].txt', false);
		await writeFile(join(root, '[日本語].txt'), 'fourth\n');
		assert.match(await gitDiff(root, '[日本語].txt', true), /\+third/);
		assert.match(await gitDiff(root, '[日本語].txt', false), /\+fourth/);
		await gitStage(root, '[日本語].txt', true);
		assert.equal(await readFile(join(root, '[日本語].txt'), 'utf8'), 'fourth\n');
		await gitStage(root, '[日本語].txt', false);
		await gitCommit(root, 'Update');
		await rename(join(root, '[日本語].txt'), join(root, 'renamed.txt'));
		git('add', '-A', '--', '[日本語].txt', 'renamed.txt');
		const status = await gitStatus(join(root, 'nested'));
		assert.equal(
			status.changes.find((change) => change.path === 'renamed.txt')?.original,
			'[日本語].txt'
		);
		await gitStage(root, 'renamed.txt', true);
		assert.equal(await readFile(join(root, 'renamed.txt'), 'utf8'), 'fourth\n');
		await assert.rejects(gitCommit(root, ''), /Enter a commit message/);
		await assert.rejects(gitCommit(root, 'Nothing staged'), /Stage changes/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('a staged copy previews and unstages only the destination', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-'));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const git = (...args: string[]): string =>
		execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgsign=false',
				...args
			],
			{ cwd: root, encoding: 'utf8', windowsHide: true }
		);
	git('init', '-q', '-b', 'main');
	git('config', 'status.renames', 'copies');
	const original = 'one\ntwo\nthree\n';
	await writeFile(join(root, 'source.txt'), original);
	git('add', 'source.txt');
	git('commit', '-qm', 'initial');
	await writeFile(join(root, 'source.txt'), original + 'independent\n');
	await writeFile(join(root, 'copy.txt'), original);
	git('add', '-A');
	const status = await gitStatus(root);
	assert.equal(status.changes.find((change) => change.path === 'copy.txt')?.status, 'C');
	const diff = await gitDiff(root, 'copy.txt', true, status);
	assert.match(diff, /\+one/);
	assert.doesNotMatch(diff, /independent/);
	await gitStage(root, 'copy.txt', true);
	assert.equal(git('diff', '--cached', '--name-only'), 'source.txt\n');
	assert.equal(git('show', ':source.txt'), original + 'independent\n');
});

for (const recreateSource of [false, true]) {
	test(`staging edits after a staged rename ${recreateSource ? 'leaves a recreated source untracked' : 'does not require the removed source'}`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'nido-stage-renamed-'));
		const git = (...args: string[]): string =>
			execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
		try {
			git('init', '-q');
			git('config', 'user.name', 'Nido Test');
			git('config', 'user.email', 'nido-test@example.invalid');
			git('config', 'commit.gpgsign', 'false');
			await writeFile(join(root, 'before.txt'), 'first\nsecond\nthird\nfourth\n');
			git('add', '--', 'before.txt');
			git('commit', '-qm', 'Initial');
			git('mv', '--', 'before.txt', 'after.txt');
			await writeFile(join(root, 'after.txt'), 'first\nsecond\nthird\nfourth\nfifth\n');
			if (recreateSource) await writeFile(join(root, 'before.txt'), 'unrelated new file\n');
			const status = await gitStatus(root);
			assert.equal(status.changes.find((change) => change.staged)?.original, 'before.txt');
			await gitStage(root, 'after.txt', false);
			assert.equal(git('show', ':after.txt'), 'first\nsecond\nthird\nfourth\nfifth\n');
			assert.equal(git('ls-files', '-z'), 'after.txt\0');
			assert.equal(
				status.changes.find((change) => change.path === 'after.txt' && !change.staged)
					?.original,
				undefined
			);
			if (recreateSource) {
				assert.equal(
					await readFile(join(root, 'before.txt'), 'utf8'),
					'unrelated new file\n'
				);
				assert.ok(
					(await gitStatus(root)).changes.some(
						(change) =>
							change.path === 'before.txt' && change.status === '?' && !change.staged
					)
				);
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('unified diffs keep sparse additions and deletions in context order', () => {
	const context = ' same\n'.repeat(1000);
	const rows = splitDiff(
		'@@ -1,3001 +1,3001 @@\n' + context + '-removed\n' + context + '+added\n' + context
	);
	const lines = diffViewRows(rows, 'unified');
	assert.equal(lines.length, 3002);
	assert.deepEqual(
		lines.flatMap((entry, index) =>
			entry.kind === 'line' && entry.side !== 'both'
				? [[index, entry.side, entry.line.text]]
				: []
		),
		[
			[1000, 'before', 'removed'],
			[2001, 'after', 'added']
		]
	);
});

test('large inline diff blocks render every deletion before the additions', () => {
	const count = 75_000;
	const diff = '@@ -1,75000 +1,75000 @@\n' + '-old\n'.repeat(count) + '+new\n'.repeat(count);
	const lines = diffViewRows(splitDiff(diff), 'unified');
	assert.equal(lines.length, count * 2);
	assert.deepEqual(lines[count - 1], {
		kind: 'line',
		index: count - 1,
		side: 'before',
		line: { number: count, text: 'old', changed: true },
		before: count
	});
	assert.deepEqual(lines[count], {
		kind: 'line',
		index: 0,
		side: 'after',
		line: { number: 1, text: 'new', changed: true },
		after: 1
	});
});

test('diff emphasis keeps supplementary Unicode characters in one span', () => {
	for (const pairs of [
		['😀', '😁'], // same high surrogate
		[String.fromCodePoint(0x1f600), String.fromCodePoint(0x1fa00)] // same low surrogate
	]) {
		const [before, after] = pairs.map((text) => 'prefix ' + text + ' suffix');
		assert.deepEqual(changedRange(before, after), { before: [7, 9], after: [7, 9] });
	}
});

test('an unresolved conflict is one unstaged change that cannot be unstaged away', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-conflict-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'main');
		git('config', 'core.autocrlf', 'false');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		await writeFile(join(root, 'notes.txt'), 'base\n');
		git('add', 'notes.txt');
		git('commit', '-qm', 'Base');
		git('switch', '-qc', 'other');
		await writeFile(join(root, 'notes.txt'), 'theirs\n');
		git('commit', '-qam', 'Theirs');
		git('switch', '-q', 'main');
		await writeFile(join(root, 'notes.txt'), 'ours\n');
		git('commit', '-qam', 'Ours');
		assert.throws(() => git('merge', '-q', 'other'));
		const unmerged = git('ls-files', '-u');
		assert.equal(unmerged.split('\n').length, 3);

		// Git reports UU, one letter per side of the merge, not a staged and an unstaged change.
		const status = await gitStatus(root);
		assert.deepEqual(status.changes, [{ path: 'notes.txt', status: 'U', staged: false }]);
		// The preview compares HEAD to the working file and exposes numbered, highlighted rows.
		const rows = splitDiff(await gitDiff(root, 'notes.txt', false, status));
		assert.deepEqual(rows.find((row) => row.before)?.before, {
			number: 1,
			text: 'ours'
		});
		assert.deepEqual(rows.find((row) => row.after)?.after, {
			number: 1,
			text: '<<<<<<< HEAD',
			changed: true
		});
		// An unstage would run `git reset`, dropping the conflict while its markers remain.
		await assert.rejects(gitStage(root, 'notes.txt', true), /no longer exists/);
		assert.equal(git('ls-files', '-u'), unmerged);
		assert.match(await readFile(join(root, 'notes.txt'), 'utf8'), /^<<<<<<< /);

		// Staging the edited file still marks the conflict resolved.
		await writeFile(join(root, 'notes.txt'), 'resolved\n');
		assert.deepEqual(splitDiff(await gitDiff(root, 'notes.txt', false, status))[0], {
			before: { number: 1, text: 'ours', changed: true },
			after: { number: 1, text: 'resolved', changed: true },
			hunk: { before: 1, after: 1, context: '' }
		});
		await gitStage(root, 'notes.txt', false);
		assert.equal(git('ls-files', '-u'), '');
		assert.deepEqual((await gitStatus(root)).changes, [
			{ path: 'notes.txt', original: undefined, status: 'M', staged: true }
		]);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('a merge resolved to HEAD’s content commits with both parents', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-merge-ours-'));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
	try {
		git('init', '-q', '-b', 'main');
		git('config', 'core.autocrlf', 'false');
		git('config', 'user.name', 'Nido Test');
		git('config', 'user.email', 'test@example.invalid');
		git('config', 'commit.gpgsign', 'false');
		await writeFile(join(root, 'notes.txt'), 'base\n');
		git('add', 'notes.txt');
		git('commit', '-qm', 'Base');
		git('switch', '-qc', 'other');
		await writeFile(join(root, 'notes.txt'), 'theirs\n');
		git('commit', '-qam', 'Theirs');
		const theirs = git('rev-parse', 'HEAD');
		git('switch', '-q', 'main');
		await writeFile(join(root, 'notes.txt'), 'ours\n');
		git('commit', '-qam', 'Ours');
		const ours = git('rev-parse', 'HEAD');
		// Without a merge, an empty commit is still refused.
		await assert.rejects(gitCommit(root, 'Nothing'), /Stage changes before committing/);
		assert.equal((await gitStatus(root)).merging, undefined);

		assert.throws(() => git('merge', '-q', 'other'));
		assert.equal((await gitStatus(root)).merging, true);
		// Git refuses the commit while the conflict is unresolved.
		await assert.rejects(gitCommit(root, 'Merge other'), /unmerged|conflict/i);

		// Keeping the current branch's side stages nothing that differs from HEAD.
		await writeFile(join(root, 'notes.txt'), 'ours\n');
		git('add', 'notes.txt');
		const status = await gitStatus(root);
		assert.deepEqual(status.changes, []);
		assert.equal(status.merging, true);

		await gitCommit(root, 'Merge other');
		assert.equal(git('rev-parse', 'HEAD^1'), ours);
		assert.equal(git('rev-parse', 'HEAD^2'), theirs);
		assert.equal(git('log', '-1', '--format=%s'), 'Merge other');
		assert.equal((await gitStatus(root)).merging, undefined);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
test('diff navigation reaches separate hunks with zero context lines', () => {
	const rows = splitDiff('@@ -1 +1 @@\n-a\n+b\n@@ -20 +20 @@\n-c\n+d\n');
	assert.deepEqual(changeStarts(rows), [0, 1]);
});

test('remote actions preserve full-width spaces in branch and upstream names', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-ref-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]): void => {
		execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'ignore' });
	};
	const branch = 'topic\u3000';
	git('init', '-q', '-b', branch);
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'commit',
		'--allow-empty',
		'-qm',
		'initial'
	);
	git('branch', 'topic');
	assert.equal(await gitCurrentBranch(root), branch);
	git('tag', branch);
	assert.equal(await gitCurrentBranch(root), branch);
	git('remote', 'add', 'origin\u3000', '.');
	assert.equal((await gitRemoteInfo(root))?.remote, 'origin\u3000');
	git('remote', 'remove', 'origin\u3000');
	git('remote', 'add', 'origin', '.');
	git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
	git('branch', '--set-upstream-to', `origin/${branch}`);
	const info = await gitRemoteInfo(root);
	assert.deepEqual(info, { branch, remote: 'origin', upstream: `refs/heads/${branch}` });
	assert.equal((await gitSyncState(root, info))?.upstream, `origin/${branch}`);
});

test('gitSwitch rejects local branches whose name starts with a dash', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-dash-branch-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]): void => {
		execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'ignore' });
	};
	git('init', '-q', '-b', 'main');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'-c',
		'commit.gpgsign=false',
		'commit',
		'--allow-empty',
		'-qm',
		'initial'
	);
	git('update-ref', 'refs/heads/-f', 'HEAD');
	await assert.rejects(gitSwitch(root, 'refs/heads/-f', false), /Invalid branch name/);
});

test('splitDiff keeps changes after a Unicode line separator in the hunk context', () => {
	const rows = splitDiff('@@ -1 +1 @@ function\u2028name\n-old\n+new\n');
	assert.equal(rows[0].after?.text, 'new');
	assert.equal(rows[0].hunk?.context, 'function\u2028name');
});

test('splitDiff strips trailing CR so CRLF hunk headers parse and full-line rewrites avoid inline emphasis', () => {
	const rows = splitDiff('@@ -1,2 +1,2 @@ context\r\n-alpha\r\n+omega\r\n same\r\n');
	assert.equal(rows.length, 2);
	assert.deepEqual(rows[0].hunk, { before: 1, after: 1, context: 'context' });
	assert.equal(rows[0].before?.text, 'alpha');
	assert.equal(rows[0].after?.text, 'omega');
	assert.equal(rows[1].before?.text, 'same');
	assert.equal(changedRange(rows[0].before!.text, rows[0].after!.text), undefined);
});

test('gitPushBranch reports detached HEAD before expectedBranch mismatch', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-detached-push-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]): void => {
		execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'ignore' });
	};
	git('init', '-q', '-b', 'main');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'-c',
		'commit.gpgsign=false',
		'commit',
		'--allow-empty',
		'-qm',
		'initial'
	);
	git('checkout', '--detach', 'HEAD');
	await assert.rejects(
		gitPushBranch(root, 'main', 'abc1234 (detached)'),
		/Check out a branch first\./
	);
});

test('gitFileCommitDiff and gitFileShow resolve renamed files from deleted nested dirs under a linked repo root', async (context) => {
	const parent = await mkdtemp(join(tmpdir(), 'nido-git-canonical-'));
	context.after(() => rm(parent, { recursive: true, force: true }));
	const realRoot = join(parent, 'real-repo');
	const linkedRoot = join(parent, 'linked-repo');
	await mkdir(join(realRoot, 'old-dir', 'sub'), { recursive: true });
	await symlink(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');

	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: realRoot, windowsHide: true, encoding: 'utf8' }).trim();
	git('init', '-q', '-b', 'main');
	await writeFile(join(realRoot, 'old-dir', 'sub', 'file.ts'), 'export const v = 1;\n');
	git('add', '.');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'-c',
		'commit.gpgsign=false',
		'commit',
		'-qm',
		'initial'
	);
	const firstHash = git('rev-parse', 'HEAD');

	await mkdir(join(realRoot, 'src'), { recursive: true });
	await rename(join(realRoot, 'old-dir', 'sub', 'file.ts'), join(realRoot, 'src', 'file.ts'));
	await rm(join(realRoot, 'old-dir'), { recursive: true, force: true });
	await writeFile(join(realRoot, 'src', 'file.ts'), 'export const v = 2;\n');
	git('add', '-A');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'-c',
		'commit.gpgsign=false',
		'commit',
		'-qm',
		'rename and remove old dir'
	);

	const diff = await gitFileCommitDiff(
		linkedRoot,
		firstHash,
		'src/file.ts',
		false,
		'old-dir/sub/file.ts'
	);
	assert.match(diff, /export const v = 1;/);

	const restored = await gitFileShow(linkedRoot, firstHash, 'src/file.ts', 'old-dir/sub/file.ts');
	assert.equal(restored, 'export const v = 1;\n');
});

test('gitFileCommitDiff and gitFileShow preserve historical path casing after case-only renames', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-git-case-rename-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]): string =>
		execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
	git('init', '-q', '-b', 'main');
	await writeFile(join(root, 'Foo.txt'), 'original\n');
	git('add', 'Foo.txt');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'commit',
		'-qm',
		'create Foo.txt'
	);
	const firstHash = git('rev-parse', 'HEAD');

	git('mv', 'Foo.txt', 'foo.txt');
	await writeFile(join(root, 'foo.txt'), 'renamed\n');
	git('add', 'foo.txt');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'commit',
		'-qm',
		'rename to lowercase'
	);

	const commitDiff = await gitFileCommitDiff(root, firstHash, 'foo.txt', false, 'Foo.txt');
	assert.match(commitDiff, /\+original/);

	const wtDiff = await gitFileCommitDiff(root, firstHash, 'foo.txt', true, 'Foo.txt');
	assert.match(wtDiff, /-original/);
	assert.match(wtDiff, /\+renamed/);

	const restored = await gitFileShow(root, firstHash, 'foo.txt', 'Foo.txt');
	assert.equal(restored, 'original\n');
});
