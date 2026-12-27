// IPC handlers for opening, closing, restoring, sleeping and waking workspaces. The steps
// themselves live in ../workspace/; this file checks the renderer's arguments and wires them.
import { app } from 'electron';
import { join } from 'node:path';
import { Session } from '../session/session';
import { registerFavoriteHandlers } from './favoriteHandlers';
import { registerFolderBrowserHandlers } from './folderBrowserHandlers';
import type { TerminalShell } from '../../shared/types';
import type { HandlerDeps } from './handlers';
import type { LanguagePacks } from '../languagePacks/languagePacks';
import { validGitHubTabLayout, type SavedLayout } from '../workspace/persistence';
import type { GitHubTabLayout } from '../../shared/github';
import { LayoutCheckpoints } from '../workspace/layoutCheckpoints';
import { WorkspaceRegistry } from '../workspace/workspaceRegistry';
import type { WorkspaceContext } from '../workspace/workspaceContext';
import { WorkspaceStartup } from '../workspace/workspaceStartup';
import { sleepWorkspace, wakeWorkspace } from '../workspace/workspaceSleep';
import { closeWorkspace, prepareToQuit, quitOnWindowClose } from '../workspace/workspaceClosing';
import { createWorkspace, workspaceRoot } from '../workspace/workspaceCreation';
import { readWorkspaceSettings } from '../workspace/workspaceSettings';
import { discoverWorkspaceTasks } from '../tasks/tasks';

export function registerWorkspaceHandlers({
	window,
	sessions,
	state,
	neovimResources,
	languagePacks,
	send,
	handle,
	session,
	text,
	shellChoice,
	captureHistory,
	initialLayout
}: HandlerDeps & {
	languagePacks: Pick<LanguagePacks, 'load'>;
	handle: (name: string, action: (...args: unknown[]) => unknown) => void;
	session: (id: unknown) => Session;
	text: (value: unknown) => string;
	shellChoice: (value?: unknown) => TerminalShell;
	captureHistory: (session: Session) => Promise<void>;
	initialLayout?: Promise<SavedLayout>;
}): {
	prepareToQuit: () => Promise<boolean>;
	/** Reset workspace and checkpoint state before reloading the renderer after an update error. */
	recover: () => void;
	/** Files that sleeping workspaces had open, which they reopen when they wake. */
	sleepingFiles: () => string[];
	/** Tell each Neovim whether it is the selected workspace in a focused window. */
	syncFocus: () => void;
} {
	const layoutPath = join(app.getPath('userData'), 'workspaces.json');
	const registry = new WorkspaceRegistry(sessions, state, send, session);
	const context: WorkspaceContext = {
		window,
		state,
		registry,
		layout: new LayoutCheckpoints(window, state, registry, layoutPath, send),
		send,
		startSession: async (root, emit = registry.sessionSend, id, kind) =>
			Session.create(
				root,
				emit,
				neovimResources,
				kind === 'terminal'
					? { packs: [], disabled: [], errors: [] }
					: await languagePacks.load(),
				id,
				kind === 'terminal'
			),
		loadLanguagePacks: () => languagePacks.load(),
		captureHistory
	};
	const quit = (options?: { onBeforeStop?: () => void }): Promise<boolean> =>
		prepareToQuit(context, options);
	quitOnWindowClose(context, () =>
		quit({
			onBeforeStop: () => {
				if (!window.isDestroyed()) {
					(window as { hide?: () => void }).hide?.();
				}
			}
		})
	);
	const startup = new WorkspaceStartup(context, layoutPath, initialLayout);
	context.stopUnclaimed = () => startup.stopUnclaimed();

	registerFavoriteHandlers({ handle, text });
	registerFolderBrowserHandlers({ handle, text });

	handle('restore', async (shell) => startup.restore(shellChoice(shell)));

	handle('layout', (ids, selected, githubTabs = {}) => {
		if (
			!Array.isArray(ids) ||
			!ids.every((id) => typeof id === 'string') ||
			new Set(ids).size !== ids.length ||
			typeof selected !== 'string' ||
			(selected !== '' && !ids.includes(selected)) ||
			!githubTabs ||
			typeof githubTabs !== 'object' ||
			Array.isArray(githubTabs)
		) {
			throw new Error('Invalid workspace layout.');
		}
		const knownIds = ids.filter((id) => registry.known(id));
		const layouts = new Map<string, GitHubTabLayout>();
		for (const [id, tabs] of Object.entries(githubTabs)) {
			if (!ids.includes(id) || !validGitHubTabLayout(tabs)) {
				throw new Error('Invalid workspace layout.');
			}
			if (knownIds.includes(id)) {
				layouts.set(id, tabs);
			}
		}
		state.githubTabs = layouts;
		state.order = knownIds;
		state.active = knownIds.includes(selected)
			? selected
			: state.active && knownIds.includes(state.active)
				? state.active
				: knownIds[0] || '';
		syncFocus();
	});

	handle('create', async (path, kind = 'editor', shell) => {
		const selectedShell = shellChoice(shell);
		if (kind !== 'editor' && kind !== 'terminal') {
			throw new Error('Invalid session type.');
		}
		return createWorkspace(context, workspaceRoot(kind, path, text), kind, selectedShell);
	});

	handle('sleep', (id, resolve) => {
		const key = text(id);
		return registry.exclusive(key, () => sleepWorkspace(context, key, resolve === true));
	});

	handle('wake', (id) => {
		const key = text(id);
		return registry.exclusive(key, () => wakeWorkspace(context, key, () => session(key)));
	});

	handle('close', (id) => {
		const key = text(id);
		return registry.exclusive(key, () => closeWorkspace(context, key, () => session(key)));
	});

	handle('workspaceSettings', (id) => readWorkspaceSettings(session(id).workspace.root));
	handle('workspaceTasks', (id) => discoverWorkspaceTasks(session(id).workspace.root));

	function syncFocus(): void {
		const focused = !window.isDestroyed() && window.isFocused();
		for (const [id, s] of sessions) {
			s.setFocus(focused && id === state.active);
		}
	}
	window.on('focus', syncFocus);
	window.on('blur', syncFocus);

	const recover = (): void => {
		state.closing = false;
		state.restoration = undefined;
		state.active = '';
		state.order = [];
		state.githubTabs = undefined;
		registry.clear();
		context.layout.reset();
	};
	return {
		prepareToQuit: quit,
		recover,
		syncFocus,
		sleepingFiles: () => registry.sleepingFiles()
	};
}
