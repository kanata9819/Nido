import { clipboard, dialog, type BrowserWindow } from 'electron';
import type { Session } from '../session/session';
import { translate } from '../../shared/i18n';
import type { AppState } from './handlers';
import type { Handle } from './handle';
import {
	boolean,
	debugAction,
	indentation,
	integer,
	scrollDistance,
	shellChoice,
	text
} from './validation';

interface EditorHandlerDeps {
	window: BrowserWindow;
	state: AppState;
	handle: Handle;
	session: (id: unknown) => Session;
	/** Tell each Neovim whether it is the selected workspace in a focused window. */
	syncFocus: () => void;
}

/** IPC handlers for one workspace's editor: its grid, input, settings, tabs and navigation. */
export function registerEditorHandlers(deps: EditorHandlerDeps): void {
	registerGridHandlers(deps);
	registerInputHandlers(deps);
	registerSettingHandlers(deps);
	registerBufferHandlers(deps);
	registerNavigationHandlers(deps);
	registerToolHandlers(deps);
}

/** The editor's size, scrolling and terminals. */
function registerGridHandlers({ handle, session, syncFocus }: EditorHandlerDeps): void {
	handle('attach', async (id, columns, rows) => {
		await session(id).attach(integer(columns, 1000), integer(rows, 500));
		// A workspace that started or woke since the last focus change learns it now.
		syncFocus();
	});
	handle('resize', (id, columns, rows) =>
		session(id).resize(integer(columns, 1000), integer(rows, 500))
	);
	handle('prefetchScroll', (id, down, scrolling, both) =>
		session(id).prefetchScroll(down === true, scrolling === true, both === true)
	);
	handle('scroll', (id, lines, follow, pixel, columns = 0, win) => {
		scrollDistance(lines, pixel === true && win === undefined, columns);
		return session(id).scroll(
			lines as number,
			follow !== false,
			pixel === true,
			columns as number,
			win === undefined ? undefined : integer(win)
		);
	});
	handle('scrollToLine', (id, line, center) =>
		session(id).scrollToLine(integer(line, Number.MAX_SAFE_INTEGER), center === true)
	);
	handle('jumpSticky', (id, window, buffer, line) =>
		session(id).jumpSticky(integer(window), integer(buffer), integer(line))
	);
	handle('runTest', (id, row, column, debug) =>
		session(id).runTest(
			integer(row, 500),
			integer(column, 1000),
			boolean(debug, 'Invalid debug action')
		)
	);
	handle(
		'openTerminal',
		async (id, shell) => (await session(id).openTerminal(shellChoice(shell))).workspace
	);
	handle('restartTerminal', (id, shell) => {
		const s = session(id);
		if (s.workspace.kind !== 'terminal') {
			throw new Error('Not a terminal session.');
		}
		return s.startTerminal(shellChoice(shell));
	});
	handle('addTerminalShell', (id, shell) => session(id).addTerminalShell(shellChoice(shell)));
	handle('selectTerminalShell', (id, job) =>
		session(id).selectTerminalShell(integer(job, Number.MAX_SAFE_INTEGER))
	);
	handle('closeTerminalShell', (id, job) =>
		session(id).closeTerminalShell(integer(job, Number.MAX_SAFE_INTEGER))
	);
	handle('terminalCopyMode', (id) => session(id).enterCopyMode());
}

/** Keys, clicks, pastes and completion choices. */
function registerInputHandlers({ handle, session }: EditorHandlerDeps): void {
	handle('input', (id, keys, sticky) => {
		if (sticky === undefined) {
			return session(id).input(text(keys));
		}
		if (sticky === null || typeof sticky !== 'object') {
			throw new Error('Invalid Sticky Scroll coverage.');
		}
		const { window, buffer, rows } = sticky as Record<string, unknown>;
		return session(id).input(text(keys), {
			window: integer(window),
			buffer: integer(buffer),
			rows: integer(rows, 500)
		});
	});
	handle('inputMode', (id) => session(id).inputMode());
	handle('selectCompletion', (id, index) => {
		if (typeof index !== 'number') {
			throw new Error('Invalid completion index.');
		}
		return session(id).selectCompletion(integer(index + 1) - 1);
	});
	handle('click', (id, row, column) => {
		if (typeof row !== 'number' || typeof column !== 'number') {
			throw new Error('Invalid mouse position.');
		}
		return session(id).click(integer(row + 1, 500) - 1, integer(column + 1, 1000) - 1);
	});
	handle('hoverAt', (id, row, column) => {
		if (typeof row !== 'number' || typeof column !== 'number') {
			throw new Error('Invalid mouse position.');
		}
		return session(id).hoverAt(integer(row + 1, 500) - 1, integer(column + 1, 1000) - 1);
	});
	handle('clearHover', (id) => session(id).clearHover());
	handle('definitionAt', (id, row, column) => {
		if (typeof row !== 'number' || typeof column !== 'number') {
			throw new Error('Invalid mouse position.');
		}
		return session(id).definitionAt(integer(row + 1, 500) - 1, integer(column + 1, 1000) - 1);
	});
	handle('ctrlLinkAt', (id, row, column) => {
		if (typeof row !== 'number' || typeof column !== 'number') {
			throw new Error('Invalid mouse position.');
		}
		return session(id).ctrlLinkAt(integer(row + 1, 500) - 1, integer(column + 1, 1000) - 1);
	});
	handle('clearCtrlLink', (id) => session(id).clearCtrlLink());
	handle('codeActions', (id) => session(id).codeActions());
	handle('applyCodeAction', (id, index, generation) =>
		session(id).applyCodeAction(
			integer(index, Number.MAX_SAFE_INTEGER),
			integer(generation, Number.MAX_SAFE_INTEGER)
		)
	);
	handle('clearCodeActions', (id) => session(id).clearCodeActions());
	handle('clearSignatureHelp', (id) => session(id).clearSignatureHelp());
	handle('previewGitHunk', (id) => session(id).previewGitHunk());
	handle('clearGitHunkPreview', (id) => session(id).clearGitHunkPreview());
	handle('stepGitHunkPreview', (id, delta) => {
		if (delta !== -1 && delta !== 1) {
			throw new Error('Invalid hunk direction.');
		}
		return session(id).stepGitHunkPreview(delta);
	});
	handle('revertGitHunk', (id, line) =>
		session(id).revertGitHunk(
			line === undefined ? undefined : integer(line, Number.MAX_SAFE_INTEGER)
		)
	);
	handle('showGitBlameCard', (id) => session(id).showGitBlameCard());
	handle('clearGitBlameCard', (id) => session(id).clearGitBlameCard());
	handle('paste', (id, value) => session(id).paste(text(value)));
	handle('pasteClipboard', (id) => session(id).paste(() => clipboard.readText()));
}

/** Per-workspace editor settings and the current file's format. */
function registerSettingHandlers({ handle, session }: EditorHandlerDeps): void {
	const toggles = {
		clipboardSharing: ['Invalid clipboard setting.', (s, on) => s.setClipboardSharing(on)],
		relativeLineNumbers: [
			'Invalid line number setting.',
			(s, on) => s.setRelativeLineNumbers(on)
		],
		editorConfig: ['Invalid EditorConfig setting.', (s, on) => s.setEditorConfig(on)],
		wordWrap: ['Invalid word wrap setting.', (s, on) => s.setWordWrap(on)],
		methodSeparators: [
			'Invalid method separator setting.',
			(s, on) => s.setMethodSeparators(on)
		],
		inlayHints: ['Invalid inlay hints setting.', (s, on) => s.setInlayHints(on)],
		inlineGitBlame: ['Invalid inline Git blame setting.', (s, on) => s.setInlineGitBlame(on)]
	} satisfies Record<string, [string, (s: Session, enabled: boolean) => unknown]>;
	for (const [name, [message, apply]] of Object.entries(toggles)) {
		handle(name, (id, enabled) => apply(session(id), boolean(enabled, message)));
	}
	handle('setLineEnding', (id, format) => {
		if (format !== 'LF' && format !== 'CRLF') {
			throw new Error('Invalid line ending');
		}
		return session(id).setLineEnding(format);
	});
	handle('setIndentation', (id, value, rewrite) =>
		session(id).setIndentation(indentation(value), rewrite === true)
	);
}

/** File tabs: switching, reordering, reopening, closing and saving. */
function registerBufferHandlers({ window, state, handle, session }: EditorHandlerDeps): void {
	handle('selectBuffer', (id, buffer, win) =>
		session(id).selectBuffer(integer(buffer), win === undefined ? undefined : integer(win))
	);
	handle('selectAdjacentBuffer', (id, offset) => {
		if (offset !== -1 && offset !== 1) {
			throw new Error('Invalid tab direction.');
		}
		return session(id).selectAdjacentBuffer(offset);
	});
	handle('selectPreviousBuffer', (id) => session(id).selectPreviousBuffer());
	handle('moveBuffer', (id, buffer, target, win) =>
		session(id).moveBuffer(
			integer(buffer),
			integer(target),
			win === undefined ? undefined : integer(win)
		)
	);
	handle('reopenBuffer', (id) => session(id).reopenBuffer());
	// Close a tab, asking first whether to discard its unsaved changes. Resolves false when the
	// user keeps the tab.
	handle('closeBuffer', async (id, value, windowId) => {
		const s = session(id);
		const buffer = integer(value);
		const win = windowId === undefined ? undefined : integer(windowId);
		const shared = win && s.state.split?.groups.every((group) => group.tabs.includes(buffer));
		const reason = !shared && (await s.bufferCloseReason(buffer));
		if (reason && !(await confirmDiscard(window, state, reason))) {
			return false;
		}
		await s.closeBuffer(buffer, !!reason, win);
		return true;
	});
	handle('save', (id, format) => session(id).save(format === true));
	handle('saveAll', (id) => session(id).saveAll());
}

async function confirmDiscard(
	window: BrowserWindow,
	state: AppState,
	reason: 'terminal' | 'modified'
): Promise<boolean> {
	const t = (message: string): string => translate(state.language ?? 'en', message);
	const { response } = await dialog.showMessageBox(window, {
		type: 'warning',
		message:
			reason === 'terminal'
				? t('Stop the running terminal process and close this tab?')
				: t('Discard this file’s unsaved changes?'),
		buttons: [t('Cancel'), reason === 'terminal' ? t('Stop') : t('Discard')],
		defaultId: 0,
		cancelId: 0,
		noLink: true
	});
	return response === 1;
}

/** Symbols, references and problems, by their index in the list the renderer shows. */
function registerNavigationHandlers({ handle, session }: EditorHandlerDeps): void {
	handle('findSymbols', (id) => session(id).findSymbols());
	handle('jumpList', (id) => session(id).jumpList());
	handle('openJump', (id, path, line, column) =>
		session(id).openJump(
			text(path),
			line === undefined ? undefined : integer(line),
			column === undefined ? undefined : integer(column)
		)
	);
	handle('findWorkspaceSymbols', (id, query) =>
		session(id).findWorkspaceSymbols(query === undefined ? '' : text(query))
	);
	handle('openWorkspaceSymbol', (id, path, line, column) =>
		session(id).openWorkspaceSymbol(
			text(path),
			line === undefined ? undefined : integer(line),
			column === undefined ? undefined : integer(column)
		)
	);
	handle('cursorWord', (id) => session(id).cursorWord());
	handle('openSymbol', (id, index, version) =>
		session(id).openSymbol(integer(index), integer(version))
	);
	handle('resizeSplit', (id, win, width) =>
		session(id).resizeSplit(integer(win), integer(width, 1000))
	);
	handle('navigateWindow', (id, direction) => {
		if (direction !== 'h' && direction !== 'j' && direction !== 'k' && direction !== 'l') {
			throw new Error('Invalid window direction.');
		}
		return session(id).navigateWindow(direction);
	});
	handle('openReference', (id, index, version) =>
		session(id).openReference(integer(index), integer(version))
	);
	handle('callHierarchy', (id, direction) => {
		if (direction !== 'incoming' && direction !== 'outgoing') {
			throw new Error('Invalid call hierarchy direction.');
		}
		return session(id).callHierarchy(direction);
	});
	handle('typeHierarchy', (id, direction) => {
		if (direction !== 'supertypes' && direction !== 'subtypes') {
			throw new Error('Invalid type hierarchy direction.');
		}
		return session(id).typeHierarchy(direction);
	});
	handle('openProblem', (id, index, version) =>
		session(id).openProblem(integer(index), integer(version))
	);
	handle('previewReference', (id, index, version) =>
		session(id).previewReference(integer(index), integer(version))
	);
}

/** Markdown preview, syntax-colored previews and Run and Debug. */
function registerToolHandlers({ handle, session }: EditorHandlerDeps): void {
	handle('markdownPreview', (id, token) =>
		session(id).markdownPreview(token === undefined ? '' : text(token))
	);
	handle('highlightSources', (id, path, before, after) =>
		session(id).highlightSources(text(path), text(before), text(after))
	);
	handle('debug', (id, value, target) => {
		const action = debugAction(value);
		return session(id).debug(
			action,
			action === 'watch' || action === 'conditionalBreakpoint' || action === 'eval'
				? text(target)
				: ['launch', 'variable', 'frame', 'gotoBreakpoint', 'unwatch'].includes(action)
					? integer(target)
					: undefined
		);
	});
}
