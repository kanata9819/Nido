import type { Panel, Item, WorkspaceState } from '../types';
import type { DebugAction, Indentation, Workspace, WorkspaceTask } from '../../../shared/types';
import type { Translator } from '../../../shared/i18n';
import { moveEditorTab, tabId, type EditorTabs } from '../github/useGitHubTabs';
import type { GitHubTabActions } from '../github/githubModel';
import { rememberCommand } from './recentCommands';
import {
	otherBufferIds,
	relativeFilePath,
	rightBufferIds,
	unmodifiedBufferIds
} from '../layout/tabActions';

// The command palette's commands (Ctrl+Shift+P). Titles are English and translated when shown.

/** The app actions that commands run. */
export interface CommandsCallbacks {
	save: () => void;
	showPanel: (value: Panel) => void;
	moveWorkspace: (offset: number) => void;
	run: (promise: Promise<unknown>) => void;
	focusEditor: () => void;
	focusFile?: () => void;
	editorTabs?: EditorTabs;
	closeGitHubTab?: () => void;
	githubTabActions?: GitHubTabActions;
	captureFocus: () => () => boolean;
	closeWorkspace: (id: string) => void;
	create: () => Promise<void>;
	createTerminal: () => Promise<void>;
	showFavorites: () => Promise<void>;
	showExplorer: () => void;
	openDebugger: () => void;
	runTask?: (task: WorkspaceTask) => void;
	rerunLastTask?: () => void;
	openFile: (path: string, onResult?: (opened: boolean) => void) => void;
	activate: (id: string) => void;
	toggleFavorite: () => void;
	/** Put a background workspace to sleep, from the workspace list. */
	sleepWorkspace: (id: string) => void;
	isFavorite: boolean;
	/** Whether the GitHub extension is on, which adds its command. */
	githubEnabled: boolean;
	/** Quick toggles for frequently adjusted editor settings. */
	quickSettings?: {
		toggleWordWrap: () => void;
		toggleRelativeLineNumbers: () => void;
		toggleCompactMode: () => void;
		toggleFormatOnSave: () => void;
		toggleStickyScroll: () => void;
		toggleInlayHints: () => void;
		toggleInlineGitBlame: () => void;
		toggleSidebar: () => void;
		cycleTheme: () => void;
	};
	/** Open workspace search seeded with the word or selection under the cursor. */
	searchWordUnderCursor?: () => void;
	/** Step to the next or previous match from the last workspace search. */
	stepSearchMatch?: (offset: 1 | -1) => void;
	/** Toggle pin on the currently open file. */
	togglePinCurrentFile?: () => void;
	/** Show git blame for the current line, or stage/unstage the current hunk. */
	gitBlame?: () => void;
	gitStageHunk?: (staged: boolean) => void;
}

/** Status bar label for an indentation, e.g. "Spaces: 4". */
export function indentationLabel(indentation: Indentation, t: Translator): string {
	return t(indentation.spaces ? 'Spaces: {size}' : 'Tab size: {size}', {
		size: indentation.size
	});
}

/** Commands that change the current file's indentation, offered when it is known. */
function indentationCommands(
	active: string,
	indentation: Indentation,
	run: (promise: Promise<unknown>) => void,
	focusEditor: () => void,
	t: Translator
): Item[] {
	// Every detail starts with "Indentation" so the status bar can filter to these commands.
	const detail = t('Indentation · Current: {current}', {
		current: indentationLabel(indentation, t)
	});
	const apply = (next: Indentation, rewrite = false): void => {
		run(window.nido.setIndentation(active, next, rewrite));
		focusEditor();
	};
	return [
		{
			key: '',
			title: 'Indent using spaces',
			detail,
			run: () => apply({ ...indentation, spaces: true })
		},
		{
			key: '',
			title: 'Indent using tabs',
			detail,
			run: () => apply({ ...indentation, spaces: false })
		},
		...[2, 4, 8].map((size) => ({
			key: '',
			id: `Indent width ${size}`,
			title: t('Indent width {size}', { size }),
			detail,
			run: () => apply({ ...indentation, size })
		})),
		{
			key: '',
			title: 'Convert indentation to spaces',
			detail: t('Indentation · Rewrite leading whitespace in this file'),
			run: () => apply({ ...indentation, spaces: true }, true)
		},
		{
			key: '',
			title: 'Convert indentation to tabs',
			detail: t('Indentation · Rewrite leading whitespace in this file'),
			run: () => apply({ ...indentation, spaces: false }, true)
		}
	];
}

/**
 * Commands kept off the recent list. The palette selects its first recent command, so after
 * one of these, Enter on the reopened palette would close or hide something.
 */
const unrepeatable = new Set([
	'Quit Nido',
	'Close workspace',
	'Close file',
	'Close other files',
	'Close files to the right',
	'Close unmodified files',
	'Minimize window',
	'Maximize or restore window'
]);

/** What the command groups below read and run. */
interface CommandContext {
	active: string;
	workspaceRoot: string;
	state: WorkspaceState;
	callbacks: CommandsCallbacks;
	/** The active workspace edits files, rather than being a standalone terminal. */
	editor: boolean;
	t: Translator;
}

/** `items` when `condition` holds, nothing otherwise. */
function when(condition: unknown, items: () => Item[]): Item[] {
	return condition ? items() : [];
}

/** A command that types `keys` into Neovim, then returns focus to the editor. */
function keysCommand(
	{ active, callbacks }: CommandContext,
	title: string,
	detail: string,
	keys: string
): Item {
	return {
		key: '',
		title,
		detail,
		run: () => {
			callbacks.run(window.nido.input(active, keys));
			callbacks.focusEditor();
		}
	};
}

/** Open, create or switch workspaces; available without a workspace too. */
function launchCommands({ callbacks }: CommandContext): Item[] {
	const { create, showPanel } = callbacks;
	return [
		{
			key: '',
			title: 'Connect to WSL',
			detail: 'Choose a Linux distribution and open a folder',
			run: () => void create()
		},
		{
			key: '',
			title: 'Extensions',
			detail: 'Manage language packs and other extensions · Ctrl+Shift+X',
			run: () => showPanel('extensions')
		},
		{
			key: 'w',
			title: 'Switch workspace',
			detail: 'Independent Neovim sessions',
			run: () => showPanel('workspaces')
		},
		{
			key: 'n',
			title: 'Open workspace',
			detail: 'Choose a project folder · Ctrl+Shift+N',
			run: () => void create()
		},
		{
			key: '',
			title: 'Open favorite workspace',
			detail: 'Choose a saved project · Ctrl+F in the folder picker',
			run: () => void callbacks.showFavorites()
		},
		{
			key: '',
			title: 'New terminal session',
			detail: 'Start a terminal-only session',
			run: () => void callbacks.createTerminal()
		}
	];
}

/** Favorites, Problems, Git, Time Machine and the Markdown preview of the active workspace. */
function overviewCommands(context: CommandContext): Item[] {
	const { state, callbacks, editor } = context;
	const { showPanel, focusEditor, githubTabActions } = callbacks;
	const namedFile = state.buffers.some((buffer) => buffer.id === state.current && buffer.name);
	return [
		{
			key: '',
			// One id for both titles, so the command stays recent after it toggles.
			id: 'Toggle workspace favorite',
			title: callbacks.isFavorite
				? 'Remove workspace from favorites'
				: 'Add workspace to favorites',
			detail: 'Keep this project within easy reach',
			run: () => {
				callbacks.toggleFavorite();
				focusEditor();
			}
		},
		{
			key: 'm',
			title: 'Problems',
			detail: 'Errors, warnings and hints · Ctrl+Shift+M',
			run: () => showPanel('problems')
		},
		{
			key: 'g',
			title: 'Source control',
			detail: 'Git changes, diff and commits · Ctrl+Shift+G',
			run: () => showPanel('git')
		},
		...when(editor, () => [
			{
				key: '',
				title: 'Git file history',
				detail: 'Browse commits and diffs for the current file',
				run: () => showPanel('fileHistory')
			},
			{
				key: '',
				title: 'Switch Git branch',
				detail: 'Switch or create a Git branch',
				run: () => showPanel('branches')
			},
			{
				key: '',
				title: 'Git worktrees',
				detail: 'Open, create and remove Git worktrees as workspaces',
				run: () => showPanel('worktrees')
			},
			{
				key: '',
				title: 'Git stashes',
				detail: 'List, create, pop and drop stashes',
				run: () => showPanel('stashes')
			},
			{
				key: '',
				title: 'Git stash push',
				detail: 'Save uncommitted changes to a new stash',
				run: () => {
					callbacks.run(window.nido.gitStashPush(context.active));
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Git stash pop latest',
				detail: 'Apply and remove the most recent stash',
				run: () => {
					callbacks.run(window.nido.gitStashApply(context.active, 'stash@{0}', true));
					focusEditor();
				}
			}
		]),
		...when(callbacks.githubEnabled && editor, () => [
			{
				key: 'G',
				title: 'GitHub',
				detail: 'Pull requests, reviews and issues',
				run: () => showPanel('github')
			}
		]),
		...(githubTabActions
			? [
					{
						key: '',
						title: 'Refresh GitHub tab',
						detail: 'Reload the issue or pull request in the current tab',
						run: () => {
							githubTabActions.refresh();
							focusEditor();
						}
					},
					{
						key: '',
						title: 'Open on GitHub',
						detail: 'Open the current issue or pull request in the browser',
						run: () => {
							githubTabActions.openInBrowser();
							focusEditor();
						}
					}
				]
			: []),
		...when(namedFile && editor, () => [
			{
				key: 'h',
				title: 'Time Machine',
				detail: 'Recover earlier edits · Ctrl+Shift+H',
				run: () => showPanel('history')
			},
			keysCommand(
				context,
				'Next merge conflict',
				'Jump to the next conflict marker in the file',
				"<Esc>:<C-u>lua require('nido_conflicts').jump(1)<CR>"
			),
			keysCommand(
				context,
				'Previous merge conflict',
				'Jump to the previous conflict marker in the file',
				"<Esc>:<C-u>lua require('nido_conflicts').jump(-1)<CR>"
			),
			keysCommand(
				context,
				'Accept current change (ours)',
				'Keep the current branch version of this conflict',
				"<Esc>:<C-u>lua require('nido_conflicts').resolve('ours')<CR>"
			),
			keysCommand(
				context,
				'Accept incoming change (theirs)',
				'Keep the incoming branch version of this conflict',
				"<Esc>:<C-u>lua require('nido_conflicts').resolve('theirs')<CR>"
			),
			keysCommand(
				context,
				'Accept both changes',
				'Keep both current and incoming versions of this conflict',
				"<Esc>:<C-u>lua require('nido_conflicts').resolve('both')<CR>"
			),
			keysCommand(context, 'Next Git change', ']c', '<Esc>]c'),
			keysCommand(context, 'Previous Git change', '[c', '<Esc>[c'),
			keysCommand(
				context,
				'Preview Git hunk at cursor',
				'Show inline diff preview for the hunk at the cursor · gh',
				'<Esc>gh'
			),
			keysCommand(
				context,
				'Revert Git hunk at cursor',
				'Restore the hunk at the cursor to HEAD',
				"<Esc>:<C-u>lua require('nido_git_signs').revert_hunk()<CR>"
			),
			...when(callbacks.gitStageHunk, () => [
				{
					key: '',
					title: 'Stage Git hunk at cursor',
					detail: 'Stage the change hunk containing the cursor',
					run: () => {
						callbacks.gitStageHunk!(false);
						focusEditor();
					}
				},
				{
					key: '',
					title: 'Unstage Git hunk at cursor',
					detail: 'Unstage the staged hunk containing the cursor',
					run: () => {
						callbacks.gitStageHunk!(true);
						focusEditor();
					}
				}
			]),
			...when(callbacks.gitBlame, () => [
				{
					key: '',
					title: 'Git blame line',
					detail: 'Show commit author, date and summary for the current line · gB',
					run: () => {
						callbacks.gitBlame!();
						focusEditor();
					}
				},
				{
					key: '',
					title: 'Toggle inline Git blame',
					detail: 'Show or hide inline Git blame annotations at the end of the line',
					run: () => {
						callbacks.quickSettings?.toggleInlineGitBlame();
						focusEditor();
					}
				}
			])
		]),
		...when(state.filetype === 'markdown', () => [
			{
				key: 'v',
				title: 'Markdown preview',
				detail: 'Preview current edits · Ctrl+Shift+V',
				run: () => showPanel('markdown')
			}
		])
	];
}

/** Comments, undo and redo, file tabs and the debug panel, in an editor workspace. */
function editingCommands(context: CommandContext): Item[] {
	const { active, state, callbacks } = context;
	const { run, focusEditor } = callbacks;
	const { editorTabs } = callbacks;
	const items = editorTabs?.items ?? state.buffers;
	const source = editorTabs?.selectedUrl ?? state.current;
	const index = items.findIndex((tab) => tabId(tab) === source);
	return [
		keysCommand(context, 'Toggle line comments', 'Ctrl+/', '<C-/>'),
		// Leave Insert or Visual mode first, where Ctrl+G means something else.
		keysCommand(context, 'Go to line', 'Ctrl+G', '<C-\\><C-n><C-g>'),
		keysCommand(context, 'Undo', 'Ctrl+Z', '<C-z>'),
		keysCommand(context, 'Redo', 'Ctrl+Shift+Z', '<C-S-z>'),
		{
			key: '',
			title: 'Reopen closed file',
			detail: 'Restore the last closed file and cursor · Ctrl+Shift+T',
			run: () => {
				run(window.nido.reopenBuffer(active));
				focusEditor();
			}
		},
		...([-1, 1] as const).flatMap((offset) => {
			const target = items[index + offset];
			return when(index >= 0 && target, () => [
				{
					key: '',
					title: offset < 0 ? 'Move file tab left' : 'Move file tab right',
					detail:
						offset < 0
							? 'Reorder file tabs · Ctrl+Shift+PageUp'
							: 'Reorder file tabs · Ctrl+Shift+PageDown',
					run: () => {
						run(moveEditorTab(active, editorTabs, source, tabId(target)));
						focusEditor();
					}
				}
			]);
		}),
		{
			key: 'D',
			title: 'Open debug panel',
			detail: 'Focus debugger',
			run: callbacks.openDebugger
		},
		{
			key: 'r',
			title: 'Run task',
			detail: 'Run a project script or task · Ctrl+Shift+B',
			run: () => callbacks.showPanel('tasks')
		},
		...when(callbacks.rerunLastTask, () => [
			{
				key: '',
				title: 'Re-run last task',
				detail: 'Run the most recent workspace task again',
				run: () => callbacks.rerunLastTask!()
			}
		]),
		{
			key: '|',
			title: 'Split editor right',
			detail: 'Open a vertical split · :vsplit',
			run: () => {
				run(window.nido.input(active, '<C-\\><C-n><C-w>v'));
				focusEditor();
			}
		},
		{
			key: '_',
			title: 'Split editor down',
			detail: 'Open a horizontal split · :split',
			run: () => {
				run(window.nido.input(active, '<C-\\><C-n><C-w>s'));
				focusEditor();
			}
		},
		keysCommand(
			context,
			'Close editor split',
			'Close the active split window · :close',
			'<C-\\><C-n><C-w>c'
		),
		keysCommand(
			context,
			'Close other editor splits',
			'Keep only the active split window · :only',
			'<C-\\><C-n><C-w>o'
		),
		keysCommand(
			context,
			'Equalize editor splits',
			'Resize all split windows equally · Ctrl+W =',
			'<C-\\><C-n><C-w>='
		)
	];
}

const debugCommandList: [string, string, DebugAction][] = [
	['Start / continue debugging', 'F5', 'start'],
	['Toggle breakpoint', 'F9', 'breakpoint'],
	['List breakpoints', '', 'listBreakpoints'],
	['Remove all breakpoints', '', 'clearBreakpoints'],
	['Step over', 'F10', 'over'],
	['Step into', 'F11', 'into'],
	['Step out', 'Shift+F11', 'out'],
	['Pause debugging', '', 'pause'],
	['Stop debugging', 'Shift+F5', 'stop']
];

function debugCommands({ active, callbacks }: CommandContext): Item[] {
	return debugCommandList.map(([title, detail, action]) => ({
		key: '',
		title,
		detail,
		run: () => {
			callbacks.run(window.nido.debug(active, action));
			callbacks.focusEditor();
		}
	}));
}

/** Indentation and line endings of the current file. */
function formatCommands(context: CommandContext): Item[] {
	const { active, state, callbacks, editor, t } = context;
	return [
		...when(state.indentation && editor, () =>
			indentationCommands(active, state.indentation!, callbacks.run, callbacks.focusEditor, t)
		),
		...(['LF', 'CRLF'] as const).map((format) => ({
			key: '',
			id: `Convert line endings to ${format}`,
			title: t('Convert line endings to {format}', { format }),
			detail: 'Normalize the current file · Save to apply to disk',
			run: () => {
				callbacks.run(window.nido.setLineEnding(active, format));
				callbacks.focusEditor();
			}
		}))
	];
}

const lspCommandList = [
	['Go to definition', 'F12 / gd', '<F12>'],
	['Find references', 'Shift+F12 / gr', '<S-F12>'],
	['Go to implementation', 'gI', 'gI'],
	['Go to type definition', 'gy', 'gy'],
	['Show documentation', 'K', 'K'],
	['Signature help', 'Ctrl+Shift+Space', '<C-S-Space>'],
	['Rename symbol', 'F2', '<F2>'],
	['Code actions', 'gra', 'gra'],
	['Format file', 'g=', 'g='],
	['Show diagnostic', 'gl', 'gl'],
	['Next diagnostic', ']d', ']d']
];

/** Rust's run and debug commands, and the language server's, for files that have them. */
function languageCommands(context: CommandContext): Item[] {
	const { state, t } = context;
	return [
		...when(state.filetype === 'rust', () =>
			[
				['Run Rust at cursor', 'gR'],
				['Debug Rust at cursor', 'gD']
			].map(([title, keys]) =>
				keysCommand(
					context,
					title,
					t('Main, test or test module · {keys}', { keys }),
					`<Esc>${keys}`
				)
			)
		),
		...when(state.lsp, () => [
			...lspCommandList.map(([title, detail, keys]) =>
				keysCommand(context, title, detail, `<Esc>${keys}`)
			),
			{
				key: '',
				title: 'Show incoming calls',
				detail: 'Call hierarchy · Alt+Shift+I',
				run: () => {
					context.callbacks.run(window.nido.callHierarchy(context.active, 'incoming'));
					context.callbacks.focusEditor();
				}
			},
			{
				key: '',
				title: 'Show outgoing calls',
				detail: 'Call hierarchy · Alt+Shift+O',
				run: () => {
					context.callbacks.run(window.nido.callHierarchy(context.active, 'outgoing'));
					context.callbacks.focusEditor();
				}
			},
			{
				key: '',
				title: 'Show supertypes',
				detail: 'Type hierarchy · gT',
				run: () => {
					context.callbacks.run(window.nido.typeHierarchy(context.active, 'supertypes'));
					context.callbacks.focusEditor();
				}
			},
			{
				key: '',
				title: 'Show subtypes',
				detail: 'Type hierarchy',
				run: () => {
					context.callbacks.run(window.nido.typeHierarchy(context.active, 'subtypes'));
					context.callbacks.focusEditor();
				}
			}
		])
	];
}

/** Finding files, symbols and text, and switching files. */
function navigationCommands({ active, callbacks, editor }: CommandContext): Item[] {
	const { showPanel, run, focusEditor } = callbacks;
	return [
		{
			key: 'f',
			title: 'Find file',
			detail: 'Search project filenames · Ctrl+P',
			run: () => showPanel('files')
		},
		...when(editor, () => [
			{
				key: 'o',
				title: 'Go to symbol in file',
				detail: 'Find functions, classes and methods · Ctrl+Shift+O',
				run: () => showPanel('symbols')
			},
			{
				key: 't',
				title: 'Go to symbol in workspace',
				detail: 'Search symbols across the project · Ctrl+Shift+Y',
				run: () => showPanel('workspaceSymbols')
			},
			{
				key: 's',
				title: 'Search in files',
				detail: 'Search project text · Ctrl+Shift+F',
				run: () => showPanel('search')
			},
			{
				key: 'S',
				title: 'Search word under cursor',
				detail: 'Grep the current word or selection across the project',
				run: () => callbacks.searchWordUnderCursor?.()
			},
			{
				key: '',
				title: 'Next search match',
				detail: 'Jump to the next result from the last search · Alt+N',
				run: () => callbacks.stepSearchMatch?.(1)
			},
			{
				key: '',
				title: 'Previous search match',
				detail: 'Jump to the previous result from the last search · Alt+P',
				run: () => callbacks.stepSearchMatch?.(-1)
			},
			{
				key: 'Tab',
				title: 'Switch to previous file',
				detail: 'Toggle between the two most recently used files',
				run: () => {
					run(window.nido.selectPreviousBuffer(active));
					focusEditor();
				}
			}
		]),
		{
			key: 'b',
			title: 'Switch file',
			detail: 'Open buffers in this workspace',
			run: () => showPanel('buffers')
		},
		...when(callbacks.togglePinCurrentFile !== undefined, () => [
			{
				key: '',
				title: 'Pinned files',
				detail: 'Quickly jump between pinned files',
				run: () => showPanel('pins')
			},
			{
				key: '',
				title: 'Pin or unpin current file',
				detail: 'Toggle the current file in your pinned list',
				run: () => {
					callbacks.togglePinCurrentFile!();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Jump list',
				detail: 'Browse recent cursor jump locations',
				run: () => showPanel('jumps')
			}
		]),
		{
			key: 'e',
			title: 'Focus explorer',
			detail: 'Navigate with j / k / h / l',
			run: callbacks.showExplorer
		}
	];
}

/** Saving, reordering and closing. */
function workspaceCommands({
	active,
	workspaceRoot,
	state,
	callbacks,
	editor
}: CommandContext): Item[] {
	const { run, focusEditor, moveWorkspace, closeGitHubTab } = callbacks;
	const currentBuffer = state.buffers.find((buffer) => buffer.id === state.current);
	const win = state.split?.groups[state.split.active - 1].win;
	const closeMany = (ids: number[]): void => {
		run(
			(async () => {
				for (const id of ids) {
					const closed = await window.nido.closeBuffer(active, id, win);
					if (!closed) {
						break;
					}
				}
			})()
		);
		focusEditor();
	};
	return [
		{
			// Space s searches in files; saving is Ctrl+S or :w.
			key: '',
			title: 'Save file',
			detail: ':w · Ctrl+S',
			run: () => {
				callbacks.save();
				focusEditor();
			}
		},
		...when(editor, () => [
			{
				key: '',
				title: 'Save all files',
				detail: 'Save every modified named file · Ctrl+Shift+S',
				run: () => {
					run(window.nido.saveAll(active));
					focusEditor();
				}
			}
		]),
		...when(editor && currentBuffer?.name, () => [
			{
				key: '',
				title: 'Copy relative file path',
				detail: 'Copy the current file path relative to the workspace',
				run: () => {
					run(
						window.nido.writeClipboard(
							relativeFilePath(workspaceRoot, currentBuffer!.name)
						)
					);
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Copy full file path',
				detail: 'Copy the full path of the current file',
				run: () => {
					run(window.nido.writeClipboard(currentBuffer!.name));
					focusEditor();
				}
			}
		]),
		{
			key: 'H',
			title: 'Move workspace left',
			detail: 'Reorder workspace tabs · Alt+Shift+PageUp',
			run: () => moveWorkspace(-1)
		},
		{
			key: 'L',
			title: 'Move workspace right',
			detail: 'Reorder workspace tabs · Alt+Shift+PageDown',
			run: () => moveWorkspace(1)
		},
		{
			key: 'x',
			title: 'Close workspace',
			detail: 'Prompts for unsaved changes',
			run: () => {
				focusEditor();
				callbacks.closeWorkspace(active);
			}
		},
		{
			key: 'd',
			id: 'Close file',
			title: closeGitHubTab ? 'Close tab' : 'Close file',
			detail: closeGitHubTab ? 'Close the current GitHub tab' : 'Prompts for unsaved changes',
			run: () => {
				if (closeGitHubTab) {
					closeGitHubTab();
				} else {
					run(window.nido.closeBuffer(active, state.current, win));
				}
				focusEditor();
			}
		},
		...when(editor && state.buffers.length > 1, () => [
			{
				key: '',
				title: 'Close other files',
				detail: 'Keep only the current tab open',
				run: () => closeMany(otherBufferIds(state.buffers, state.current))
			},
			...when(rightBufferIds(state.buffers, state.current).length > 0, () => [
				{
					key: '',
					title: 'Close files to the right',
					detail: 'Close tabs after the current file',
					run: () => closeMany(rightBufferIds(state.buffers, state.current))
				}
			]),
			...when(unmodifiedBufferIds(state.buffers).length > 0, () => [
				{
					key: '',
					title: 'Close unmodified files',
					detail: 'Close every tab without unsaved changes',
					run: () => closeMany(unmodifiedBufferIds(state.buffers))
				}
			])
		])
	];
}

/** Settings and the window; available without a workspace too. */
function windowCommands({ callbacks }: CommandContext): Item[] {
	const { run, focusEditor } = callbacks;
	const windowAction = (action: 'minimize' | 'maximize' | 'close') => () => {
		focusEditor();
		run(window.nido.windowAction(action));
	};
	return [
		{
			key: ',',
			title: 'Settings',
			detail: 'Editor font size and sidebar',
			run: () => callbacks.showPanel('settings')
		},
		{
			key: '?',
			title: 'Keyboard shortcuts',
			detail: 'Browse and search all Nido shortcuts',
			run: () => callbacks.showPanel('shortcuts')
		},
		...when(callbacks.quickSettings, () => [
			{
				key: '',
				title: 'Toggle word wrap',
				detail: 'Wrap or unwrap long lines in the editor',
				run: () => {
					callbacks.quickSettings!.toggleWordWrap();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Toggle relative line numbers',
				detail: 'Switch between relative and absolute line numbers',
				run: () => {
					callbacks.quickSettings!.toggleRelativeLineNumbers();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Toggle compact mode',
				detail: 'Reduce or restore tabs and status bar height',
				run: () => {
					callbacks.quickSettings!.toggleCompactMode();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Toggle format on save',
				detail: 'Enable or disable automatic formatting on save',
				run: () => {
					callbacks.quickSettings!.toggleFormatOnSave();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Toggle Sticky Scroll',
				detail: 'Show or hide enclosing scope headers',
				run: () => {
					callbacks.quickSettings!.toggleStickyScroll();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Toggle inlay hints',
				detail: 'Show or hide inline type and parameter hints',
				run: () => {
					callbacks.quickSettings!.toggleInlayHints();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Toggle file explorer',
				detail: 'Show or hide the file explorer sidebar',
				run: () => {
					callbacks.quickSettings!.toggleSidebar();
					focusEditor();
				}
			},
			{
				key: '',
				title: 'Cycle theme',
				detail: 'Switch to the next UI and editor theme',
				run: () => {
					callbacks.quickSettings!.cycleTheme();
					focusEditor();
				}
			}
		]),
		{
			key: '-',
			title: 'Minimize window',
			detail: 'Hide the window in the taskbar',
			run: windowAction('minimize')
		},
		{
			key: '+',
			title: 'Maximize or restore window',
			detail: 'Toggle between maximized and normal size',
			run: windowAction('maximize')
		},
		{
			key: 'q',
			title: 'Quit Nido',
			detail: 'Prompts for unsaved changes',
			run: windowAction('close')
		}
	];
}

/**
 * Every command for the current workspace and state, in the order the palette lists them.
 * Keys are the leader keys (Space then key).
 */
export function buildCommands(
	active: string,
	workspaces: Workspace[],
	state: WorkspaceState,
	callbacks: CommandsCallbacks,
	t: Translator
): Item[] {
	const activeWorkspace = workspaces.find((workspace) => workspace.id === active);
	const context: CommandContext = {
		active,
		workspaceRoot: activeWorkspace?.root ?? '',
		state,
		callbacks,
		editor: activeWorkspace?.kind !== 'terminal',
		t
	};
	return [
		...launchCommands(context),
		...when(active, () => [
			...overviewCommands(context),
			...when(context.editor, () => editingCommands(context)),
			...debugCommands(context),
			...formatCommands(context),
			...languageCommands(context),
			...navigationCommands(context),
			...workspaceCommands(context)
		]),
		...windowCommands(context)
	].map((command) => {
		// A command's id stays the same across languages and states; most use their title.
		const id = command.id ?? command.title;
		return {
			...command,
			id,
			title: t(command.title),
			detail: t(command.detail),
			run: () => {
				if (!unrepeatable.has(id)) {
					rememberCommand(id);
				}
				command.run();
			}
		};
	});
}
