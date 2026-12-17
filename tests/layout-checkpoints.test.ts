import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LayoutCheckpoints } from '../src/main/workspace/layoutCheckpoints';
import { WorkspaceCheckpoints } from '../src/main/workspace/workspaceCheckpoints';
import { readLayout, writeLayout } from '../src/main/workspace/persistence';
import type { WorkspaceRegistry } from '../src/main/workspace/workspaceRegistry';
import type { AppState } from '../src/main/ipc/handlers';
import type { SavedWorkspace } from '../src/shared/types';
import type { GitHubTabLayout } from '../src/shared/github';

test('the final layout keeps the window as it was when quitting began', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-layout-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const bounds = { width: 1000, height: 700 };
	let maximized = false;
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => ({ ...bounds }),
		isMaximized: () => maximized,
		isDestroyed: () => false
	});
	let finishSnapshot = (): void => {};
	const saved: SavedWorkspace = { root, files: [], current: '' };
	const registry = {
		orderedIds: () => ['a'],
		sessions: new Map(),
		snapshotOf: () =>
			new Promise<SavedWorkspace>((resolve) => {
				finishSnapshot = () => resolve(saved);
			})
	} as unknown as WorkspaceRegistry;
	const state: AppState = {
		order: ['a'],
		active: 'a',
		restoration: undefined,
		prompting: true,
		closing: false
	};
	const path = join(root, 'workspaces.json');
	const checkpoints = new LayoutCheckpoints(window as never, state, registry, path, () => {});
	context.after(() => void window.emit('closed'));
	// The workspace was restored, so the final layout is written.
	checkpoints.start();

	const final = checkpoints.saveFinal();
	await new Promise((resolve) => setImmediate(resolve));
	// The window changes while a slow Neovim snapshot is still being taken.
	bounds.width = 400;
	maximized = true;
	finishSnapshot();
	await final;

	const layout = await readLayout(path);
	assert.deepEqual(layout.window, { width: 1000, height: 700, maximized: false });
	assert.equal(layout.workspaces.length, 1);
});

test('the shutdown checkpoint saves the latest GitHub tab order and selection', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-github-layout-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => ({ width: 1000, height: 700 }),
		isMaximized: () => false
	});
	context.after(() => void window.emit('closed'));
	const issue = {
		kind: 'issue',
		number: 3,
		title: 'Crash on start',
		url: 'https://github.com/octo/nido/issues/3'
	} as const;
	const pr = {
		kind: 'pr',
		number: 7,
		title: 'Add sign-in',
		url: 'https://github.com/octo/nido/pull/7'
	} as const;
	const previous: SavedWorkspace = {
		root,
		current: '',
		files: [],
		githubTabs: { tabs: [issue, pr], selectedUrl: issue.url }
	};
	const registry = {
		orderedIds: () => ['restored'],
		snapshotOf: async (): Promise<SavedWorkspace> => previous
	} as unknown as WorkspaceRegistry;
	const state: AppState = {
		order: ['restored'],
		active: 'restored',
		restoration: undefined,
		prompting: true,
		closing: false
	};
	const path = join(root, 'workspaces.json');
	const checkpoints = new LayoutCheckpoints(window as never, state, registry, path, () => {});
	checkpoints.start([['restored', previous]]);
	assert.deepEqual(state.githubTabs?.get('restored'), previous.githubTabs);
	const latest: GitHubTabLayout = { tabs: [pr], selectedUrl: pr.url };
	state.githubTabs?.set('restored', latest);
	await checkpoints.saveFinal();
	assert.deepEqual((await readLayout(path)).workspaces[0].githubTabs, latest);
	state.githubTabs?.clear();
	await checkpoints.saveFinal();
	assert.equal((await readLayout(path)).workspaces[0].githubTabs, undefined);
	assert.equal(
		JSON.parse(await readFile(`${path}.bak`, 'utf8')).workspaces[0].githubTabs,
		undefined
	);
});

test('a close refreshes the backup even when a background checkpoint already saved the layout', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-layout-backup-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	const bounds = { width: 1000, height: 700 };
	await writeLayout(path, {
		version: 1,
		active: 0,
		window: { ...bounds, maximized: false },
		workspaces: [{ root, current: '', files: [] }]
	});
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => bounds,
		isMaximized: () => false,
		isDestroyed: () => false
	});
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const registry = { orderedIds: () => [], sessions: new Map() } as unknown as WorkspaceRegistry;
	const errors: unknown[] = [];
	context.mock.timers.enable({ apis: ['setInterval'] });
	const checkpoints = new LayoutCheckpoints(window as never, state, registry, path, (error) =>
		errors.push(error)
	);
	context.after(() => void window.emit('closed'));
	checkpoints.start();
	const save = context.mock.method(WorkspaceCheckpoints.prototype, 'save');
	context.mock.timers.tick(5000);

	// Wait for the real timer-triggered write. Polling can race the file replacement on Windows.
	assert.equal(save.mock.callCount(), 1);
	await save.mock.calls[0].result;
	assert.deepEqual(errors, []);
	assert.deepEqual((await readLayout(path)).workspaces, []);
	assert.equal(JSON.parse(await readFile(path + '.bak', 'utf8')).workspaces.length, 1);
	await checkpoints.saveReplacingBackup();
	assert.deepEqual(errors, []);
	assert.deepEqual(JSON.parse(await readFile(path + '.bak', 'utf8')), await readLayout(path));
});

test('closing a draft updates both recovery files while another workspace is blocked', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-layout-blocked-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	const draft: SavedWorkspace = {
		root,
		current: '',
		files: [],
		untitled: [
			{ lines: ['discarded'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }
		]
	};
	const notes = join(root, 'notes.txt');
	const retained: SavedWorkspace = {
		root,
		current: notes,
		files: [{ path: notes, line: 2, column: 0 }]
	};
	await writeLayout(
		path,
		{ version: 1, active: 1, workspaces: [draft, retained] },
		{ replaceBackup: true }
	);
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => ({ width: 1000, height: 700 }),
		isMaximized: () => false,
		isDestroyed: () => false
	});
	const registry = {
		orderedIds: () => ['blocked'],
		sessions: new Map([['blocked', { client: { request: async () => ({ blocking: true }) } }]]),
		describe: () => ({ root }),
		snapshotOf: () => assert.fail('A blocked session cannot take a new snapshot.')
	} as unknown as WorkspaceRegistry;
	const state: AppState = {
		order: ['blocked'],
		active: 'blocked',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const errors: unknown[] = [];
	const checkpoints = new LayoutCheckpoints(window as never, state, registry, path, (error) =>
		errors.push(error)
	);
	context.after(() => void window.emit('closed'));
	// The draft is closed before the first periodic checkpoint has run.
	checkpoints.start([
		['closed', draft],
		['blocked', retained]
	]);

	await checkpoints.saveReplacingBackup();

	assert.deepEqual(errors, []);
	const saved = await readLayout(path);
	assert.deepEqual(saved.workspaces, [retained]);
	assert.deepEqual(JSON.parse(await readFile(path + '.bak', 'utf8')), saved);
});

/** A window that stays open, and checkpoints for `registry` saving to a new temporary folder. */
async function blockedCheckpoints(
	context: { after: (fn: () => unknown) => void },
	registry: WorkspaceRegistry,
	state: Partial<AppState> = {}
): Promise<{ root: string; path: string; checkpoints: LayoutCheckpoints; errors: unknown[] }> {
	const root = await mkdtemp(join(tmpdir(), 'nido-layout-blocked-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	await writeLayout(path, { version: 1, active: 0, workspaces: [] }, { replaceBackup: true });
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => ({ width: 1000, height: 700 }),
		isMaximized: () => false,
		isDestroyed: () => false
	});
	const errors: unknown[] = [];
	const checkpoints = new LayoutCheckpoints(
		window as never,
		{
			order: registry.orderedIds(),
			active: registry.orderedIds()[0] ?? '',
			restoration: undefined,
			prompting: false,
			closing: false,
			...state
		},
		registry,
		path,
		(error) => errors.push(error)
	);
	context.after(() => void window.emit('closed'));
	return { root, path, checkpoints, errors };
}

test('a background checkpoint saves other drafts while a workspace is blocked', async (context) => {
	const registry = {
		orderedIds: () => ['blocked', 'editing'],
		sessions: new Map([
			['blocked', { client: { request: async () => ({ blocking: true }) } }],
			['editing', { client: { request: async () => ({ blocking: false }) } }]
		]),
		snapshotOf: async (id: string) => {
			assert.equal(id, 'editing');
			return draft;
		}
	} as unknown as WorkspaceRegistry;
	context.mock.timers.enable({ apis: ['setInterval'] });
	const { root, path, checkpoints, errors } = await blockedCheckpoints(context, registry, {
		active: 'editing'
	});
	const previous: SavedWorkspace = {
		root,
		current: '',
		files: [],
		untitled: [{ lines: ['previous'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }]
	};
	const draft: SavedWorkspace = {
		...previous,
		untitled: [{ lines: ['latest'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }]
	};
	checkpoints.start([['blocked', previous]]);
	context.mock.timers.tick(5000);
	const deadline = Date.now() + 10000;
	let saved = await readLayout(path);
	while (!saved.workspaces.length && Date.now() < deadline) {
		await delay(10);
		saved = await readLayout(path);
	}
	assert.deepEqual(errors, []);
	assert.deepEqual(saved.workspaces, [previous, draft]);
});

test('a background checkpoint skips a workspace at a reply prompt with blocking false', async (context) => {
	const registry = {
		orderedIds: () => ['prompting', 'editing'],
		sessions: new Map([
			['prompting', { client: { request: async () => ({ mode: 'r?', blocking: false }) } }],
			['editing', { client: { request: async () => ({ mode: 'n', blocking: false }) } }]
		]),
		snapshotOf: async (id: string) => {
			assert.equal(id, 'editing');
			return draft;
		}
	} as unknown as WorkspaceRegistry;
	const { root, path, checkpoints, errors } = await blockedCheckpoints(context, registry, {
		active: 'editing'
	});
	const previous: SavedWorkspace = {
		root,
		current: '',
		files: [],
		untitled: [{ lines: ['previous'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }]
	};
	const draft: SavedWorkspace = {
		...previous,
		untitled: [{ lines: ['latest'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }]
	};
	checkpoints.start([['prompting', previous]]);

	await checkpoints.saveReplacingBackup();

	assert.deepEqual(errors, []);
	assert.deepEqual((await readLayout(path)).workspaces, [previous, draft]);
});

test('a close keeps the tab of a blocked workspace that was never checkpointed', async (context) => {
	const registry = {
		orderedIds: () => ['blocked'],
		sessions: new Map([['blocked', { client: { request: async () => ({ blocking: true }) } }]]),
		describe: () => ({ root: '/work', kind: 'terminal', terminalId: 'shell' }),
		snapshotOf: () => assert.fail('A blocked session cannot take a new snapshot.')
	} as unknown as WorkspaceRegistry;
	const { path, checkpoints, errors } = await blockedCheckpoints(context, registry);
	checkpoints.start();

	await checkpoints.saveReplacingBackup();

	assert.deepEqual(errors, []);
	const saved = await readLayout(path);
	assert.deepEqual(saved.workspaces, [
		{ root: '/work', kind: 'terminal', terminal: true, files: [], current: '' }
	]);
	assert.deepEqual(JSON.parse(await readFile(path + '.bak', 'utf8')), saved);
});

test('a close leaves out the drafts of a blocked workspace once history is off', async (context) => {
	const registry = {
		orderedIds: () => ['blocked'],
		sessions: new Map([['blocked', { client: { request: async () => ({ blocking: true }) } }]]),
		snapshotOf: () => assert.fail('A blocked session cannot take a new snapshot.')
	} as unknown as WorkspaceRegistry;
	const { root, path, checkpoints } = await blockedCheckpoints(context, registry, {
		historyEnabled: false
	});
	checkpoints.start([
		[
			'blocked',
			{
				root,
				current: '',
				files: [],
				untitled: [
					{ lines: ['draft'], endOfLine: true, fileformat: 'unix', line: 1, column: 0 }
				],
				currentUntitled: 0
			}
		]
	]);

	await checkpoints.saveReplacingBackup();

	const saved = await readLayout(path);
	assert.deepEqual(saved.workspaces, [{ root, current: '', files: [] }]);
	assert.deepEqual(JSON.parse(await readFile(path + '.bak', 'utf8')), saved);
});

test('a write replaces the backup only for a close requested before its snapshot', async (context) => {
	const pending: ((saved: SavedWorkspace) => void)[] = [];
	const registry = {
		orderedIds: () => ['a'],
		sessions: new Map(),
		snapshotOf: () => new Promise<SavedWorkspace>((resolve) => pending.push(resolve))
	} as unknown as WorkspaceRegistry;
	context.mock.timers.enable({ apis: ['setInterval'] });
	const { root, path, checkpoints, errors } = await blockedCheckpoints(context, registry);
	const backup = await readFile(path + '.bak', 'utf8');
	checkpoints.start();
	const next = async (): Promise<(saved: SavedWorkspace) => void> => {
		const deadline = Date.now() + 10000;
		while (!pending.length && Date.now() < deadline) {
			await delay(10);
		}
		return pending.shift()!;
	};

	// A background checkpoint takes its snapshot; a close arrives before it is written.
	context.mock.timers.tick(5000);
	const before = await next();
	const closing = checkpoints.saveReplacingBackup();
	before({ root, current: '', files: [{ path: join(root, 'before.txt'), line: 1, column: 0 }] });
	const after = await next();
	// The snapshot taken before the close reached only the main file.
	assert.equal(await readFile(path + '.bak', 'utf8'), backup);
	after({ root, current: '', files: [] });
	await closing;

	assert.deepEqual(errors, []);
	const saved = await readLayout(path);
	assert.deepEqual(saved.workspaces, [{ root, current: '', files: [] }]);
	assert.deepEqual(JSON.parse(await readFile(path + '.bak', 'utf8')), saved);
});

test('quitting before any workspace was restored keeps the saved layout and its backup', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-layout-early-quit-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	const saved = {
		version: 1 as const,
		active: 0,
		window: { width: 1000, height: 700, maximized: false },
		workspaces: [
			{
				root,
				current: join(root, 'notes.md'),
				files: [{ path: join(root, 'notes.md'), line: 3, column: 0 }],
				untitled: [
					{
						id: '00000000-0000-4000-8000-000000000000:2',
						index: 2,
						lines: ['unsaved draft'],
						endOfLine: true,
						fileformat: 'unix' as const,
						line: 1,
						column: 0
					}
				]
			}
		]
	};
	await writeLayout(path, saved, { replaceBackup: true });
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => ({ width: 1000, height: 700 }),
		isMaximized: () => false,
		isDestroyed: () => false
	});
	// After a crash restart, the renderer has not asked for the restoration yet.
	const registry = {
		orderedIds: () => [],
		sessions: new Map(),
		snapshotOf: () => assert.fail('No workspace is open to snapshot.')
	} as unknown as WorkspaceRegistry;
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: true,
		closing: false
	};
	const checkpoints = new LayoutCheckpoints(window as never, state, registry, path, () => {});
	context.after(() => void window.emit('closed'));

	await checkpoints.saveFinal();

	assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);
	assert.deepEqual(JSON.parse(await readFile(path + '.bak', 'utf8')), saved);
});

test('reset pauses background checkpoints until start is called again', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-layout-reset-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	const saved = {
		version: 1 as const,
		active: 0,
		window: { width: 1000, height: 700, maximized: false },
		workspaces: [{ root, current: '', files: [] }]
	};
	await writeLayout(path, saved, { replaceBackup: true });
	const window = Object.assign(new EventEmitter(), {
		getNormalBounds: () => ({ width: 1000, height: 700 }),
		isMaximized: () => false,
		isDestroyed: () => false
	});
	const registry = { orderedIds: () => [], sessions: new Map() } as unknown as WorkspaceRegistry;
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	context.mock.timers.enable({ apis: ['setInterval'] });
	const checkpoints = new LayoutCheckpoints(window as never, state, registry, path, () => {});
	context.after(() => void window.emit('closed'));
	checkpoints.start();
	checkpoints.reset();
	const save = context.mock.method(WorkspaceCheckpoints.prototype, 'save');
	context.mock.timers.tick(5000);
	await save.mock.calls[0].result;

	assert.deepEqual(await readLayout(path), saved);
	checkpoints.start();
	context.mock.timers.tick(5000);
	await save.mock.calls[1].result;
	assert.deepEqual((await readLayout(path)).workspaces, []);
});

test('a checkpoint skips instead of reporting an error when a sleeping workspace closes mid-snapshot', async (context) => {
	let sleepingKnown = true;
	let releaseMode!: () => void;
	const modeWait = new Promise<{ mode: string; blocking: boolean }>((resolve) => {
		releaseMode = () => resolve({ mode: 'n', blocking: false });
	});
	const runningSession = {
		running: true,
		workspace: { id: 'running' },
		client: { request: () => modeWait }
	};
	const registry = {
		orderedIds: () => ['running', 'sleeping'],
		sessions: new Map([['running', runningSession]]),
		known: (id: string) => id === 'running' || (id === 'sleeping' && sleepingKnown),
		snapshotOf: async (id: string) => {
			if (id === 'sleeping' && !sleepingKnown) {
				throw new Error('Workspace is no longer running.');
			}
			return { root: '/tmp/' + id, current: '', files: [] };
		}
	} as unknown as WorkspaceRegistry;
	const { checkpoints, errors } = await blockedCheckpoints(context, registry, {
		active: 'running'
	});
	const pending = checkpoints.saveReplacingBackup();
	await delay(10);
	sleepingKnown = false;
	releaseMode();
	await pending;
	assert.deepEqual(errors, []);
});
