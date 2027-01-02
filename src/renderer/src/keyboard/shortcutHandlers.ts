// The shortcut handlers of useKeyboardShortcuts, one per group of keys. Each reads the app
// state and actions from a ShortcutContext and returns whether it handled the key.
import { moveEditorTab, tabId } from '../github/useGitHubTabs';
import type { Panel } from '../types';
import { isAltGraph } from './keyboard';
import { debugActionFor, debugKeys, isCtrl, isCtrlShift, isUnmodified } from './shortcutKeys';
import type { UseKeyboardShortcutsParams } from './useKeyboardShortcuts';

/** One key press and the focus state that decides which shortcut it triggers. */
export interface Shortcut {
	event: KeyboardEvent;
	/** The key in lower case. */
	key: string;
	/** Stop the key from reaching Neovim or the browser. */
	consume: () => void;
	/** 'editor' or 'terminal' when Neovim's input has focus. */
	focusedInput: string | null | undefined;
	githubFocused: boolean;
	terminalFocused: boolean;
	isNormalMode: boolean;
	/** The active workspace is an editor rather than a standalone terminal. */
	editorWorkspace: boolean;
}

/** What the handlers act on: the hook's parameters, and whether the selected workspace wakes. */
export interface ShortcutContext extends UseKeyboardShortcutsParams {
	leaderKey: string;
	waking: boolean;
}

/** Moves the current tab one place left or right, stopping at the ends. */
function moveCurrentBuffer(context: ShortcutContext, offset: -1 | 1): void {
	const { state, active, run, editorTabs } = context;
	const items = editorTabs?.items ?? state.buffers;
	const source = editorTabs?.selectedUrl ?? state.current;
	const index = items.findIndex((tab) => tabId(tab) === source);
	const target = items[index + offset];
	if (index >= 0 && target) {
		run(moveEditorTab(active, editorTabs, source, tabId(target)));
	}
}

/** Escape closes or leaves whatever has focus. Returns whether to stop handling the key. */
export function handleEscape(context: ShortcutContext, shortcut: Shortcut): boolean {
	const { event, consume, focusedInput, terminalFocused } = shortcut;
	const { panel, leader, error, closeReferences, dismissError, focusEditor, waking } = context;
	if (event.key !== 'Escape') {
		return false;
	}
	// The Git browser and the GitHub page handle Escape themselves, stepping back first.
	if (panel === 'git' || panel === 'github') {
		return true;
	}
	if (terminalFocused && !panel) {
		return true;
	}
	if (document.activeElement?.closest('[data-references-panel]')) {
		consume();
		closeReferences();
		return true;
	}
	if (error) {
		consume();
		dismissError();
		return true;
	}
	// While the selected workspace wakes, nothing has focus and its typing waits for it:
	// Escape is part of that typing, as in `ifoo<Esc>`.
	const idle =
		document.activeElement === document.body ||
		document.activeElement === document.documentElement;
	if (!panel && !leader && idle && waking) {
		return true;
	}
	if (panel && context.modal.current?.querySelector('[data-panel-locked]')) {
		consume();
		return true;
	}
	if (panel || leader || focusedInput !== 'editor') {
		consume();
		focusEditor();
		return true;
	}
	return false;
}

/** Panel toggles work even while another panel is open. Returns whether the key was handled. */
export function handlePanelToggles(context: ShortcutContext, shortcut: Shortcut): boolean {
	const { event, consume, focusedInput, terminalFocused, isNormalMode, editorWorkspace } =
		shortcut;
	const { active, panel, state, modal, focusEditor, showPanel } = context;
	if (panel && modal.current?.querySelector('[data-panel-locked]')) {
		return false;
	}
	const togglePanel = (value: Exclude<Panel, null>): void => {
		if (panel === value) {
			focusEditor();
		} else {
			showPanel(value);
		}
	};
	if (active && !terminalFocused && editorWorkspace && isCtrlShift(event, 'm')) {
		consume();
		togglePanel('problems');
		return true;
	}
	if (
		active &&
		!terminalFocused &&
		state.filetype === 'markdown' &&
		isCtrlShift(event, 'v') &&
		(!focusedInput ||
			(isNormalMode && !document.activeElement?.hasAttribute('data-nvim-command-active'))) &&
		(!panel || panel === 'markdown')
	) {
		consume();
		togglePanel('markdown');
		return true;
	}
	if (isCtrlShift(event, 'x')) {
		consume();
		if (!event.repeat) {
			togglePanel('extensions');
		}
		return true;
	}
	if (active && !terminalFocused && editorWorkspace && isCtrlShift(event, 'h')) {
		consume();
		if (!event.repeat) {
			togglePanel('history');
		}
		return true;
	}
	if (active && editorWorkspace && isCtrlShift(event, 'f')) {
		consume();
		if (!event.repeat) {
			showPanel('search');
		}
		return true;
	}
	if (active && !terminalFocused && editorWorkspace && isCtrlShift(event, 'o')) {
		consume();
		if (!event.repeat) {
			showPanel('symbols');
		}
		return true;
	}
	if (active && !terminalFocused && editorWorkspace && isCtrlShift(event, 'y')) {
		consume();
		if (!event.repeat) {
			showPanel('workspaceSymbols');
		}
		return true;
	}
	if (active && !terminalFocused && editorWorkspace && isCtrlShift(event, 'b')) {
		consume();
		if (!event.repeat) {
			showPanel('tasks');
		}
		return true;
	}
	return false;
}

/**
 * Shortcuts for tabs, the debugger, workspaces, the terminal and the main panels, available in
 * editors and terminals alike. Returns whether the key was handled.
 */
export function handleWorkspaceShortcuts(context: ShortcutContext, shortcut: Shortcut): boolean {
	const { event, key, consume, focusedInput, githubFocused, terminalFocused, editorWorkspace } =
		shortcut;
	const { active, workspaces, run, focusEditor, showPanel } = context;
	if (
		active &&
		event.altKey &&
		event.shiftKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		(key === 'pageup' || key === 'pagedown')
	) {
		consume();
		if (!event.repeat) {
			context.moveWorkspace(key === 'pageup' ? -1 : 1);
		}
		return true;
	}
	if (
		active &&
		!terminalFocused &&
		editorWorkspace &&
		isCtrlShift(event, 't', 'pageup', 'pagedown')
	) {
		consume();
		if (!event.repeat) {
			if (key === 't') {
				run(window.nido.reopenBuffer(active));
			} else {
				moveCurrentBuffer(context, key === 'pageup' ? -1 : 1);
			}
			focusEditor();
		}
		return true;
	}
	if (
		active &&
		editorWorkspace &&
		!terminalFocused &&
		isUnmodified(event) &&
		debugKeys.includes(event.key)
	) {
		consume();
		run(window.nido.debug(active, debugActionFor(event)));
		if (!document.activeElement?.closest('[data-debug-panel]')) {
			focusEditor();
		}
		return true;
	}
	if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === 'Tab') {
		consume();
		context.nextWorkspace(event.shiftKey ? -1 : 1);
		return true;
	}
	if (active && isCtrl(event, '@', '`')) {
		consume();
		context.toggleTerminal();
		return true;
	}
	// Ctrl+H/J/K/L move between Neovim splits first, then between the Explorer, debugger and editor.
	if (
		active &&
		editorWorkspace &&
		!terminalFocused &&
		event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey &&
		!event.metaKey &&
		['h', 'j', 'k', 'l'].includes(key) &&
		!document.activeElement?.hasAttribute('data-nvim-command-active') &&
		!(key === 'k' && focusedInput === 'editor' && !shortcut.isNormalMode)
	) {
		consume();
		const dir = key as 'h' | 'j' | 'k' | 'l';
		const inspector =
			dir === 'l' ? document.querySelector<HTMLElement>('[data-debug-inspector]') : null;
		const focusInspector = (): void =>
			(
				inspector?.querySelector<HTMLElement>(
					'[data-debug-variable][aria-selected="true"]'
				) ?? inspector?.querySelector('button')
			)?.focus();
		if (document.activeElement?.closest('[data-debug-inspector]')) {
			if (dir === 'j') {
				document
					.querySelector<HTMLElement>(
						'[data-debug-console] pre:not([hidden]), [data-debug-console]:has(pre[hidden]) button'
					)
					?.focus();
			} else if (dir !== 'l') {
				focusEditor();
			}
		} else if (focusedInput === 'editor' && !githubFocused) {
			const stillCurrent = context.captureFocus?.();
			context.run(
				window.nido.navigateWindow(active, dir).then((moved) => {
					if (moved || (stillCurrent && !stillCurrent())) {
						return;
					}
					if (dir === 'l' && inspector?.isConnected) {
						focusInspector();
					} else if (dir === 'h') {
						context.showExplorer();
					} else if (dir === 'j') {
						context.showDebugger();
					}
				})
			);
		} else if (
			dir === 'l' &&
			inspector &&
			document.activeElement?.closest('[data-debug-panel]')
		) {
			focusInspector();
		} else if (dir === 'h') {
			context.showExplorer();
		} else if (dir === 'j') {
			context.showDebugger();
		} else {
			focusEditor();
		}
		return true;
	}
	if (
		active &&
		!terminalFocused &&
		editorWorkspace &&
		event.altKey &&
		!event.ctrlKey &&
		!event.shiftKey &&
		!event.metaKey &&
		(key === 'n' || key === 'p')
	) {
		consume();
		if (!event.repeat) {
			context.stepSearchMatch?.(key === 'n' ? 1 : -1);
		}
		return true;
	}
	if (
		event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.shiftKey &&
		/^[1-9]$/.test(event.key)
	) {
		consume();
		const w = workspaces[Number(event.key) - 1];
		if (w) {
			context.activate(w.id);
		}
		return true;
	}
	if (isCtrlShift(event, 'n')) {
		consume();
		void context.create();
		return true;
	}
	if (isCtrlShift(event, 'p')) {
		consume();
		showPanel('commands');
		return true;
	}
	if (active && isCtrlShift(event, 'g')) {
		consume();
		showPanel('git');
		return true;
	}
	return false;
}

/** Shortcuts while an editor, not a terminal, has focus. */
export function handleEditorShortcuts(context: ShortcutContext, shortcut: Shortcut): void {
	const { event, key, consume, focusedInput, githubFocused, isNormalMode, editorWorkspace } =
		shortcut;
	const { active, leader, leaderKey, commands, state, showPanel } = context;
	const normalEditor = focusedInput === 'editor' && isNormalMode;
	if (
		editorWorkspace &&
		event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey &&
		!event.metaKey &&
		key === 'p' &&
		active &&
		(!focusedInput || isNormalMode || githubFocused)
	) {
		consume();
		showPanel('files');
		return;
	}
	if (editorWorkspace && active && focusedInput === 'editor' && isCtrl(event, '.')) {
		consume();
		if (!event.repeat) {
			context.run(window.nido.codeActions(active));
		}
		return;
	}
	if (
		editorWorkspace &&
		event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		key === 's' &&
		active
	) {
		consume();
		if (event.shiftKey) {
			context.run(window.nido.saveAll(active));
		} else {
			context.save();
		}
		return;
	}
	// After the leader key, the next key runs the command bound to it.
	if (leader) {
		consume();
		if (isUnmodified(event) || isAltGraph(event)) {
			if (event.key === leaderKey) {
				showPanel('commands');
			} else {
				commands.find((command) => command.key === event.key)?.run();
			}
		}
		return;
	}
	if (
		event.shiftKey &&
		isUnmodified(event) &&
		['H', 'L'].includes(event.key) &&
		(githubFocused || (normalEditor && state.buffers.length > 0))
	) {
		consume();
		const offset = event.key === 'H' ? -1 : 1;
		if (!context.githubTabs?.step(offset) && !githubFocused) {
			context.run(window.nido.selectAdjacentBuffer(active, offset));
		}
		return;
	}
	if (
		event.key === leaderKey &&
		(isUnmodified(event) || (leaderKey === '\\' && isAltGraph(event))) &&
		(normalEditor ||
			(githubFocused && (!document.activeElement?.matches('button') || leaderKey !== ' ')))
	) {
		consume();
		context.setLeader(true);
	}
}

/**
 * Shortcuts while a terminal has focus: restart its shell or enter copy mode, and in the
 * terminal panel start, close or switch shells and maximize the panel.
 */
export function handleTerminalShortcuts(context: ShortcutContext, shortcut: Shortcut): void {
	const { event, key, consume, editorWorkspace } = shortcut;
	if (editorWorkspace && isCtrlShift(event, 't', 'w', 'pageup', 'pagedown', 'enter')) {
		consume();
		if (!event.repeat) {
			if (key === 'enter') {
				context.toggleTerminalMaximized();
			} else {
				context.terminalShell(
					key === 't'
						? 'add'
						: key === 'w'
							? 'close'
							: key === 'pageup'
								? 'previous'
								: 'next'
				);
			}
		}
		return;
	}
	if (isCtrlShift(event, 'r')) {
		consume();
		if (!event.repeat) {
			context.restartShell();
		}
	}
	// Ctrl+Shift+C: copy mode, to move through the output with Vim keys and copy it.
	if (isCtrlShift(event, 'c')) {
		consume();
		if (!event.repeat) {
			context.terminalCopyMode();
		}
	}
}
