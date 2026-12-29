import { isAltGraph } from './keyboard';
import { matchesChord, type CustomGlobalShortcuts } from './customKeybindings';
import { afterEditorClick } from '../editor/editorClick';
import { isCtrl, isOwnedByFocusedElement, isUnmodified, trapTabFocus } from './shortcutKeys';
import { useKeyboardModeQueue } from './useKeyboardModeQueue';
import { scrollPreview } from '../ui/scrollPreview';
import type { Panel, Item } from '../types';
import type { Workspace } from '../../../shared/types';
import type { EditorTabs } from '../github/useGitHubTabs';
import type { GitHubTabActions } from '../github/githubModel';
import {
	handleEditorShortcuts,
	handleEscape,
	handlePanelToggles,
	handleTerminalShortcuts,
	handleWorkspaceShortcuts,
	type Shortcut,
	type ShortcutContext
} from './shortcutHandlers';

/** What the shortcuts act on: app state and the actions they trigger. */
export interface UseKeyboardShortcutsParams {
	save: () => void;
	panel: Panel;
	leader: boolean;
	leaderKey?: string;
	error: string;
	/** Clears the error notice and hands focus back to the editor. */
	dismissError: () => void;
	focusEditor: () => void;
	captureFocus?: () => () => boolean;
	editorTabs?: EditorTabs;
	githubTabs?: {
		selected: boolean;
		step: (offset: -1 | 1) => boolean;
		actions: GitHubTabActions;
	};
	modal: React.RefObject<HTMLDivElement | null>;
	mode: React.MutableRefObject<Record<string, string>>;
	active: string;
	workspaces: Workspace[];
	nextWorkspace: (offset: number) => void;
	moveWorkspace: (offset: number) => void;
	showExplorer: () => void;
	showDebugger: () => void;
	closeReferences: () => void;
	toggleTerminal: () => void;
	restartShell: () => void;
	/** Put the focused terminal in copy mode. */
	terminalCopyMode: () => void;
	/** In the terminal panel: start, stop or switch shells. */
	terminalShell: (action: 'add' | 'close' | 'next' | 'previous') => void;
	/** Let the terminal panel cover the editor, or return it to its height. */
	toggleTerminalMaximized: () => void;
	create: () => Promise<void>;
	showPanel: (value: Panel) => void;
	commands: Item[];
	state: { buffers: { id: number }[]; current: number; filetype: string };
	run: (promise: Promise<unknown>) => void;
	setLeader: (value: boolean) => void;
	activate: (id: string) => void;
	stepSearchMatch?: (offset: 1 | -1) => void;
	customGlobalShortcuts?: CustomGlobalShortcuts;
}

/**
 * The window-wide keydown handler for Nido's shortcuts: the Space leader menu, Ctrl+Shift
 * shortcuts, tab and workspace switching, and Escape. Keys that depend on Neovim's mode wait
 * in useKeyboardModeQueue until the mode is known. The shortcuts themselves are in
 * shortcutHandlers.ts.
 */
export function useKeyboardShortcuts(
	params: UseKeyboardShortcutsParams
): (event: KeyboardEvent) => void {
	const { active, panel, leader, leaderKey = ' ', mode, run, workspaces, modal } = params;
	const { checkingMode, defer } = useKeyboardModeQueue({
		active,
		panel,
		leader,
		leaderKey,
		markdown: params.state.filetype === 'markdown',
		mode,
		run
	});
	const workspace = workspaces.find((w) => w.id === active);
	const context: ShortcutContext = { ...params, leaderKey, waking: !!workspace?.sleeping };

	return (event: KeyboardEvent): void => {
		const modePending = checkingMode();
		if (isOwnedByFocusedElement(event, modePending)) {
			return;
		}
		const altGraph = isAltGraph(event);
		const altGraphLeader =
			altGraph && !panel && (leader || (leaderKey === '\\' && event.key === '\\'));
		if (altGraph && !modePending && !altGraphLeader) {
			return;
		}
		const focusedElement = document.activeElement;
		if (
			focusedElement?.closest(
				'[data-watch-input], [data-breakpoint-condition-input], [data-debug-eval-input]'
			) &&
			event.key !== 'Escape' &&
			!/^F\d+$/.test(event.key) &&
			!(
				event.ctrlKey &&
				!event.shiftKey &&
				!event.altKey &&
				!event.metaKey &&
				['h', 'j', 'k', 'l'].includes(event.key.toLowerCase())
			)
		) {
			return;
		}
		const githubContent = focusedElement?.closest('[data-github-tab-content]');
		if (
			githubContent &&
			(focusedElement instanceof HTMLTextAreaElement ||
				(focusedElement?.closest('form') &&
					(event.key === 'Escape' || isCtrl(event, 'Enter'))))
		) {
			return;
		}
		const focusedInput = focusedElement?.getAttribute('data-editor-input');
		if (defer(event, focusedInput)) {
			return;
		}
		if (altGraph && !altGraphLeader) {
			return;
		}
		const shortcut: Shortcut = {
			event,
			key: event.key.toLowerCase(),
			consume: () => {
				event.preventDefault();
				event.stopPropagation();
			},
			focusedInput,
			githubFocused:
				!!params.githubTabs?.selected &&
				(!!githubContent || focusedElement === document.body),
			terminalFocused: focusedInput === 'terminal',
			isNormalMode: (mode.current[active] || 'normal') === 'normal',
			editorWorkspace: workspace?.kind !== 'terminal'
		};

		if (altGraphLeader) {
			handleEditorShortcuts(context, shortcut);
			return;
		}
		// Ctrl+* and Ctrl+# reach Neovim as plain * and # in Normal mode.
		if (focusedInput === 'editor' && shortcut.isNormalMode && isCtrl(event, '*', '#')) {
			shortcut.consume();
			run(afterEditorClick(active, () => window.nido.input(active, event.key)));
			return;
		}
		if (handleEscape(context, shortcut)) {
			return;
		}
		// While a panel is open, Tab stays inside it and other shortcuts are left to the panel.
		if (panel) {
			if (handlePanelToggles(context, shortcut)) {
				return;
			}
			if (modal.current && trapTabFocus(modal.current, event)) {
				shortcut.consume();
			}
			return;
		}
		if (!leader && params.customGlobalShortcuts) {
			for (const [id, chord] of Object.entries(params.customGlobalShortcuts)) {
				if (matchesChord(event, chord)) {
					const match = params.commands.find((c) => (c.id ?? c.title) === id);
					if (match) {
						shortcut.consume();
						if (!event.repeat) {
							match.run();
						}
						return;
					}
				}
			}
		}
		if (handlePanelToggles(context, shortcut)) {
			return;
		}
		if (handleWorkspaceShortcuts(context, shortcut)) {
			return;
		}
		if (shortcut.terminalFocused) {
			handleTerminalShortcuts(context, shortcut);
			return;
		}
		handleEditorShortcuts(context, shortcut);
		if (shortcut.githubFocused && !event.defaultPrevented) {
			const action = { r: 'refresh', b: 'openInBrowser', c: 'focusComment' } as const;
			if (isUnmodified(event) && Object.hasOwn(action, event.key)) {
				shortcut.consume();
				if (!event.repeat) {
					params.githubTabs?.actions[action[event.key as keyof typeof action]]();
				}
				return;
			}
			const preview = document.querySelector<HTMLElement>(
				'[data-github-tab-content]:not([hidden])'
			);
			if (preview && scrollPreview(event, preview)) {
				event.stopPropagation();
			}
		}
	};
}
