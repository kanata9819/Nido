import assert from 'node:assert/strict';
import { test } from 'node:test';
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
		assert.deepEqual(sent, ['<Esc><C-w>v', '<Esc><C-w>s']);
	} finally {
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			value: previousNido
		});
	}
});
