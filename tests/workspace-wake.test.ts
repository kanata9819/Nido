import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire, Module } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Session } from '../src/main/session/session';
import type { AppState } from '../src/main/ipc/handlers';
import type { WorkspaceContext } from '../src/main/workspace/workspaceContext';
import { WorkspaceStartup } from '../src/main/workspace/workspaceStartup';
import type { LanguagePackConfiguration } from '../src/shared/languagePacks';
import type { NidoEvent, Workspace } from '../src/shared/types';

const testRequire = createRequire(__filename);
const electronPath = testRequire.resolve('electron');
const electron = new Module(electronPath);
let userData: string;
// Message boxes answer with `dialogResponse` and are counted.
let dialogResponse = 0;
let dialogs = 0;
electron.exports = {
	app: { getPath: () => userData },
	dialog: {
		showMessageBox: async () => {
			dialogs++;
			return { response: dialogResponse };
		}
	}
};
electron.loaded = true;
testRequire.cache[electronPath] = electron;

function gate(): { promise: Promise<void>; release: () => void } {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

test('closing before restore handles a damaged layout', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-damaged-startup-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	await writeFile(path, '{');
	await writeFile(`${path}.bak`, '{');
	const window = new EventEmitter();
	new WorkspaceStartup({ window } as unknown as WorkspaceContext, path);
	window.emit('closed');
	// Node's test runner reports an unhandled rejection from cleanup of the failed read.
	await new Promise((resolve) => setTimeout(resolve, 50));
});

test('closing before restore stops the other sessions even when one stop fails', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-stop-unclaimed-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'workspaces.json');
	const first = join(root, 'first');
	const second = join(root, 'second');
	await writeFile(
		path,
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [first, second].map((root) => ({
				root,
				terminal: true,
				files: [],
				current: ''
			}))
		})
	);
	const window = new EventEmitter();
	const stopped = gate();
	const stopFirst = context.mock.fn(async () => {
		throw new Error('Could not stop the first test session');
	});
	new WorkspaceStartup(
		{
			window,
			registry: { sessionSend: () => {} },
			startSession: async (path: string) => ({
				stop: path === first ? stopFirst : async () => stopped.release()
			})
		} as unknown as WorkspaceContext,
		path
	);
	window.emit('closed');
	await stopped.promise;
	assert.equal(stopFirst.mock.callCount(), 1);
});

test('prepareToQuit stops unclaimed prestarted sessions before the window closes', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-quit-prestart-'));
	userData = root;
	const project = join(root, 'project');
	await mkdir(project);
	await writeFile(
		join(root, 'workspaces.json'),
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [{ root: project, terminal: true, files: [], current: '' }]
		})
	);
	const { Session } = await import('../src/main/session/session');
	const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspaceHandlers');
	const sessions = new Map<string, Session>();
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isFocused: () => true,
		isMaximized: () => false,
		getNormalBounds: () => ({ width: 1000, height: 700 })
	});
	const created = gate();
	const releaseStop = gate();
	let stopCalls = 0;
	let stopFinished = false;
	const originalCreate = Session.create;
	Session.create = async () => {
		created.release();
		return {
			workspace: { id: 'prestarted', root: project, name: 'project' },
			stop: async () => {
				stopCalls++;
				await releaseStop.promise;
				stopFinished = true;
			}
		} as unknown as Session;
	};
	const { prepareToQuit } = registerWorkspaceHandlers({
		window,
		sessions,
		state,
		neovimResources: root,
		languagePacks: { load: async () => ({ packs: [], disabled: [], errors: [] }) },
		send: () => {},
		handle: () => {},
		session: () => assert.fail('Unclaimed prestart is not in sessions'),
		text: String,
		shellChoice: () => 'auto',
		captureHistory: async () => {}
	} as never);
	context.after(async () => {
		Session.create = originalCreate;
		releaseStop.release();
		window.emit('closed');
		await rm(root, { recursive: true, force: true });
	});

	await created.promise;
	let quitResolved = false;
	const quitting = prepareToQuit().then((ready) => {
		quitResolved = true;
		return ready;
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(stopCalls, 1);
	assert.equal(quitResolved, false);
	assert.equal(stopFinished, false);

	releaseStop.release();
	assert.equal(await quitting, true);
	assert.equal(stopFinished, true);
	assert.equal(stopCalls, 1);
});

test('an empty startup does not wait for language packs', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-empty-startup-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const startLayout = context.mock.fn();
	const loadLanguagePacks = context.mock.fn(async () => {
		throw new Error('No restored workspace needs language packs.');
	});
	const startup = new WorkspaceStartup(
		{
			window: new EventEmitter(),
			state: { active: '', order: [] },
			registry: { sessions: new Map(), sleeping: new Map(), orderedIds: () => [] },
			layout: { start: startLayout },
			loadLanguagePacks
		} as unknown as WorkspaceContext,
		join(root, 'workspaces.json')
	);

	assert.deepEqual(await startup.restore('auto'), { workspaces: [], active: '', errors: [] });
	assert.equal(loadLanguagePacks.mock.callCount(), 0);
	assert.equal(startLayout.mock.callCount(), 1);
});

interface WakeFixture {
	wake: () => Promise<unknown>;
	setEnabled: (enabled: boolean) => Promise<void>;
	restoring: Promise<void>;
	restore: () => void;
	config: () => LanguagePackConfiguration | undefined;
	sessions: Map<string, Session>;
	current: Session;
	state: AppState;
	sleepingFiles: () => string[];
	sent: NidoEvent[];
	stopped: () => boolean;
	onReload: (action: () => Promise<void>) => void;
}

async function fixture(context: TestContext): Promise<WakeFixture> {
	const root = await mkdtemp(join(tmpdir(), 'nido-wake-packs-'));
	userData = root;
	const { Session } = await import('../src/main/session/session');
	const { LanguagePacks } = await import('../src/main/languagePacks/languagePacks');
	const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspaceHandlers');
	const { registerLanguagePackHandlers } = await import('../src/main/ipc/languagePackHandlers');
	const resources = join(root, 'resources');
	const bundled = join(resources, 'nido/language-packs');
	await mkdir(bundled, { recursive: true });
	await writeFile(
		join(bundled, 'sample.json'),
		JSON.stringify({
			schemaVersion: 1,
			id: 'sample',
			version: '1.0.0',
			title: 'Sample',
			description: 'Test pack',
			filetypes: ['sample'],
			serverName: 'sample_ls',
			command: ['sample-language-server']
		})
	);
	const packs = new LanguagePacks(resources, root);
	const workspace = { id: 'background', root, name: 'Background' };
	const snapshot = {
		root,
		files: [{ path: join(root, 'file.txt'), line: 1, column: 0 }],
		current: ''
	};
	const previous = {
		workspace,
		canSleep: async () => true,
		sleepBlockers: async () => [],
		snapshot: async () => snapshot,
		stop: async () => {}
	} as unknown as Session;
	const sessions = new Map([['background', previous]]);
	const state: AppState = {
		order: ['background'],
		active: 'selected',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const window = Object.assign(new EventEmitter(), { isDestroyed: () => false });
	const sent: NidoEvent[] = [];
	const handle = (name: string, action: (...args: unknown[]) => unknown): void => {
		handlers.set(name, action);
	};
	const { sleepingFiles } = registerWorkspaceHandlers({
		window,
		sessions,
		state,
		neovimResources: resources,
		languagePacks: packs,
		send: (event: NidoEvent) => sent.push(event),
		handle,
		session: (id: unknown) => {
			const session = sessions.get(String(id));
			assert.ok(session);
			return session;
		},
		text: String,
		shellChoice: () => 'auto',
		captureHistory: async () => {}
	} as never);
	registerLanguagePackHandlers({
		window,
		sessions,
		state,
		send: (event: NidoEvent) => sent.push(event),
		handle,
		languagePacks: packs
	} as never);
	const restoring = gate();
	const restored = gate();
	let config: LanguagePackConfiguration | undefined;
	let stopped = false;
	let reload: () => Promise<void> = async () => {};
	const current = {
		workspace,
		restore: async () => {
			restoring.release();
			await restored.promise;
			return [];
		},
		reloadLanguagePacks: async (value: LanguagePackConfiguration) => {
			config = value;
			await reload();
		},
		stop: async () => {
			stopped = true;
		}
	} as unknown as Session;
	const create = Session.create;
	Session.create = async (_root, emit, _resources, value) => {
		config = value;
		emit({
			type: 'state',
			id: workspace.id,
			state: { buffers: [], current: 0, mode: 'n', line: 1, column: 1, filetype: '' }
		});
		return current;
	};
	context.after(async () => {
		Session.create = create;
		restored.release();
		window.emit('closed');
		await rm(root, { recursive: true, force: true });
	});
	assert.equal(await handlers.get('sleep')!('background'), true);
	return {
		wake: () => handlers.get('wake')!('background') as Promise<unknown>,
		setEnabled: (enabled: boolean) =>
			handlers.get('setLanguagePackEnabled')!('sample', enabled) as Promise<void>,
		restoring: restoring.promise,
		restore: restored.release,
		config: () => config,
		sessions,
		current,
		state,
		sleepingFiles,
		sent,
		stopped: () => stopped,
		onReload: (action: () => Promise<void>) => {
			reload = action;
		}
	};
}

test('pack updates still reach a session whose final wake reload is pending', async (context) => {
	const check = await fixture(context);
	const reloading = gate();
	const finished = gate();
	context.after(finished.release);
	let first = true;
	check.onReload(async () => {
		if (first) {
			first = false;
			reloading.release();
			await finished.promise;
		}
	});
	const waking = check.wake();
	await check.restoring;
	check.restore();
	await reloading.promise;
	assert.equal(check.sessions.get('background'), check.current);
	assert.deepEqual(check.sent, [], 'Startup events must stay buffered until settings are ready.');
	await check.setEnabled(false);
	finished.release();
	await waking;
	assert.deepEqual(check.config()!.disabled, ['sample']);
});

test('a failed final pack reload keeps the workspace asleep and permits retry', async (context) => {
	const check = await fixture(context);
	check.onReload(async () => {
		throw new Error('Pack reload failed');
	});
	check.restore();
	await assert.rejects(check.wake(), /Pack reload failed/);
	assert.equal(check.sessions.has('background'), false);
	assert.equal(check.stopped(), true);
	assert.equal(check.sleepingFiles().length, 1);
	assert.deepEqual(check.sent, []);
	check.onReload(async () => {});
	await check.wake();
	assert.equal(check.sessions.get('background'), check.current);
	assert.deepEqual(check.sleepingFiles(), []);
});

test('closing during the final pack reload cancels the wake without releasing startup events', async (context) => {
	const check = await fixture(context);
	check.onReload(async () => {
		check.state.closing = true;
	});
	check.restore();
	await assert.rejects(check.wake(), /The window is closing/);
	assert.equal(check.sessions.has('background'), false);
	assert.equal(check.stopped(), true);
	assert.equal(check.sleepingFiles().length, 1);
	assert.deepEqual(check.sent, []);
});

test('prepareToQuit waits for an in-flight wake transition and avoids querying the cancelled session', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-quit-wake-race-'));
	userData = root;
	const { Session } = await import('../src/main/session/session');
	const { LanguagePacks } = await import('../src/main/languagePacks/languagePacks');
	const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspaceHandlers');
	const resources = join(root, 'resources');
	await mkdir(join(resources, 'nido/language-packs'), { recursive: true });
	const packs = new LanguagePacks(resources, root);
	const workspace = { id: 'background', root, name: 'Background' };
	const snapshot = {
		root,
		files: [{ path: join(root, 'file.txt'), line: 1, column: 0 }],
		current: ''
	};
	const previous = {
		workspace,
		canSleep: async () => true,
		sleepBlockers: async () => [],
		snapshot: async () => snapshot,
		stop: async () => {}
	} as unknown as Session;
	const sessions = new Map([['background', previous]]);
	const state: AppState = {
		order: [],
		active: 'selected',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isFocused: () => true,
		isMaximized: () => false,
		getNormalBounds: () => ({ width: 1000, height: 700 })
	});
	const reloading = gate();
	const finishReload = gate();
	let stopped = false;
	const wakeSession = {
		workspace,
		restore: async () => [],
		reloadLanguagePacks: async () => {
			reloading.release();
			await finishReload.promise;
		},
		modified: async () => {
			if (stopped) {
				throw new Error('Neovim session is closed.');
			}
			return false;
		},
		stop: async () => {
			stopped = true;
		}
	} as unknown as Session;
	const create = Session.create;
	Session.create = async () => wakeSession;
	const { prepareToQuit } = registerWorkspaceHandlers({
		window,
		sessions,
		state,
		neovimResources: resources,
		languagePacks: packs,
		send: () => {},
		handle: (name: string, action: (...args: unknown[]) => unknown) =>
			handlers.set(name, action),
		session: (id: unknown) => {
			const s = sessions.get(String(id));
			assert.ok(s);
			return s;
		},
		text: String,
		shellChoice: () => 'auto',
		captureHistory: async () => {}
	} as never);
	context.after(async () => {
		Session.create = create;
		finishReload.release();
		window.emit('closed');
		await rm(root, { recursive: true, force: true });
	});

	assert.equal(await handlers.get('sleep')!('background'), true);
	const waking = handlers.get('wake')!('background') as Promise<unknown>;
	await reloading.promise;

	// While wake is mid-reload, orderedIds() must not duplicate the id even though it is in
	// sessions before sleeping is cleared.
	const restoring = (await handlers.get('restore')!()) as Awaited<
		NonNullable<AppState['restoration']>
	>;
	assert.deepEqual(
		restoring.workspaces.map(({ id }) => id),
		['background']
	);

	const quitting = prepareToQuit();
	finishReload.release();
	await assert.rejects(waking, /The window is closing/);
	assert.equal(await quitting, true);
	assert.equal(stopped, true);
});

for (const enabled of [false, true]) {
	test(`waking applies a language pack ${enabled ? 'enabled' : 'disabled'} while restoring`, async (context) => {
		const check = await fixture(context);
		await check.setEnabled(!enabled);
		const waking = check.wake();
		await check.restoring;
		assert.equal(check.sessions.has('background'), false);
		await check.setEnabled(enabled);
		check.restore();
		await waking;
		assert.equal(check.config()!.disabled.includes('sample'), !enabled);
		assert.equal(check.sessions.get('background'), check.current);
		assert.deepEqual(check.sleepingFiles(), []);
	});
}

async function restorationFixture(context: TestContext): Promise<{
	restore: () => NonNullable<AppState['restoration']>;
	create: () => Promise<Workspace>;
	layout: (ids: string[], active: string) => void;
	sleep: (id: string) => Promise<boolean>;
	close: (id: string) => Promise<boolean>;
	created: () => number;
	onRestore: (action: () => Promise<string[]>) => void;
}> {
	const root = await mkdtemp(join(tmpdir(), 'nido-renderer-restore-'));
	userData = root;
	await writeFile(
		join(root, 'workspaces.json'),
		JSON.stringify({ version: 1, workspaces: [{ root, files: [], current: '' }], active: 0 })
	);
	const { Session } = await import('../src/main/session/session');
	const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspaceHandlers');
	const sessions = new Map<string, Session>();
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isFocused: () => true,
		isMaximized: () => false,
		getNormalBounds: () => ({ width: 1000, height: 700 })
	});
	let created = 0;
	let restore = async (): Promise<string[]> => [];
	const create = Session.create;
	Session.create = async () => {
		const workspace = { id: `workspace-${++created}`, root, name: `Workspace ${created}` };
		return {
			workspace,
			running: true,
			restore: () => restore(),
			reloadLanguagePacks: async () => {},
			setFocus: () => {},
			modified: async () => false,
			canSleep: async () => true,
			sleepBlockers: async () => [],
			snapshot: async () => ({ root, files: [], current: '' }),
			client: { request: async () => ({ blocking: false }) },
			stop: async () => {}
		} as unknown as Session;
	};
	registerWorkspaceHandlers({
		window,
		sessions,
		state,
		neovimResources: root,
		languagePacks: { load: async () => ({}) },
		send: () => {},
		handle: (name: string, action: (...args: unknown[]) => unknown) =>
			handlers.set(name, action),
		session: (id: unknown) => {
			const current = sessions.get(String(id));
			assert.ok(current);
			return current;
		},
		text: String,
		shellChoice: () => 'auto',
		captureHistory: async () => {}
	} as never);
	context.after(async () => {
		Session.create = create;
		window.emit('closed');
		await rm(root, { recursive: true, force: true });
	});
	return {
		restore: () => handlers.get('restore')!() as NonNullable<AppState['restoration']>,
		create: () => handlers.get('create')!(root, 'editor') as Promise<Workspace>,
		layout: (ids, active) => {
			handlers.get('layout')!(ids, active);
		},
		sleep: (id) => handlers.get('sleep')!(id) as Promise<boolean>,
		close: (id) => handlers.get('close')!(id) as Promise<boolean>,
		created: () => created,
		onRestore: (action) => {
			restore = action;
		}
	};
}

test('renderer restoration reflects newly created tabs, their order and the current selection', async (context) => {
	const check = await restorationFixture(context);
	const first = await check.restore();
	const added = await check.create();
	check.layout([added.id, first.active], added.id);
	const current = await check.restore();
	assert.deepEqual(
		current.workspaces.map(({ id }) => id),
		[added.id, first.active]
	);
	assert.equal(current.active, added.id);
	assert.equal(check.created(), 2, 'Reconnecting must reuse the live sessions.');
});

test('renderer restoration reports slept tabs and excludes closed tabs', async (context) => {
	const check = await restorationFixture(context);
	const first = await check.restore();
	const selected = await check.create();
	check.layout([first.active, selected.id], selected.id);
	assert.equal(await check.sleep(first.active), true);
	assert.equal(
		(await check.restore()).workspaces.find(({ id }) => id === first.active)?.sleeping,
		true
	);
	assert.equal(await check.close(first.active), true);
	assert.deepEqual(
		(await check.restore()).workspaces.map(({ id }) => id),
		[selected.id]
	);
	assert.equal(await check.close(selected.id), true);
	assert.deepEqual(await check.restore(), { workspaces: [], active: '', errors: [] });
});

test('concurrent renderer restorations share startup and retain restoration errors', async (context) => {
	const check = await restorationFixture(context);
	const starting = gate();
	const finished = gate();
	context.after(finished.release);
	check.onRestore(async () => {
		starting.release();
		await finished.promise;
		return ['A saved file is unavailable.'];
	});
	const first = check.restore();
	const second = check.restore();
	await starting.promise;
	assert.equal(check.created(), 1);
	finished.release();
	const results = await Promise.all([first, second]);
	assert.deepEqual(results[0], results[1]);
	assert.equal(results[0].workspaces.length, 1);
	assert.deepEqual(results[0].errors, ['A saved file is unavailable.']);
	assert.equal(check.created(), 1);
});

/**
 * Restore two saved workspaces where the second holds an unsaved draft and cannot start until
 * `reachable` is set. Returns the restoration and the handlers to act on it.
 */
async function failedRestoreFixture(context: TestContext): Promise<{
	result: Awaited<NonNullable<AppState['restoration']>>;
	handlers: Map<string, (...args: unknown[]) => unknown>;
	sessions: Map<string, Session>;
	state: AppState;
	restored: unknown[];
	working: string;
	unavailable: string;
	prepareToQuit: () => Promise<boolean>;
	recover: () => void;
	sleepingFiles: () => string[];
	setReachable: () => void;
}> {
	const root = await mkdtemp(join(tmpdir(), 'nido-restore-failure-'));
	userData = root;
	const working = join(root, 'working');
	const unavailable = join(root, 'unavailable');
	await mkdir(working);
	await mkdir(unavailable);
	const draft = {
		id: '00000000-0000-4000-8000-000000000000:1',
		lines: ['an unsaved idea'],
		endOfLine: true,
		fileformat: 'unix',
		line: 1,
		column: 0
	};
	// The unavailable workspace was selected and holds an unsaved draft.
	await writeFile(
		join(root, 'workspaces.json'),
		JSON.stringify({
			version: 1,
			active: 1,
			workspaces: [
				{ root: working, files: [], current: '' },
				{ root: unavailable, files: [], current: '', terminal: true, untitled: [draft] }
			]
		})
	);
	const { Session } = await import('../src/main/session/session');
	const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspaceHandlers');
	const sessions = new Map<string, Session>();
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isFocused: () => true,
		isMaximized: () => false,
		getNormalBounds: () => ({ width: 1000, height: 700 })
	});
	let reachable = false;
	const restored: unknown[] = [];
	const create = Session.create;
	Session.create = async (
		folder: string,
		_emit: unknown,
		_resources: unknown,
		_packs: unknown,
		id?: string
	) => {
		if (folder === unavailable && !reachable) {
			throw new Error('WSL Neovim did not start. Reconnect to this workspace.');
		}
		const workspace = { id: id ?? `workspace-${folder}`, root: folder, name: folder };
		return {
			workspace,
			running: true,
			restore: async (saved: unknown, shell: string) => {
				assert.equal(shell, 'cmd.exe');
				restored.push(saved);
				return [];
			},
			reloadLanguagePacks: async () => {},
			setFocus: () => {},
			modified: async () => false,
			canSleep: async () => true,
			sleepBlockers: async () => [],
			snapshot: async () => ({ root: folder, files: [], current: '' }),
			client: { request: async () => ({ blocking: false }) },
			stop: async () => {}
		} as unknown as Session;
	};
	const { prepareToQuit, recover, sleepingFiles } = registerWorkspaceHandlers({
		window,
		sessions,
		state,
		neovimResources: root,
		languagePacks: { load: async () => ({}) },
		send: () => {},
		handle: (name: string, action: (...args: unknown[]) => unknown) =>
			handlers.set(name, action),
		session: (id: unknown) => {
			const current = sessions.get(String(id));
			assert.ok(current);
			return current;
		},
		text: String,
		shellChoice: () => 'cmd.exe',
		captureHistory: async () => {}
	} as never);
	context.after(async () => {
		Session.create = create;
		window.emit('closed');
		await rm(root, { recursive: true, force: true });
	});
	const result = (await handlers.get('restore')!()) as Awaited<
		NonNullable<AppState['restoration']>
	>;
	return {
		result,
		handlers,
		sessions,
		state,
		restored,
		working,
		unavailable,
		prepareToQuit,
		recover,
		sleepingFiles,
		setReachable: () => {
			reachable = true;
		}
	};
}

test('a workspace that cannot start at restore stays asleep with its drafts and wakes later', async (context) => {
	const { result, handlers, sessions, restored, working, unavailable, setReachable } =
		await failedRestoreFixture(context);
	assert.deepEqual(
		result.workspaces.map(({ root, sleeping }) => [root, !!sleeping]),
		[
			// Unselected workspaces start asleep anyway.
			[working, true],
			[unavailable, true]
		]
	);
	assert.match(result.errors.join('\n'), /WSL Neovim did not start/);
	// The selection moves to the first tab rather than the one that failed.
	assert.equal(result.active, result.workspaces[0].id);
	// Selecting the tab once the folder is available again restores the draft.
	setReachable();
	const asleep = result.workspaces[1].id;
	await handlers.get('wake')!(asleep);
	assert.ok(sessions.has(asleep));
	assert.deepEqual(
		(restored.at(-1) as { untitled?: { lines: string[] }[] }).untitled?.map(
			({ lines }) => lines
		),
		[['an unsaved idea']]
	);
});

test('closing a sleeping workspace that kept drafts asks before discarding them', async (context) => {
	const { result, handlers } = await failedRestoreFixture(context);
	const [working, unavailable] = result.workspaces.map(({ id }) => id);
	const close = (id: string): Promise<boolean> => handlers.get('close')!(id) as Promise<boolean>;
	dialogs = 0;
	// A sleeping workspace without drafts closes without asking.
	assert.equal(await close(working), true);
	assert.equal(dialogs, 0);
	dialogResponse = 0;
	assert.equal(await close(unavailable), false, 'Cancel keeps the tab and its drafts.');
	assert.equal(dialogs, 1);
	const kept = (await handlers.get('restore')!()) as Awaited<
		NonNullable<AppState['restoration']>
	>;
	assert.deepEqual(
		kept.workspaces.map(({ id }) => id),
		[unavailable]
	);
	dialogResponse = 1;
	assert.equal(await close(unavailable), true);
	assert.equal(dialogs, 2);
	dialogResponse = 0;
});

test('prepareToQuit waits for in-flight workspace creation during startSession and pack reload', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-create-quit-race-'));
	userData = root;
	const projectA = join(root, 'projectA');
	const projectB = join(root, 'projectB');
	await mkdir(projectA);
	await mkdir(projectB);
	const { Session } = await import('../src/main/session/session');
	const { registerWorkspaceHandlers } = await import('../src/main/ipc/workspaceHandlers');
	const sessions = new Map<string, Session>();
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isFocused: () => true,
		isMaximized: () => false,
		getNormalBounds: () => ({ width: 1000, height: 700 })
	});
	const startingA = gate();
	const releaseStartA = gate();
	const reloadingB = gate();
	const releaseReloadB = gate();
	let stoppedA = false;
	let stoppedB = false;
	let queriedModifiedB = false;
	const originalCreate = Session.create;
	Session.create = async (folder: string) => {
		if (folder === projectA) {
			startingA.release();
			await releaseStartA.promise;
			return {
				workspace: { id: 'a', root: folder, name: 'a' },
				stop: async () => {
					stoppedA = true;
				}
			} as unknown as Session;
		}
		return {
			workspace: { id: 'b', root: folder, name: 'b' },
			reloadLanguagePacks: async () => {
				reloadingB.release();
				await releaseReloadB.promise;
			},
			modified: async () => {
				queriedModifiedB = true;
				if (stoppedB) {
					throw new Error('Neovim exited.');
				}
				return false;
			},
			stop: async () => {
				stoppedB = true;
			}
		} as unknown as Session;
	};
	const { prepareToQuit } = registerWorkspaceHandlers({
		window,
		sessions,
		state,
		neovimResources: root,
		languagePacks: { load: async () => ({ packs: [], disabled: [], errors: [] }) },
		send: () => {},
		handle: (name: string, action: (...args: unknown[]) => unknown) =>
			handlers.set(name, action),
		session: (id: unknown) => {
			const current = sessions.get(String(id));
			assert.ok(current);
			return current;
		},
		text: String,
		shellChoice: () => 'auto',
		captureHistory: async () => {}
	} as never);
	context.after(async () => {
		Session.create = originalCreate;
		releaseStartA.release();
		releaseReloadB.release();
		window.emit('closed');
		await rm(root, { recursive: true, force: true });
	});

	const createA = handlers.get('create')!(projectA, 'editor', 'auto') as Promise<Workspace>;
	const createB = handlers.get('create')!(projectB, 'editor', 'auto') as Promise<Workspace>;
	await Promise.all([startingA.promise, reloadingB.promise]);

	let quitFinished = false;
	const quitting = prepareToQuit().then((ready) => {
		quitFinished = true;
		return ready;
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(quitFinished, false);

	releaseStartA.release();
	releaseReloadB.release();
	await assert.rejects(createA, /The window is closing\./);
	await assert.rejects(createB, /The window is closing\./);
	assert.equal(await quitting, true);
	assert.equal(stoppedA, true);
	assert.equal(stoppedB, true);
	assert.equal(queriedModifiedB, false);
	assert.equal(sessions.size, 0);
});

test('restore starts layout checkpoints even when language pack reloading fails', async (context) => {
	const root = await mkdtemp(join(tmpdir(), 'nido-restore-pack-fail-'));
	context.after(() => rm(root, { recursive: true, force: true }));
	const first = join(root, 'first');
	const second = join(root, 'second');
	await mkdir(first);
	await mkdir(second);
	const layoutPath = join(root, 'workspaces.json');
	await writeFile(
		layoutPath,
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [
				{ root: first, files: [], current: '', terminal: true },
				{ root: second, files: [], current: '', terminal: true }
			]
		})
	);
	const sessions = new Map<string, Session>();
	const startLayout = context.mock.fn();
	const state: AppState = {
		order: [],
		active: '',
		restoration: undefined,
		prompting: false,
		closing: false
	};
	const { WorkspaceRegistry } = await import('../src/main/workspace/workspaceRegistry');
	const registry = new WorkspaceRegistry(
		sessions,
		state,
		() => {},
		(id) => sessions.get(String(id))!
	);
	let reloadedSecond = false;
	const startup = new WorkspaceStartup(
		{
			window: new EventEmitter(),
			state,
			registry,
			layout: { start: startLayout },
			loadLanguagePacks: async () => ({ packs: [], disabled: [], errors: [] }),
			startSession: async (folder: string) =>
				({
					workspace: { id: `id-${folder}`, root: folder, name: folder },
					restore: async () => [],
					reloadLanguagePacks: async () => {
						if (folder === first) {
							throw new Error('First session exited during pack reload');
						}
						reloadedSecond = true;
					},
					stop: async () => {}
				}) as unknown as Session
		} as unknown as WorkspaceContext,
		layoutPath
	);

	const restored = await startup.restore('auto');
	assert.equal(restored.workspaces.length, 2);
	assert.equal(reloadedSecond, true);
	assert.equal(startLayout.mock.callCount(), 1);
	assert.match(restored.errors.join('\n'), /First session exited during pack reload/);
});

test('update recovery clears sleeping tabs and pauses checkpoints until reload restores', async (context) => {
	context.mock.timers.enable({ apis: ['setInterval'] });
	const {
		result,
		handlers,
		sessions,
		state,
		prepareToQuit,
		recover,
		working,
		unavailable,
		setReachable
	} = await failedRestoreFixture(context);
	// Wake the second workspace so one tab is running and the other remains sleeping before install.
	setReachable();
	await handlers.get('wake')!(result.workspaces[1].id);
	assert.equal(sessions.size, 1);

	assert.equal(await prepareToQuit(), true);
	assert.equal(state.closing, true);

	recover();
	assert.equal(state.closing, false);
	assert.equal(state.restoration, undefined);
	assert.equal(state.active, '');
	assert.deepEqual(state.order, []);

	// The 5s checkpoint interval must not overwrite workspaces.json with an empty or partial layout.
	context.mock.timers.tick(5000);
	await new Promise((resolve) => setImmediate(resolve));

	const reloaded = (await handlers.get('restore')!()) as Awaited<
		NonNullable<AppState['restoration']>
	>;
	assert.deepEqual(
		reloaded.workspaces.map(({ root }) => root),
		[working, unavailable]
	);
	assert.notEqual(reloaded.workspaces[1].id, result.workspaces[1].id);
});

test('closing or quitting refuses to discard untitled buffers when Save all leaves modified changes', async () => {
	const { closeWorkspace, prepareToQuit } =
		await import('../src/main/workspace/workspaceClosing');
	const { WorkspaceRegistry } = await import('../src/main/workspace/workspaceRegistry');
	let saved = 0;
	let stopped = 0;
	const session = {
		workspace: { id: 'alpha', root: '/alpha', name: 'alpha', kind: 'editor' },
		modified: async () => true,
		saveAll: async () => {
			saved++;
		},
		stop: async () => {
			stopped++;
		}
	} as unknown as Session;
	const state: AppState = {
		active: 'alpha',
		order: ['alpha'],
		prompting: false,
		closing: false,
		restoration: undefined
	};
	const sessions = new Map<string, Session>([['alpha', session]]);
	const registry = new WorkspaceRegistry(
		sessions,
		state,
		() => {},
		() => session
	);
	const context = {
		window: new EventEmitter(),
		state,
		registry,
		send: () => {},
		layout: {
			saveReplacingBackup: async () => {},
			saveFinal: async () => {}
		},
		captureHistory: async () => {}
	} as unknown as WorkspaceContext;

	dialogResponse = 0; // Save all
	await assert.rejects(
		closeWorkspace(context, 'alpha', () => session),
		/Some changes could not be saved/
	);
	assert.equal(saved, 1);
	assert.equal(stopped, 0);
	assert.equal(registry.sessions.has('alpha'), true);

	await assert.rejects(prepareToQuit(context), /Some changes could not be saved/);
	assert.equal(saved, 2);
	assert.equal(stopped, 0);
	assert.equal(state.closing, false);
	assert.equal(state.prompting, false);

	// Choosing Discard changes (response === 2) still closes the workspace.
	dialogResponse = 2;
	assert.equal(await closeWorkspace(context, 'alpha', () => session), true);
	assert.equal(stopped, 1);
});

test('WorkspaceStartup does not prestart an orphaned editor session for saved terminal workspaces', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'nido-terminal-startup-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const layoutPath = join(dir, 'workspaces.json');
	await writeFile(
		layoutPath,
		JSON.stringify({
			version: 1,
			active: 0,
			workspaces: [{ root: dir, kind: 'terminal', files: [], current: '' }]
		})
	);

	const sessions = new Map<string, Session>();
	const state = {
		active: '',
		order: [],
		closing: false,
		prompting: false
	} as unknown as AppState;
	const { WorkspaceRegistry } = await import('../src/main/workspace/workspaceRegistry');
	const registry = new WorkspaceRegistry(
		sessions,
		state,
		() => {},
		(id) => sessions.get(String(id))!
	);
	const startedKinds: (string | undefined)[] = [];
	const startup = new WorkspaceStartup(
		{
			window: new EventEmitter(),
			state,
			registry,
			layout: { start: () => {} },
			loadLanguagePacks: async () => ({ packs: [], disabled: [], errors: [] }),
			startSession: async (folder, _send, _packs, kind) => {
				startedKinds.push(kind);
				return {
					workspace: {
						id: 'term-1',
						root: folder,
						name: 'Terminal',
						kind: kind ?? 'editor'
					},
					restore: async () => [],
					stop: async () => {}
				} as unknown as Session;
			}
		} as unknown as WorkspaceContext,
		layoutPath
	);

	const restored = await startup.restore('auto');
	assert.deepEqual(startedKinds, ['terminal']);
	assert.equal(restored.workspaces.length, 1);
	assert.equal(sessions.size, 1);
});

test('wakeWorkspace preserves sleeping snapshot and drafts when Neovim exits mid-wake', async () => {
	const { WorkspaceRegistry } = await import('../src/main/workspace/workspaceRegistry');
	const { wakeWorkspace } = await import('../src/main/workspace/workspaceSleep');
	const sessions = new Map<string, Session>();
	const sent: NidoEvent[] = [];
	const state: AppState = {
		active: 'alpha',
		order: ['alpha'],
		closing: false,
		prompting: false,
		restoration: undefined
	};
	const registry = new WorkspaceRegistry(
		sessions,
		state,
		(event) => sent.push(event),
		(id) => sessions.get(String(id))!
	);
	const saved = {
		root: '/project',
		files: [],
		current: '',
		untitled: [
			{
				id: 'draft-1',
				lines: ['important unsaved draft'],
				endOfLine: true,
				fileformat: 'unix' as const,
				line: 1,
				column: 0
			}
		]
	};
	const previous = {
		workspace: { id: 'alpha', root: '/project', name: 'Project' }
	} as unknown as Session;
	sessions.set('alpha', previous);
	registry.putToSleep('alpha', previous, saved);

	let stopped = 0;
	const context = {
		window: Object.assign(new EventEmitter(), { isDestroyed: () => false }),
		state,
		registry,
		loadLanguagePacks: async () => ({ packs: [], disabled: [], errors: [] }),
		startSession: async (_root: string, send: ((event: NidoEvent) => void) | undefined, id) =>
			({
				workspace: { id: id ?? 'alpha', root: '/project', name: 'Project' },
				restore: async () => [],
				syncPalette: async () => {},
				reloadLanguagePacks: async () => {
					// Simulate Neovim exiting unexpectedly while startup events are still buffered.
					send?.({ type: 'exit', id: id ?? 'alpha' });
				},
				stop: async () => {
					stopped++;
				}
			}) as unknown as Session
	} as unknown as WorkspaceContext;

	await assert.rejects(
		wakeWorkspace(context, 'alpha', () => assert.fail('Should not resolve running session')),
		/Workspace exited before it finished starting\./
	);
	assert.equal(stopped, 1);
	assert.equal(sessions.has('alpha'), false);
	assert.deepEqual(registry.sleeping.get('alpha')?.saved, saved);
	assert.deepEqual(sent, []);
});
