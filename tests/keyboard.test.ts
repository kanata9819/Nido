import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { vimKey } from '../src/renderer/src/keyboard/keyboard';
import { useEditorInput as createEditorInput } from '../src/renderer/src/editor/useEditorInput';
import { useKeyboardShortcuts as createKeyboardHandler } from '../src/renderer/src/keyboard/useKeyboardShortcuts';
import { buildCommands, type CommandsCallbacks } from '../src/renderer/src/palette/commandItems';
import { commandKeys } from '../src/renderer/src/palette/paletteShortcuts';
import { createTranslator } from '../src/shared/i18n';
import type { SessionState, Workspace } from '../src/shared/types';

function leaderCommands(
	kind: 'editor' | 'terminal',
	named: boolean
): {
	actions: unknown[][];
	commands: ReturnType<typeof buildCommands>;
	state: SessionState;
	workspaces: Workspace[];
} {
	const actions: unknown[][] = [];
	const noop = (): void => {};
	const create = async (): Promise<void> => {};
	const callbacks: CommandsCallbacks = {
		save: noop,
		showPanel: (panel) => {
			actions.push(['panel', panel]);
		},
		moveWorkspace: (offset) => {
			actions.push(['move', offset]);
		},
		run: noop,
		focusEditor: noop,
		captureFocus: () => () => true,
		closeWorkspace: noop,
		create,
		createTerminal: create,
		showFavorites: create,
		showExplorer: noop,
		openDebugger: noop,
		openFile: noop,
		activate: noop,
		toggleFavorite: noop,
		sleepWorkspace: noop,
		isFavorite: false,
		githubEnabled: false
	};
	const workspaces: Workspace[] = [{ id: 'workspace', root: '/project', name: 'Project', kind }];
	const state: SessionState = {
		buffers: [{ id: 1, name: named ? '/project/file.ts' : '', modified: false }],
		current: 1,
		mode: 'n',
		line: 1,
		column: 1,
		filetype: 'typescript'
	};
	const commands = buildCommands(
		'workspace',
		workspaces,
		state,
		callbacks,
		createTranslator('en')
	);
	return { actions, commands, state, workspaces };
}

for (const [kind, named] of [
	['editor', true],
	['editor', false],
	['terminal', false]
] as const) {
	test(`leader keys are unique (${kind} workspace, ${named ? 'named' : 'unnamed'} buffer)`, () => {
		const { commands } = leaderCommands(kind, named);
		const bound = commands.filter(({ key }) => key);
		const seen = new Map<string, string>();
		for (const { key, title } of bound) {
			assert.equal(seen.has(key), false, `${key} is shared by ${seen.get(key)} and ${title}`);
			seen.set(key, title);
		}
	});
}

test('leader h opens history and leader Shift+H/L reorder workspaces', () => {
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	const fixture = leaderCommands('editor', true);
	try {
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				activeElement: {
					closest: (): null => null,
					hasAttribute: (): boolean => false,
					getAttribute: (): string => 'editor'
				}
			}
		});
		let handler!: ReturnType<typeof createKeyboardHandler>;
		function KeyboardProbe(): null {
			handler = createKeyboardHandler({
				terminalCopyMode: () => {},
				terminalShell: () => {},
				toggleTerminalMaximized: () => {},
				save: () => {},
				panel: null,
				leader: true,
				error: '',
				dismissError: () => {},
				focusEditor: () => {},
				modal: { current: null },
				mode: { current: { workspace: 'normal' } },
				active: 'workspace',
				workspaces: fixture.workspaces,
				nextWorkspace: () => {},
				moveWorkspace: () => {},
				showExplorer: () => {},
				showDebugger: () => {},
				closeReferences: () => {},
				toggleTerminal: () => {},
				restartShell: () => {},
				create: async () => {},
				showPanel: () => {},
				commands: fixture.commands,
				state: fixture.state,
				run: () => {
					throw new Error('A leader key switched buffer tabs.');
				},
				setLeader: () => {},
				activate: () => {}
			});
			return null;
		}
		renderToStaticMarkup(createElement(KeyboardProbe));
		for (const key of ['h', 'H', 'L']) {
			handler({
				...keyEvent(key, false, key !== 'h'),
				ctrlKey: false,
				altKey: false,
				preventDefault: () => {},
				stopPropagation: () => {}
			} as KeyboardEvent);
		}
		assert.deepEqual(fixture.actions, [
			['panel', 'history'],
			['move', -1],
			['move', 1]
		]);
	} finally {
		if (originalDocument) {
			Object.defineProperty(globalThis, 'document', originalDocument);
		} else {
			Reflect.deleteProperty(globalThis, 'document');
		}
	}
});

function keyEvent(key: string, altGraph = true, shiftKey = false): KeyboardEvent {
	return {
		key,
		ctrlKey: true,
		altKey: true,
		shiftKey,
		metaKey: false,
		isComposing: false,
		getModifierState: (modifier: string): boolean => modifier === 'AltGraph' && altGraph
	} as KeyboardEvent;
}

test('AltGr sends literal characters while ordinary Ctrl+Alt shortcuts keep their modifiers', () => {
	for (const key of ['@', '{', '}', '\\', '<', '日']) {
		for (const shift of [false, true]) {
			assert.equal(vimKey(keyEvent(key, true, shift)), key === '<' ? '<LT>' : key);
		}
	}
	assert.equal(vimKey(keyEvent('q', false)), '<C-M-q>');
	assert.equal(vimKey(keyEvent('q', false, true)), '<C-M-S-q>');
	assert.equal(vimKey(keyEvent('AltGraph')), null);
});

test('named keys without Vim notation are not typed as text', () => {
	const press = (key: string, ctrlKey = false): string | null =>
		vimKey({
			key,
			ctrlKey,
			altKey: false,
			shiftKey: false,
			metaKey: false,
			isComposing: false
		});
	for (const key of [
		'CapsLock',
		'NumLock',
		'ScrollLock',
		'ContextMenu',
		'Pause',
		'PrintScreen',
		'Zenkaku',
		'Hankaku',
		'KanjiMode',
		'Convert',
		'NonConvert',
		'KanaMode',
		'Alphanumeric',
		'AudioVolumeUp'
	]) {
		assert.equal(press(key), null, key);
		assert.equal(press(key, true), null, key);
	}
	// Single characters, including ones outside the BMP, and keys with notation still pass.
	assert.equal(press('a'), 'a');
	assert.equal(press('\u{20BB7}'), '\u{20BB7}');
	assert.equal(press('F12'), '<F12>');
	assert.equal(press('Escape'), '<Esc>');
	assert.equal(press('a', true), '<C-a>');
});

test('global shortcuts leave AltGr input available to the editor', () => {
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	const unexpected = (): never => {
		throw new Error('An application shortcut consumed AltGr input.');
	};
	try {
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				activeElement: {
					closest: (): null => null,
					hasAttribute: (): boolean => false,
					getAttribute: (name: string): string =>
						name === 'data-editor-input' ? 'editor' : 'Neovim input'
				}
			}
		});
		let handler!: ReturnType<typeof createKeyboardHandler>;
		function KeyboardProbe(): null {
			handler = createKeyboardHandler({
				terminalCopyMode: unexpected,
				terminalShell: unexpected,
				toggleTerminalMaximized: unexpected,
				save: unexpected,
				panel: null,
				leader: false,
				error: '',
				dismissError: unexpected,
				focusEditor: unexpected,
				modal: { current: null },
				mode: { current: { workspace: 'normal' } },
				active: 'workspace',
				workspaces: [],
				nextWorkspace: unexpected,
				moveWorkspace: unexpected,
				showExplorer: unexpected,
				showDebugger: unexpected,
				closeReferences: unexpected,
				toggleTerminal: unexpected,
				restartShell: unexpected,
				create: unexpected,
				showPanel: unexpected,
				commands: [],
				state: { buffers: [], current: 0, filetype: '' },
				run: unexpected,
				setLeader: unexpected,
				activate: unexpected
			});
			return null;
		}
		renderToStaticMarkup(createElement(KeyboardProbe));
		for (const key of ['p', 's', 'x', '@', '1', ' ']) {
			handler({
				...keyEvent(key),
				preventDefault: unexpected,
				stopPropagation: unexpected
			} as KeyboardEvent);
		}
	} finally {
		if (originalDocument) {
			Object.defineProperty(globalThis, 'document', originalDocument);
		} else {
			Reflect.deleteProperty(globalThis, 'document');
		}
	}
});

test('editor input sends AltGr characters without invoking clipboard shortcuts', () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const sent: string[] = [];
	let clipboardPastes = 0;
	try {
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			value: {
				nido: {
					input: async (_id: string, key: string): Promise<void> => {
						sent.push(key);
					},
					pasteClipboard: async (): Promise<void> => {
						clipboardPastes++;
					}
				}
			}
		});
		const input = createEditorInput({
			id: 'workspace',
			blocked: false,
			composingRef: { current: false },
			paintRef: { current: (): void => {} },
			stickyCoverage: { current: undefined },
			onError: (error): never => {
				throw new Error(error);
			}
		});
		for (const key of ['@', '{', '<', 'v']) {
			const nativeEvent = keyEvent(key, true, true);
			input.onKeyDown({
				...nativeEvent,
				nativeEvent,
				preventDefault: (): void => {}
			} as unknown as Parameters<typeof input.onKeyDown>[0]);
		}
		assert.deepEqual(sent, ['@', '{', '<LT>', 'v']);
		assert.equal(clipboardPastes, 0);
		const nativeEvent = { ...keyEvent('v', false, true), altKey: false };
		input.onKeyDown({
			...nativeEvent,
			nativeEvent,
			preventDefault: (): void => {}
		} as unknown as Parameters<typeof input.onKeyDown>[0]);
		assert.equal(clipboardPastes, 1);
	} finally {
		if (originalWindow) {
			Object.defineProperty(globalThis, 'window', originalWindow);
		} else {
			Reflect.deleteProperty(globalThis, 'window');
		}
	}
});

test('vimKey encodes modified < as LT instead of malformed angle brackets', () => {
	assert.equal(
		vimKey({
			key: '<',
			ctrlKey: true,
			shiftKey: true,
			altKey: false,
			metaKey: false,
			isComposing: false,
			getModifierState: () => false
		}),
		'<C-S-LT>'
	);
	assert.equal(
		vimKey({
			key: '<',
			ctrlKey: false,
			shiftKey: false,
			altKey: true,
			metaKey: false,
			isComposing: false,
			getModifierState: () => false
		}),
		'<M-LT>'
	);
});

test('the command palette shows leader keys and trailing shortcuts as keys, not in the detail', () => {
	assert.deepEqual(commandKeys('Errors, warnings and hints · Ctrl+Shift+M', 'm'), {
		text: 'Errors, warnings and hints',
		keys: ['Space m', 'Ctrl+Shift+M']
	});
	assert.deepEqual(commandKeys('Ctrl+Z'), { text: '', keys: ['Ctrl+Z'] });
	assert.deepEqual(commandKeys(':w · Ctrl+S', 's'), { text: ':w', keys: ['Space s', 'Ctrl+S'] });
	// "Space then Shift+D" already names the leader key, so it is shown once.
	assert.deepEqual(commandKeys('Focus debugger · Space then Shift+D', 'D'), {
		text: 'Focus debugger',
		keys: ['Space Shift+D']
	});
	// A shortcut in the middle of a sentence stays part of it.
	assert.deepEqual(commandKeys('Choose a saved project · Ctrl+F in the folder picker'), {
		text: 'Choose a saved project · Ctrl+F in the folder picker',
		keys: []
	});
	assert.deepEqual(commandKeys('Independent Neovim sessions', 'w'), {
		text: 'Independent Neovim sessions',
		keys: ['Space w']
	});
});

test('Meta+leaderKey is ignored and Ctrl+K queues for mode verification before window navigation', async () => {
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const originalKeyboardEvent = Object.getOwnPropertyDescriptor(globalThis, 'KeyboardEvent');
	const unexpected = (): never => {
		throw new Error('Should not have been invoked.');
	};
	let modeChecks = 0;
	let actualMode = 'i';
	const mode = { current: { workspace: 'normal' } };
	let navigated = 0;
	try {
		Object.defineProperty(globalThis, 'KeyboardEvent', {
			configurable: true,
			value: class {
				constructor(
					public type: string,
					public init: Record<string, unknown> = {}
				) {
					Object.assign(this, init);
				}
			}
		});
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			value: {
				nido: {
					inputMode: async () => {
						modeChecks++;
						return actualMode;
					},
					navigateWindow: async () => {
						navigated++;
						return true;
					}
				}
			}
		});
		const dispatched: unknown[] = [];
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				addEventListener: () => {},
				removeEventListener: () => {},
				activeElement: {
					closest: (): null => null,
					hasAttribute: (): boolean => false,
					getAttribute: (name: string): string =>
						name === 'data-editor-input' ? 'editor' : 'Neovim input',
					dispatchEvent: (event: unknown): boolean => {
						dispatched.push(event);
						return false;
					}
				}
			}
		});
		let handler!: ReturnType<typeof createKeyboardHandler>;
		function Probe(): null {
			handler = createKeyboardHandler({
				terminalCopyMode: unexpected,
				terminalShell: unexpected,
				toggleTerminalMaximized: unexpected,
				save: unexpected,
				panel: null,
				leader: false,
				error: '',
				dismissError: unexpected,
				focusEditor: unexpected,
				modal: { current: null },
				mode,
				active: 'workspace',
				workspaces: [{ id: 'workspace', name: 'W', root: '/w' }],
				nextWorkspace: unexpected,
				moveWorkspace: unexpected,
				showExplorer: unexpected,
				showDebugger: unexpected,
				closeReferences: unexpected,
				toggleTerminal: unexpected,
				restartShell: unexpected,
				create: unexpected,
				showPanel: unexpected,
				commands: [],
				state: { buffers: [], current: 0, filetype: '' },
				run: () => {},
				setLeader: unexpected,
				activate: unexpected
			});
			return null;
		}
		renderToStaticMarkup(createElement(Probe));

		// Meta+Space must not open the leader menu or consume the event.
		handler({
			...keyEvent(' ', false),
			ctrlKey: false,
			altKey: false,
			metaKey: true,
			preventDefault: unexpected,
			stopPropagation: unexpected
		} as KeyboardEvent);

		// Ctrl+K must defer for mode verification rather than immediately navigating on stale normal mode.
		let prevented = false;
		handler({
			...keyEvent('k', false),
			ctrlKey: true,
			altKey: false,
			preventDefault: () => {
				prevented = true;
			},
			stopPropagation: () => {}
		} as KeyboardEvent);
		assert.equal(prevented, true);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(modeChecks, 1);
		assert.equal(navigated, 0);
		assert.equal(dispatched.length, 1);
		for (const [actual, expected] of [
			['nt', 'normal'],
			['t', 't']
		]) {
			actualMode = actual;
			handler({
				...keyEvent(' ', false),
				ctrlKey: false,
				altKey: false,
				preventDefault: () => {},
				stopPropagation: () => {}
			} as KeyboardEvent);
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(mode.current.workspace, expected);
		}
	} finally {
		if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
		else Reflect.deleteProperty(globalThis, 'document');
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
		if (originalKeyboardEvent)
			Object.defineProperty(globalThis, 'KeyboardEvent', originalKeyboardEvent);
		else Reflect.deleteProperty(globalThis, 'KeyboardEvent');
	}
});

test('Ctrl+H and Ctrl+J skip Explorer, Debugger and GitHub tab when focus changes before navigateWindow resolves', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	try {
		const resolvers: ((moved: boolean) => void)[] = [];
		Object.defineProperty(globalThis, 'window', {
			configurable: true,
			value: {
				nido: {
					navigateWindow: () =>
						new Promise<boolean>((resolve) => {
							resolvers.push(resolve);
						})
				}
			}
		});
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				activeElement: {
					closest: (): null => null,
					hasAttribute: (): boolean => false,
					getAttribute: (name: string): string =>
						name === 'data-editor-input' ? 'editor' : 'Neovim input'
				}
			}
		});
		let focusCurrent = true;
		let explorerCalls = 0;
		let debuggerCalls = 0;
		let githubStepCalls = 0;
		const unexpected = (): never => {
			assert.fail('unexpected call');
		};
		let handler!: ReturnType<typeof createKeyboardHandler>;
		function Probe(): null {
			handler = createKeyboardHandler({
				terminalCopyMode: unexpected,
				terminalShell: unexpected,
				toggleTerminalMaximized: unexpected,
				save: unexpected,
				panel: null,
				leader: false,
				error: '',
				dismissError: unexpected,
				focusEditor: unexpected,
				captureFocus: () => () => focusCurrent,
				editorTabs: {
					items: [
						{
							kind: 'pr',
							number: 1,
							title: 'PR',
							url: 'https://example.com/pr/1'
						},
						{ id: 1, name: 'a.ts', modified: false, path: '/w/a.ts' }
					]
				} as never,
				githubTabs: {
					selected: false,
					step: () => {
						githubStepCalls++;
						return true;
					},
					actions: {} as never
				},
				modal: { current: null },
				mode: { current: { workspace: 'normal' } },
				active: 'workspace',
				workspaces: [{ id: 'workspace', name: 'W', root: '/w' }],
				nextWorkspace: unexpected,
				moveWorkspace: unexpected,
				showExplorer: () => {
					explorerCalls++;
				},
				showDebugger: () => {
					debuggerCalls++;
				},
				closeReferences: unexpected,
				toggleTerminal: unexpected,
				restartShell: unexpected,
				create: unexpected,
				showPanel: unexpected,
				commands: [],
				state: { buffers: [{ id: 1 }], current: 1, filetype: 'typescript' },
				run: () => {},
				setLeader: unexpected,
				activate: unexpected
			});
			return null;
		}
		renderToStaticMarkup(createElement(Probe));

		for (const key of ['h', 'j']) {
			handler({
				...keyEvent(key, false),
				ctrlKey: true,
				altKey: false,
				preventDefault: () => {},
				stopPropagation: () => {}
			} as KeyboardEvent);
		}
		assert.equal(resolvers.length, 2);
		// Focus moves elsewhere (e.g. a palette opens or workspace switches) before IPC returns.
		focusCurrent = false;
		resolvers.shift()!(false);
		resolvers.shift()!(false);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(githubStepCalls, 0);
		assert.equal(explorerCalls, 0);
		assert.equal(debuggerCalls, 0);
	} finally {
		if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
		else Reflect.deleteProperty(globalThis, 'document');
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('Ctrl+H/J/K/L pass through to the integrated terminal panel when terminalFocused is true', () => {
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	const unexpected = (): never => {
		assert.fail('unexpected call');
	};
	try {
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				activeElement: {
					closest: (): null => null,
					getAttribute: (name: string): string | null =>
						name === 'data-editor-input' ? 'terminal' : null,
					hasAttribute: (): boolean => false
				},
				querySelector: (): null => null
			}
		});
		let handler!: ReturnType<typeof createKeyboardHandler>;
		function Probe(): null {
			handler = createKeyboardHandler({
				terminalCopyMode: unexpected,
				terminalShell: unexpected,
				toggleTerminalMaximized: unexpected,
				save: unexpected,
				panel: null,
				leader: false,
				error: '',
				dismissError: unexpected,
				focusEditor: unexpected,
				showExplorer: unexpected,
				showDebugger: unexpected,
				closeReferences: unexpected,
				toggleTerminal: unexpected,
				restartShell: unexpected,
				create: unexpected,
				showPanel: unexpected,
				nextWorkspace: unexpected,
				moveWorkspace: unexpected,
				modal: { current: null },
				mode: { current: {} },
				active: 'workspace',
				workspaces: [{ id: 'workspace', name: 'W', root: '/w', kind: 'editor' }],
				commands: [],
				state: { buffers: [{ id: 1 }], current: 1, filetype: 'typescript' },
				run: unexpected,
				setLeader: unexpected,
				activate: unexpected
			});
			return null;
		}
		renderToStaticMarkup(createElement(Probe));
		for (const key of ['h', 'j', 'k', 'l']) {
			handler({
				...keyEvent(key, false),
				ctrlKey: true,
				altKey: false,
				preventDefault: unexpected,
				stopPropagation: unexpected
			} as KeyboardEvent);
		}
	} finally {
		if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
		else Reflect.deleteProperty(globalThis, 'document');
	}
});

test('customGlobalShortcuts override panel toggles, respect leader mode, and debug inputs block app shortcuts', () => {
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	const unexpected = (): never => {
		throw new Error('Should not have been invoked.');
	};
	let settingsRuns = 0;
	let leaderRuns = 0;
	try {
		let handler!: (event: KeyboardEvent) => void;
		let activeEl: {
			closest: (sel: string) => boolean;
			getAttribute: (n: string) => string | null;
			hasAttribute: (n: string) => boolean;
			matches: (sel: string) => boolean;
		} | null = {
			closest: () => false,
			getAttribute: () => 'editor',
			hasAttribute: () => false,
			matches: () => false
		};
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				get activeElement() {
					return activeEl;
				},
				querySelector: (): null => null
			}
		});

		function Probe({ leader = false }: { leader?: boolean }): null {
			handler = createKeyboardHandler({
				terminalCopyMode: unexpected,
				terminalShell: unexpected,
				toggleTerminalMaximized: unexpected,
				save: unexpected,
				panel: null,
				leader,
				error: '',
				dismissError: unexpected,
				focusEditor: unexpected,
				showExplorer: unexpected,
				showDebugger: unexpected,
				closeReferences: unexpected,
				toggleTerminal: unexpected,
				restartShell: unexpected,
				create: unexpected,
				showPanel: unexpected,
				nextWorkspace: unexpected,
				moveWorkspace: unexpected,
				modal: { current: null },
				mode: { current: { workspace: 'normal' } },
				active: 'workspace',
				workspaces: [{ id: 'workspace', name: 'W', root: '/w', kind: 'editor' }],
				commands: [
					{
						key: '',
						title: 'Settings',
						detail: '',
						run: () => {
							settingsRuns++;
						}
					},
					{
						key: 'b',
						title: 'Leader action',
						detail: '',
						run: () => {
							leaderRuns++;
						}
					}
				],
				customGlobalShortcuts: { Settings: 'Ctrl+Shift+B' },
				state: { buffers: [{ id: 1 }], current: 1, filetype: 'typescript' },
				run: unexpected,
				setLeader: () => {},
				activate: unexpected
			});
			return null;
		}

		// 1. Custom global shortcut Ctrl+Shift+B overrides handlePanelToggles ('tasks').
		renderToStaticMarkup(createElement(Probe, { leader: false }));
		handler({
			...keyEvent('B', false),
			ctrlKey: true,
			shiftKey: true,
			altKey: false,
			preventDefault: () => {},
			stopPropagation: () => {}
		} as KeyboardEvent);
		assert.equal(settingsRuns, 1);

		// 2. When leader is active, leader command runs.
		renderToStaticMarkup(createElement(Probe, { leader: true }));
		handler({
			...keyEvent('b', false),
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: () => {},
			stopPropagation: () => {}
		} as KeyboardEvent);
		assert.equal(leaderRuns, 1);

		// 3. Ctrl+Alt+Tab, Ctrl+Alt+Shift+N/P are ignored.
		renderToStaticMarkup(createElement(Probe, { leader: false }));
		for (const ev of [
			{ ...keyEvent('Tab', false), ctrlKey: true, altKey: true, shiftKey: false },
			{ ...keyEvent('N', false), ctrlKey: true, altKey: true, shiftKey: true },
			{ ...keyEvent('P', false), ctrlKey: true, altKey: true, shiftKey: true }
		]) {
			handler({
				...ev,
				preventDefault: unexpected,
				stopPropagation: unexpected
			} as KeyboardEvent);
		}

		// 4. [data-breakpoint-condition-input] and [data-debug-eval-input] block Ctrl+P/Ctrl+Shift+H/Escape.
		for (const region of ['[data-breakpoint-condition-input]', '[data-debug-eval-input]']) {
			activeEl = {
				closest: (sel: string) => sel.includes(region),
				getAttribute: () => null,
				hasAttribute: () => false,
				matches: () => false
			};
			for (const ev of [
				{ ...keyEvent('p', false), ctrlKey: true, shiftKey: false, altKey: false },
				{ ...keyEvent('H', false), ctrlKey: true, shiftKey: true, altKey: false }
			]) {
				handler({
					...ev,
					preventDefault: unexpected,
					stopPropagation: unexpected
				} as KeyboardEvent);
			}
			if (region === '[data-breakpoint-condition-input]') {
				handler({
					...keyEvent('Escape', false),
					ctrlKey: false,
					shiftKey: false,
					altKey: false,
					preventDefault: unexpected,
					stopPropagation: unexpected
				} as KeyboardEvent);
			}
		}
	} finally {
		if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
		else Reflect.deleteProperty(globalThis, 'document');
	}
});

test('vimKey omits redundant Shift modifier for shifted Ctrl control symbols', () => {
	for (const [key, expected] of [
		['_', '<C-_>'],
		['@', '<C-@>'],
		['^', '<C-^>']
	] as const) {
		assert.equal(
			vimKey({
				key,
				ctrlKey: true,
				shiftKey: true,
				altKey: false,
				metaKey: false,
				isComposing: false,
				getModifierState: () => false
			}),
			expected
		);
	}
	assert.equal(
		vimKey({
			key: 'Z',
			ctrlKey: true,
			shiftKey: true,
			altKey: false,
			metaKey: false,
			isComposing: false,
			getModifierState: () => false
		}),
		'<C-S-Z>'
	);
});

test('Ctrl+P opens file search when focus is outside the editor even if Neovim is in insert mode', () => {
	const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
	const fixture = leaderCommands('editor', true);
	const opened: unknown[] = [];
	try {
		Object.defineProperty(globalThis, 'document', {
			configurable: true,
			value: {
				activeElement: {
					closest: (): null => null,
					hasAttribute: (): boolean => false,
					getAttribute: (): null => null
				}
			}
		});
		let handler!: ReturnType<typeof createKeyboardHandler>;
		function Probe(): null {
			handler = createKeyboardHandler({
				terminalCopyMode: () => {},
				terminalShell: () => {},
				toggleTerminalMaximized: () => {},
				save: () => {},
				panel: null,
				leader: false,
				error: '',
				dismissError: () => {},
				focusEditor: () => {},
				modal: { current: null },
				mode: { current: { workspace: 'insert' } },
				active: 'workspace',
				workspaces: fixture.workspaces,
				nextWorkspace: () => {},
				moveWorkspace: () => {},
				showExplorer: () => {},
				showDebugger: () => {},
				closeReferences: () => {},
				toggleTerminal: () => {},
				restartShell: () => {},
				create: async () => {},
				showPanel: (value) => opened.push(value),
				commands: fixture.commands,
				state: fixture.state,
				run: () => {},
				setLeader: () => {},
				activate: () => {}
			});
			return null;
		}
		renderToStaticMarkup(createElement(Probe));
		let prevented = false;
		handler({
			key: 'p',
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			metaKey: false,
			isComposing: false,
			keyCode: 80,
			getModifierState: () => false,
			preventDefault: () => {
				prevented = true;
			},
			stopPropagation: () => {}
		} as unknown as KeyboardEvent);
		assert.equal(prevented, true);
		assert.deepEqual(opened, ['files']);
	} finally {
		if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
		else Reflect.deleteProperty(globalThis, 'document');
	}
});
