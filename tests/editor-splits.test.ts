import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/main/session/session';
import { buildItems } from '../src/renderer/src/palette/commands';
import type { SessionState, Workspace } from '../src/shared/types';

test('editor workspaces expose split commands with leader keys', () => {
	const sent: string[] = [];
	const noop = (): void => {};
	const previousNido = (globalThis as { window?: unknown }).window;
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				input: (_id: string, keys: string) => {
					sent.push(keys);
					return Promise.resolve();
				}
			}
		}
	});
	try {
		const workspaces: Workspace[] = [{ id: 'w1', name: 'Nido', root: 'C:\\Nido' }];
		const state: SessionState = {
			buffers: [{ id: 1, name: 'C:\\Nido\\a.ts', modified: false }],
			current: 1,
			mode: 'n',
			line: 1,
			column: 1,
			filetype: 'typescript'
		};
		const { commands } = buildItems('w1', 'commands', workspaces, [], state, '', {
			save: noop,
			showPanel: noop,
			moveWorkspace: noop,
			reorderWorkspace: noop,
			run: noop,
			focusEditor: noop,
			captureFocus: () => () => true,
			closeWorkspace: noop,
			create: async () => {},
			createTerminal: async () => {},
			showFavorites: async () => {},
			showExplorer: noop,
			openDebugger: noop,
			openFile: noop,
			activate: noop,
			toggleFavorite: noop,
			sleepWorkspace: noop,
			isFavorite: false,
			githubEnabled: false
		});

		const vsplit = commands.find((c) => c.title === 'Split editor right');
		const hsplit = commands.find((c) => c.title === 'Split editor down');
		assert.equal(vsplit?.key, '|');
		assert.equal(hsplit?.key, '_');
		vsplit?.run();
		hsplit?.run();
		assert.deepEqual(sent, ['<C-\\><C-n><C-w>v', '<C-\\><C-n><C-w>s']);
	} finally {
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			value: previousNido
		});
	}
});

test('split commands open new windows to the right and below', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-editor-splits-'));
	let session: Session | undefined;
	try {
		await writeFile(join(root, 'sample.txt'), 'hello\n');
		session = await Session.create(root, () => {});
		await session.attach(80, 24);
		await session.openFile('sample.txt');

		const initialWin = (await session.client.request('nvim_get_current_win', [])) as number;
		const initialPos = (await session.client.request('nvim_win_get_position', [
			initialWin
		])) as [number, number];

		// Split editor right (<Esc><C-w>v) opens the new window to the right.
		await session.input('<Esc><C-w>v');
		const rightWin = (await session.client.request('nvim_get_current_win', [])) as number;
		const rightPos = (await session.client.request('nvim_win_get_position', [rightWin])) as [
			number,
			number
		];
		assert.notEqual(rightWin, initialWin);
		assert.ok(
			rightPos[1] > initialPos[1],
			`Expected vertical split to open to the right (${rightPos[1]} > ${initialPos[1]})`
		);

		// Close split and test Split editor down (<Esc><C-w>s).
		await session.input('<Esc><C-w>c');
		const beforeDownWin = (await session.client.request('nvim_get_current_win', [])) as number;
		const beforeDownPos = (await session.client.request('nvim_win_get_position', [
			beforeDownWin
		])) as [number, number];

		await session.input('<Esc><C-w>s');
		const downWin = (await session.client.request('nvim_get_current_win', [])) as number;
		const downPos = (await session.client.request('nvim_win_get_position', [downWin])) as [
			number,
			number
		];
		assert.notEqual(downWin, beforeDownWin);
		assert.ok(
			downPos[0] > beforeDownPos[0],
			`Expected horizontal split to open below (${downPos[0]} > ${beforeDownPos[0]})`
		);
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('left and right tabs switch, reorder and close independently without losing shared edits', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-group-tabs-'));
	let session: Session | undefined;
	try {
		for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(root, name), name);
		const s = (session = await Session.create(root, () => {}));
		await s.attach(100, 24);
		const sync = async (): Promise<SessionState['split']> => {
			await s.client.request('nvim_eval', ['1']);
			return s.state.split;
		};
		await s.openFile('a.txt');
		await sync();
		const a = s.state.current;
		await s.openFile('b.txt');
		await sync();
		const b = s.state.current;
		await s.input('<Esc><C-w>v');
		const split = await sync();
		assert.ok(split);
		const [left, right] = split.groups;
		assert.deepEqual(left.tabs, [a, b]);
		assert.deepEqual(right.tabs, [b]);
		assert.equal(split.active, 2);
		await s.resizeSplit(left.win, 65);
		const resized = await sync();
		assert.equal(resized?.width, 65);
		assert.equal(resized.active, 2);
		await s.resizeSplit(left.win, 99);
		assert.equal((await sync())?.width, 89);
		await s.openFile('c.txt');
		await sync();
		const c = s.state.current;
		await s.selectAdjacentBuffer(1);
		assert.equal((await sync())?.groups[1].current, b);
		await s.moveBuffer(c, b);
		assert.deepEqual(
			(await sync())?.groups.map((g) => g.tabs),
			[
				[a, b],
				[c, b]
			]
		);
		assert.ok(await s.navigateWindow('h'));
		await s.selectAdjacentBuffer(1);
		assert.deepEqual(
			(await sync())?.groups.map((g) => g.current),
			[a, b]
		);
		await s.selectBuffer(b, right.win);
		await s.input('iEDIT<Esc>');
		await sync();
		await s.closeBuffer(b, false, right.win);
		assert.deepEqual(
			(await sync())?.groups.map((g) => g.tabs),
			[[a, b], [c]]
		);
		assert.equal(await s.bufferModified(b), true);
		await assert.rejects(s.closeBuffer(b, false, left.win), /unsaved/);
		await s.closeBuffer(c, false, right.win);
		assert.ok(!(await sync()));
		assert.equal(s.state.current, a);
		await s.selectBuffer(b);
		assert.equal(await s.client.request('nvim_get_current_line', []), 'EDITb.txt');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('swapping side-by-side splits preserves independent tabs and bufferCloseReason checks live split state', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nido-split-swap-'));
	let session: Session | undefined;
	try {
		for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) {
			await writeFile(join(root, name), `${name}\n`);
		}
		session = await Session.create(root, () => {});
		const s = session;
		await s.attach(90, 24);
		const sync = async (): Promise<SessionState['split']> => {
			await s.client.request('nvim_eval', ['1']);
			return s.state.split;
		};
		await s.openFile('a.txt');
		await sync();
		const a = s.state.current;
		await s.openFile('b.txt');
		await sync();
		const b = s.state.current;
		await s.input('<Esc><C-w>v');
		await sync();
		await s.openFile('c.txt');
		await sync();
		const c = s.state.current;
		await s.openFile('d.txt');
		const before = await sync();
		const d = s.state.current;
		assert.deepEqual(
			before?.groups.map((g) => g.tabs),
			[
				[a, b],
				[b, c, d]
			]
		);

		// Exchange windows with <C-w>x: both splits keep their independent tab lists.
		await s.input('<Esc><C-w>x');
		const after = await sync();
		assert.deepEqual(
			after?.groups.map((g) => g.tabs),
			[
				[b, c, d],
				[a, b]
			]
		);

		// Modify shared buffer `b` and verify live bufferCloseReason checks.
		await s.selectBuffer(b, after!.groups[0].win);
		await s.input('iMOD<Esc>');
		assert.equal(await s.bufferCloseReason(b, after!.groups[0].win), false);
		await s.closeBuffer(b, false, after!.groups[0].win);
		// Immediately without syncing s.state.split, live Neovim state knows `b` is no longer shared.
		assert.equal(await s.bufferCloseReason(b, after!.groups[1].win), 'modified');
	} finally {
		await session?.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
