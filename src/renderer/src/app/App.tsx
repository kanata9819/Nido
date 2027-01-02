// Root component. It lays out the title bar, sidebar, editors, panels and status bar, and
// holds the active workspace and open panels. Most logic lives in hooks beside each feature,
// such as workspace/useWorkspaceSessions and keyboard/useKeyboardShortcuts; the editor area
// is drawn by EditorArea.tsx.
import { LanguageContext, useI18n } from '../i18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Notification from './Notification';
import NavigationRail from '../layout/NavigationRail';
import { useSessionSettings } from '../settings/useSessionSettings';
import Sidebar from '../explorer/Sidebar';
import { Panel as PanelComponent } from './Panel';
import WorkspacePanels from '../panels/WorkspacePanels';
import { useBottomPanels } from '../panels/useBottomPanels';
import { useWorkspaceActions } from '../workspace/useWorkspaceActions';
import StatusBar from '../layout/StatusBar';
import TitleBar from '../layout/TitleBar';
import { fileDecorations, type Decoration } from '../explorer/fileDecorations';
import { useEditorSettings, type EditorSettings } from '../settings/useEditorSettings';
import { useFavoriteWorkspaces } from '../workspace/useFavoriteWorkspaces';
import { useGitFileStatus } from '../git/useGitFileStatus';
import { useKeyboardShortcuts } from '../keyboard/useKeyboardShortcuts';
import { usePointerVisibility } from './usePointerVisibility';
import { initialSessionState, useWorkspaceSessions } from '../workspace/useWorkspaceSessions';
import {
	uiThemes,
	type NidoEvent,
	type Workspace,
	type WorkspaceSettings,
	type WorkspaceTask
} from '../../../shared/types';
import { getLastTask, setLastTask } from '../palette/lastTask';
import { onNidoEvent } from '../nidoEvents';
import {
	extractFileLocation,
	parentDirPath,
	resolveTerminalLinkPath
} from '../../../shared/terminalLinks';
import { relativeToRoot } from '../../../shared/wsl';

import type { WorkspaceState } from '../types';
import { useFocusGuard } from './useFocusGuard';
import { useInitializedEditors } from '../editor/useInitializedEditors';
import { afterEditorClick } from '../editor/editorClick';
import { useWorkspaceSleep } from '../workspace/useWorkspaceSleep';
import styles from './App.module.css';
import { OverlayMotionContext, useReducedMotion } from '../ui/overlayMotion';
import ErrorToast from './ErrorToast';
import { useErrorNotice } from './useErrorNotice';
import { useNativePreferences } from '../settings/useNativePreferences';
import { tabId } from '../github/useGitHubTabs';
import { usePalette } from '../palette/usePalette';
import EditorArea from './EditorArea';
import { useAppCommands } from './useAppCommands';
import { useSleepConfirmation } from './useSleepConfirmation';
import { useOverlayState } from './useOverlayState';
import { useAutoSave } from './useAutoSave';
import { useRequests } from './useRequests';
import { seedWorkspaceSearch, stepLastSearchMatch } from '../search/lastSearchState';
import { togglePinnedFile } from '../palette/pinnedFiles';
import { relativeFilePath } from '../layout/tabActions';
import type { GitHubTabActions } from '../github/githubModel';

// Provide the language and animation settings to every component.
export default function App(): React.JSX.Element {
	const settings = useEditorSettings();
	const reducedMotion = useReducedMotion();
	return (
		<LanguageContext value={settings.language}>
			<OverlayMotionContext value={settings.animations && !reducedMotion}>
				<AppContent settings={settings} />
			</OverlayMotionContext>
		</LanguageContext>
	);
}

/** The app's layout and the state that ties its parts together. */
function AppContent({ settings }: { settings: EditorSettings }): React.JSX.Element {
	const t = useI18n();
	const appRef = useRef<HTMLDivElement>(null);
	usePointerVisibility(appRef);
	const overlays = useOverlayState();
	const { leader, setLeader, dismissLeader, focusTick, requestEditorFocus } = overlays;
	const { notice: errorNotice, error, dismissError, report } = useErrorNotice();
	const closeError = useCallback((): void => {
		dismissError();
		requestEditorFocus();
	}, [dismissError, requestEditorFocus]);

	// Open workspaces, the active workspace ID, and per-workspace state such as the cursor and buffers.
	const {
		workspaces,
		setWorkspaces,
		active,
		setActive,
		states,
		positions,
		mode,
		activeBuffers,
		githubTabs,
		restoring,
		forgetSession
	} = useWorkspaceSessions(report);
	const { initializedEditors, finishEditorLoading, forgetEditor } = useInitializedEditors();
	const sleep = useWorkspaceSleep({
		workspaces,
		setWorkspaces,
		active,
		restoring,
		replayInput: !settings.githubEnabled || !githubTabs.selectedUrl,
		forgetEditor,
		forgetSession,
		report
	});
	// Sleeping workspaces have no Neovim, so they get no editor, explorer or settings yet.
	const awakeWorkspaces = useMemo(() => workspaces.filter((w) => !w.sleeping), [workspaces]);
	const favorites = useFavoriteWorkspaces(report);
	const favoriteBusy = !favorites.ready || favorites.busy;
	const { sidebar, setSidebar, formatOnSave } = settings;
	useNativePreferences(settings, report);
	const [rawWorkspaceOverrides, setRawWorkspaceOverrides] = useState<
		Record<string, WorkspaceSettings>
	>({});
	const loadedOverridesRef = useRef(new Set<string>());
	const workspaceOverrides = useMemo(() => {
		const awakeIds = new Set(
			awakeWorkspaces.filter((w) => w.kind !== 'terminal').map((w) => w.id)
		);
		const next: Record<string, WorkspaceSettings> = {};
		for (const [id, value] of Object.entries(rawWorkspaceOverrides)) {
			if (awakeIds.has(id)) {
				next[id] = value;
			}
		}
		return next;
	}, [awakeWorkspaces, rawWorkspaceOverrides]);
	useEffect(() => {
		const awakeIds = new Set(
			awakeWorkspaces.filter((w) => w.kind !== 'terminal').map((w) => w.id)
		);
		for (const id of loadedOverridesRef.current) {
			if (!awakeIds.has(id)) {
				loadedOverridesRef.current.delete(id);
			}
		}
		for (const id of awakeIds) {
			if (loadedOverridesRef.current.has(id)) {
				continue;
			}
			loadedOverridesRef.current.add(id);
			void window.nido
				.workspaceSettings(id)
				.then((loaded) => {
					setRawWorkspaceOverrides((cur) => ({ ...cur, [id]: loaded }));
				})
				.catch(() => {
					loadedOverridesRef.current.delete(id);
				});
		}
	}, [awakeWorkspaces]);
	useEffect(() => {
		return onNidoEvent((event) => {
			if (event.type !== 'filesChanged' && event.type !== 'directoryChanged') {
				return;
			}
			if (
				event.type === 'directoryChanged' &&
				!event.paths.some((p) => {
					const normalized = p.replaceAll('\\', '/');
					return (
						normalized === '' ||
						normalized === '.nido' ||
						normalized.startsWith('.nido/')
					);
				})
			) {
				return;
			}
			void window.nido
				.workspaceSettings(event.id)
				.then((loaded) => {
					setRawWorkspaceOverrides((cur) => ({ ...cur, [event.id]: loaded }));
				})
				.catch(() => {});
		});
	}, []);

	useSessionSettings(awakeWorkspaces, settings, report, workspaceOverrides);
	const { showFile, showTab, closeTab } = githubTabs;
	const { setMarkdownVisible, toggleMarkdown, requestMarkdownFocus } = overlays;
	const toggleMarkdownPreview = useCallback((): void => {
		if (settings.githubEnabled && githubTabs.selectedUrl) {
			showFile();
			setMarkdownVisible(true);
			requestMarkdownFocus();
			requestEditorFocus();
		} else {
			toggleMarkdown();
		}
	}, [
		settings.githubEnabled,
		githubTabs.selectedUrl,
		showFile,
		setMarkdownVisible,
		requestMarkdownFocus,
		requestEditorFocus,
		toggleMarkdown
	]);
	const palette = usePalette({
		active,
		report,
		onShow: dismissLeader,
		toggleMarkdown: toggleMarkdownPreview
	});
	const { panel, closePanel, showPanel, query } = palette;

	const modal = useRef<HTMLDivElement>(null);
	const state = states[active] || initialSessionState;
	const editorTabs = settings.githubEnabled ? githubTabs.editorTabs : undefined;
	const selectedGitHubUrl = editorTabs?.selectedUrl;
	const githubTabActionsRef = useRef<GitHubTabActions>(null);
	const githubTabActions = useMemo<GitHubTabActions>(
		() => ({
			refresh: () => githubTabActionsRef.current?.refresh(),
			openInBrowser: () => githubTabActionsRef.current?.openInBrowser(),
			focusComment: () => githubTabActionsRef.current?.focusComment()
		}),
		[]
	);
	const workspace = workspaces.find((w) => w.id === active);
	const { decorations: gitFiles, branch } = useGitFileStatus(
		workspace?.sleeping ? '' : active,
		state.buffers
	);
	const explorerVisible = sidebar && !!workspace && workspace.kind !== 'terminal';
	// Editing the Quick Open query starts a new interaction in the same input.
	const captureFocus = useFocusGuard(active, panel === 'files' ? query : undefined);
	const decorations = useMemo(
		() => fileDecorations(workspace?.root || '', gitFiles, state.diagnostics, state.problems),
		[workspace?.root, gitFiles, state.diagnostics, state.problems]
	);
	// Close any overlay and return focus to the editor.
	const focusEditor = useCallback((): void => {
		closePanel();
		setLeader(false);
		requestEditorFocus();
		if (panel === 'extensions' && !active) {
			requestAnimationFrame(() =>
				document.querySelector<HTMLElement>('[data-extensions-trigger]')?.focus()
			);
		}
	}, [panel, active, closePanel, setLeader, requestEditorFocus]);
	const focusFile = useCallback((): void => {
		showFile();
		focusEditor();
	}, [showFile, focusEditor]);
	const closeMarkdown = useCallback((): void => {
		setMarkdownVisible(false);
		focusEditor();
	}, [setMarkdownVisible, focusEditor]);
	const { run, runThenFocus } = useRequests({ report, captureFocus, focusEditor: focusFile });
	const closeSelectedGitHubTab = useCallback((): void => {
		if (selectedGitHubUrl) {
			closeTab(selectedGitHubUrl);
		}
	}, [selectedGitHubUrl, closeTab]);

	/** Follow the displayed order while leaving file-to-file moves to Neovim. */
	function stepGitHubTab(offset: -1 | 1): boolean {
		if (!editorTabs) {
			return false;
		}
		const { items } = editorTabs;
		const { current } = state;
		const index = items.findIndex((tab) => tabId(tab) === (selectedGitHubUrl ?? current));
		if (index < 0) {
			return false;
		}
		const tab = items[(index + offset + items.length) % items.length];
		if ('url' in tab) {
			showTab(tab);
			focusEditor();
			return true;
		}
		if (selectedGitHubUrl) {
			if (tab.id !== current) {
				run(window.nido.selectBuffer(active, tab.id));
			}
			focusFile();
			return true;
		}
		return false;
	}

	const panels = useBottomPanels({
		active,
		workspace,
		state,
		terminalShell: settings.terminalShell,
		setWorkspaces,
		focusEditor,
		captureFocus,
		dismissLeader,
		closeOverlay: () => {
			setLeader(false);
			closePanel();
		},
		run
	});

	const actions = useWorkspaceActions({
		workspaces,
		active,
		restoring,
		folderPickerOpen: panel === 'folders',
		terminalShell: settings.terminalShell,
		setWorkspaces,
		setActive,
		focusEditor,
		requestEditorFocus,
		captureFocus,
		dismissLeader,
		showFolders: palette.showFolders,
		closeOverlay: closePanel,
		report,
		run
	});
	const creating = actions.creating || restoring;
	const workspacesRef = useRef(workspaces);
	const restoringRef = useRef(restoring);
	useLayoutEffect(() => {
		workspacesRef.current = workspaces;
		restoringRef.current = restoring;
	}, [workspaces, restoring]);

	const queuedTargetsRef = useRef<Extract<NidoEvent, { type: 'openTarget' }>['target'][]>([]);
	const drainingTargetsRef = useRef(false);
	const drainTargets = useCallback(async (): Promise<void> => {
		if (restoringRef.current || drainingTargetsRef.current) {
			return;
		}
		drainingTargetsRef.current = true;
		try {
			while (queuedTargetsRef.current.length > 0 && !restoringRef.current) {
				const target = queuedTargetsRef.current.shift()!;
				const normalizePath = (value: string): string =>
					value.replaceAll('\\', '/').replace(/\/+$/, '');
				const samePath = (a: string, b: string): boolean =>
					normalizePath(a).toLowerCase() === normalizePath(b).toLowerCase();
				const editorWorkspaces = workspacesRef.current.filter(
					(ws) => (ws.kind || 'editor') === 'editor'
				);
				if (target.directory) {
					const existing = editorWorkspaces.find((ws) => samePath(ws.root, target.path));
					if (existing) {
						actions.activate(existing.id);
					} else {
						const created = await actions.openWorkspace(target.path, 'editor');
						if (created) {
							workspacesRef.current = [...workspacesRef.current, created];
						}
					}
					continue;
				}
				const matched = editorWorkspaces.find(
					(ws) => relativeToRoot(ws.root, target.path) !== undefined
				);
				if (matched) {
					const rel = relativeToRoot(matched.root, target.path)!;
					if (matched.sleeping) {
						try {
							const { workspace: woke } = await window.nido.wakeWorkspace(matched.id);
							setWorkspaces((old) =>
								old.map((w) =>
									w.id === matched.id ? { ...w, ...woke, sleeping: false } : w
								)
							);
							workspacesRef.current = workspacesRef.current.map((w) =>
								w.id === matched.id ? { ...w, ...woke, sleeping: false } : w
							);
						} catch {
							continue;
						}
					}
					actions.activate(matched.id);
					runThenFocus(() =>
						window.nido.openFile(matched.id, rel, target.line, target.column)
					);
					continue;
				}
				const dir = parentDirPath(target.path);
				const created = await actions.openWorkspace(dir, 'editor');
				if (created) {
					workspacesRef.current = [...workspacesRef.current, created];
					const rel = relativeFilePath(created.root, target.path);
					runThenFocus(() =>
						window.nido.openFile(created.id, rel, target.line, target.column)
					);
				}
			}
		} finally {
			drainingTargetsRef.current = false;
		}
	}, [actions, runThenFocus, setWorkspaces]);

	useEffect(() => {
		if (!restoring && queuedTargetsRef.current.length > 0) {
			void drainTargets();
		}
	}, [restoring, drainTargets]);

	useEffect(() => {
		return onNidoEvent((event) => {
			if (event.type === 'openTarget') {
				queuedTargetsRef.current.push(event.target);
				void drainTargets();
			} else if (event.type === 'terminalLink') {
				const loc = extractFileLocation(event.text, event.column);
				if (!loc) {
					return;
				}
				const owner = workspacesRef.current.find(
					(ws) =>
						(ws.kind || 'editor') === 'editor' &&
						(ws.terminalId === event.id || ws.id === event.id)
				);
				if (!owner) {
					return;
				}
				const rel = resolveTerminalLinkPath(owner.root, loc.path);
				if (!rel) {
					return;
				}
				actions.activate(owner.id);
				runThenFocus(() => window.nido.openFile(owner.id, rel, loc.line, loc.column));
			}
		});
	}, [actions, drainTargets, runThenFocus]);
	const { requestSleep, confirmation } = useSleepConfirmation({
		workspaces,
		panel,
		sleep: sleep.sleep,
		run,
		report
	});

	const openFile = useCallback(
		(path: string, onResult?: (opened: boolean) => void): void =>
			runThenFocus(async () => {
				try {
					await window.nido.openFile(active, path);
				} catch (error) {
					onResult?.(false);
					throw error;
				}
				onResult?.(true);
			}),
		[active, runThenFocus]
	);
	const openFiles = useCallback((): void => showPanel('files'), [showPanel]);

	/** Show the explorer and focus it. */
	const showExplorer = useCallback((): void => {
		if (workspace?.kind === 'terminal') {
			focusEditor();
			return;
		}
		setLeader(false);
		closePanel();
		setSidebar(true);
		requestAnimationFrame(() =>
			document.querySelector<HTMLElement>('aside:not([hidden]) [role="tree"]')?.focus()
		);
	}, [workspace?.kind, focusEditor, setLeader, closePanel, setSidebar]);

	const activeOverride = workspaceOverrides[active];
	const effectiveFormatOnSave = activeOverride?.formatOnSave ?? formatOnSave;
	const effectiveAutoSave = activeOverride?.autoSave ?? settings.autoSave;

	/** Save the current file, formatting it first when format on save is on. */
	const save = useCallback(
		(): void =>
			run(afterEditorClick(active, () => window.nido.save(active, effectiveFormatOnSave))),
		[active, effectiveFormatOnSave, run]
	);
	const hasModifiedNamedBuffers = useMemo(
		() => state.buffers.some((buffer) => buffer.modified && !!buffer.name),
		[state.buffers]
	);
	useAutoSave({
		autoSave: effectiveAutoSave,
		active,
		workspace,
		hasModifiedNamedBuffers
	});
	const searchWordUnderCursor = useCallback((): void => {
		if (!active) {
			return;
		}
		const stillCurrent = captureFocus();
		run(
			window.nido.cursorWord(active).then((word) => {
				if (!stillCurrent()) {
					return;
				}
				if (word) {
					seedWorkspaceSearch(active, word);
				}
				showPanel('search');
			})
		);
	}, [active, captureFocus, run, showPanel]);
	const stepSearchMatch = useCallback(
		(offset: 1 | -1): void => {
			if (!active) {
				return;
			}
			const stillCurrent = captureFocus();
			run(
				stepLastSearchMatch(active, offset).then((jumped) => {
					if (jumped && stillCurrent()) {
						focusFile();
					}
				})
			);
		},
		[active, captureFocus, run, focusFile]
	);
	const toggleFavorite = useCallback((): void => {
		if (workspace) {
			favorites.toggleFavorite(workspace);
		}
	}, [workspace, favorites]);
	const isFavorite = useMemo(
		() =>
			favorites.favorites.some(
				(f) => f.root === workspace?.root && f.kind === (workspace?.kind || 'editor')
			),
		[favorites.favorites, workspace?.root, workspace?.kind]
	);
	const {
		setWordWrap,
		setRelativeLineNumbers,
		setCompactMode,
		setFormatOnSave,
		setStickyScroll,
		setInlayHints,
		setInlineGitBlame,
		setTheme
	} = settings;
	const quickSettings = useMemo(
		() => ({
			toggleWordWrap: () => setWordWrap((value) => !value),
			toggleRelativeLineNumbers: () => setRelativeLineNumbers((value) => !value),
			toggleCompactMode: () => setCompactMode((value) => !value),
			toggleFormatOnSave: () => setFormatOnSave((value) => !value),
			toggleStickyScroll: () => setStickyScroll((value) => !value),
			toggleInlayHints: () => setInlayHints((value) => !value),
			toggleInlineGitBlame: () => setInlineGitBlame((value) => !value),
			toggleSidebar: () => setSidebar((value) => !value),
			cycleTheme: () =>
				setTheme(
					(current) =>
						uiThemes[(uiThemes.indexOf(current) + 1) % uiThemes.length] ?? 'dark'
				)
		}),
		[
			setWordWrap,
			setRelativeLineNumbers,
			setCompactMode,
			setFormatOnSave,
			setStickyScroll,
			setInlayHints,
			setInlineGitBlame,
			setSidebar,
			setTheme
		]
	);
	const positionsRef = useRef(positions);
	useLayoutEffect(() => {
		positionsRef.current = positions;
	}, [positions]);
	const workspaceRoot = workspace?.root ?? '';
	const currentBufferName =
		state.buffers.find((buffer) => buffer.id === state.current)?.name ?? '';
	const gitBlame = useCallback((): void => {
		if (!active) {
			return;
		}
		run(window.nido.showGitBlameCard(active));
	}, [active, run]);
	const gitStageHunk = useCallback(
		(staged: boolean): void => {
			if (!active || !workspaceRoot || !currentBufferName) {
				return;
			}
			const line = positionsRef.current.get(active)?.line ?? 1;
			run(window.nido.gitStageHunk(active, currentBufferName, line, staged));
		},
		[active, workspaceRoot, currentBufferName, run]
	);

	const { openDebugger, runInTerminal } = panels;
	const togglePinCurrentFile = useCallback((): void => {
		if (!workspaceRoot || !currentBufferName) {
			return;
		}
		const rel = relativeToRoot(workspaceRoot, currentBufferName);
		if (!rel) {
			return;
		}
		togglePinnedFile(workspaceRoot, rel);
	}, [workspaceRoot, currentBufferName]);

	const commandCallbacks = useMemo(
		() => ({
			create: actions.create,
			createTerminal: actions.createTerminal,
			showFavorites: actions.showFavorites,
			activate: actions.activate,
			moveWorkspace: actions.moveWorkspace,
			reorderWorkspace: actions.reorderWorkspace,
			closeWorkspace: actions.closeWorkspace,
			save,
			showPanel,
			run,
			focusEditor,
			focusFile,
			editorTabs,
			closeGitHubTab: selectedGitHubUrl ? closeSelectedGitHubTab : undefined,
			githubTabActions: selectedGitHubUrl ? githubTabActions : undefined,
			captureFocus,
			showExplorer,
			openDebugger,
			runTask: (task: WorkspaceTask) => {
				if (workspaceRoot) {
					setLastTask(workspaceRoot, task);
				}
				runInTerminal(task.command);
			},
			rerunLastTask: () => {
				const last = workspaceRoot ? getLastTask(workspaceRoot) : undefined;
				if (last) {
					runInTerminal(last.command);
				} else {
					showPanel('tasks');
				}
			},
			openFile,
			toggleFavorite,
			sleepWorkspace: requestSleep,
			isFavorite,
			githubEnabled: settings.githubEnabled,
			quickSettings,
			searchWordUnderCursor,
			stepSearchMatch,
			togglePinCurrentFile: workspace?.kind !== 'terminal' ? togglePinCurrentFile : undefined,
			gitBlame,
			gitStageHunk
		}),
		[
			actions.create,
			actions.createTerminal,
			actions.showFavorites,
			actions.activate,
			actions.moveWorkspace,
			actions.reorderWorkspace,
			actions.closeWorkspace,
			save,
			showPanel,
			run,
			focusEditor,
			focusFile,
			editorTabs,
			selectedGitHubUrl,
			closeSelectedGitHubTab,
			githubTabActions,
			captureFocus,
			showExplorer,
			openDebugger,
			runInTerminal,
			workspaceRoot,
			openFile,
			toggleFavorite,
			requestSleep,
			isFavorite,
			settings.githubEnabled,
			quickSettings,
			searchWordUnderCursor,
			stepSearchMatch,
			togglePinCurrentFile,
			workspace?.kind,
			gitBlame,
			gitStageHunk
		]
	);
	const { commands, filtered } = useAppCommands({
		active,
		panel,
		leader,
		workspaces,
		fileList: palette.fileList,
		state: { ...state, buffers: activeBuffers },
		query,
		runThenFocus,
		callbacks: commandCallbacks,
		customLeaderBindings: settings.customLeaderBindings,
		leaderKey: settings.leaderKey,
		hasCustomGlobalShortcuts: Object.keys(settings.customGlobalShortcuts).length > 0
	});
	const commandTitles = useMemo(
		() => new Set(commands.map((command) => command.id ?? command.title)),
		[commands]
	);

	const { create: createWorkspaceAction, openWorkspace: openWorkspaceAction } = actions;
	const { setQuery: setPaletteQuery } = palette;
	const { showTab: showGitHubTab } = githubTabs;
	const handleOpenWorkspace = useCallback(
		async (path: string, kind: 'editor' | 'terminal'): Promise<void> => {
			await openWorkspaceAction(path, kind);
		},
		[openWorkspaceAction]
	);
	const handleStatusConnect = useCallback(
		() => void createWorkspaceAction(),
		[createWorkspaceAction]
	);
	const handleStatusSearch = useCallback(
		(key: string) => {
			run(window.nido.input(active, '<Esc>' + key));
			focusEditor();
		},
		[run, active, focusEditor]
	);
	const handleStatusBranch = useCallback(() => showPanel('git'), [showPanel]);
	const handleStatusLineEnding = useCallback(
		(format: 'LF' | 'CRLF') => {
			run(window.nido.setLineEnding(active, format));
			focusEditor();
		},
		[run, active, focusEditor]
	);
	const handleStatusIndentation = useCallback(() => {
		// The palette lists the indentation commands, so the keyboard reaches them too.
		showPanel('commands');
		setPaletteQuery(t('Indentation'));
	}, [showPanel, setPaletteQuery, t]);
	const handleOpenGitHubTab = useCallback(
		(kind: 'pr' | 'issue', item: { url: string; number: number; title: string }) => {
			showGitHubTab({ kind, url: item.url, number: item.number, title: item.title });
			focusEditor();
		},
		[showGitHubTab, focusEditor]
	);

	// The terminal of the selected workspace: itself for a shell, else the one it opened.
	const terminalId = workspace?.kind === 'terminal' ? active : workspace?.terminalId;
	const keydown = useKeyboardShortcuts({
		save,
		captureFocus,
		editorTabs,
		githubTabs: editorTabs
			? {
					selected: !!selectedGitHubUrl,
					step: stepGitHubTab,
					actions: githubTabActions
				}
			: undefined,
		restartShell: () => {
			if (terminalId) {
				panels.restartShell(terminalId);
			}
		},
		terminalCopyMode: () => {
			if (terminalId) {
				run(window.nido.terminalCopyMode(terminalId));
			}
		},
		terminalShell: (action) => {
			const shells = terminalId ? states[terminalId]?.terminalShells : undefined;
			if (!terminalId || !shells) {
				return;
			}
			const { jobs, current } = shells;
			if (action === 'add') {
				panels.addShell(terminalId);
			} else if (action === 'close' && jobs[current - 1] !== undefined) {
				panels.closeShell(terminalId, jobs[current - 1]);
			} else if ((action === 'next' || action === 'previous') && jobs.length > 1) {
				const offset = action === 'next' ? 1 : -1;
				panels.selectShell(
					terminalId,
					jobs[(current - 1 + offset + jobs.length) % jobs.length]
				);
			}
		},
		toggleTerminalMaximized: panels.toggleTerminalMaximized,
		toggleTerminal: panels.toggleTerminal,
		closeReferences: panels.closeReferences,
		showDebugger: panels.showDebugger,
		panel,
		leader,
		leaderKey: settings.leaderKey,
		error,
		dismissError: closeError,
		focusEditor,
		modal,
		mode,
		active,
		workspaces,
		nextWorkspace: actions.nextWorkspace,
		moveWorkspace: actions.moveWorkspace,
		showExplorer,
		create: actions.create,
		showPanel,
		commands,
		state: { buffers: activeBuffers, current: state.current, filetype: state.filetype },
		run,
		setLeader,
		activate: actions.activate,
		stepSearchMatch,
		customGlobalShortcuts: settings.customGlobalShortcuts
	});

	// Handle shortcuts before any element sees the key (capture phase). Keep one listener
	// attached on document and update the handler ref synchronously on commit.
	const keydownRef = useRef(keydown);
	useLayoutEffect(() => {
		keydownRef.current = keydown;
	});
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent): void => keydownRef.current(event);
		document.addEventListener('keydown', onKeyDown, true);
		return () => document.removeEventListener('keydown', onKeyDown, true);
	}, []);

	const blocked = !!panel || leader;
	// Removing the inspector on stop or error can leave keyboard focus on document.body.
	const debugStatus = state.debug?.status;
	useLayoutEffect(() => {
		if (
			(debugStatus === 'finished' || debugStatus === 'error') &&
			!blocked &&
			document.activeElement === document.body
		) {
			requestEditorFocus();
		}
	}, [debugStatus, blocked, requestEditorFocus]);
	const startup = useMemo(
		() => ({
			initialized: initializedEditors,
			finishLoading: finishEditorLoading,
			wakeFailed: sleep.failed,
			retryWake: sleep.retry
		}),
		[initializedEditors, finishEditorLoading, sleep.failed, sleep.retry]
	);
	return (
		<div
			ref={appRef}
			// nido-app and nido-body let other components' styles depend on these elements'
			// attributes, such as compact mode, from their own CSS modules.
			className={`${styles.app} nido-app`}
			data-animations={settings.animations}
			data-pointer-hidden="false"
			data-compact={settings.compactMode}
		>
			<TitleBar
				compact={settings.compactMode}
				workspaces={workspaces}
				favorites={favorites.favorites}
				favoriteBusy={favoriteBusy}
				toggleFavorite={favorites.toggleFavorite}
				active={active}
				creating={creating}
				activate={actions.activate}
				reorderWorkspace={actions.reorderWorkspace}
				closeWorkspace={actions.closeWorkspace}
				create={actions.create}
				createTerminal={actions.createTerminal}
				showPanel={showPanel}
				run={run}
			/>
			<div className={styles.workbench}>
				<div
					className={`${styles.body} nido-body`}
					data-navigation-position={settings.activityBarPosition}
					data-explorer-visible={explorerVisible}
					style={
						settings.activityBarPosition === 'top' && explorerVisible
							? { gridTemplateColumns: `${settings.sidebarWidth}px minmax(0, 1fr)` }
							: undefined
					}
				>
					<NavigationRail
						position={settings.activityBarPosition}
						sidebar={explorerVisible}
						active={active}
						editor={workspace?.kind !== 'terminal'}
						panel={panel}
						github={settings.githubEnabled && workspace?.kind !== 'terminal'}
						showExplorer={showExplorer}
						showPanel={showPanel}
						focusEditor={focusEditor}
					/>
					{sidebar && workspace?.kind !== 'terminal' && (
						<Explorers
							settings={settings}
							awakeWorkspaces={awakeWorkspaces}
							states={states}
							active={active}
							decorations={decorations}
							openFile={openFile}
							report={report}
						/>
					)}
					<EditorArea
						settings={settings}
						workspace={workspace}
						state={state}
						active={active}
						awakeWorkspaces={awakeWorkspaces}
						states={states}
						panel={panel}
						blocked={blocked}
						leader={leader}
						focusTick={focusTick}
						restoring={restoring}
						creating={actions.creating}
						startup={startup}
						panels={panels}
						commands={commands}
						decorations={decorations}
						markdownVisible={overlays.markdownVisible}
						markdownFocusTick={overlays.markdownFocusTick}
						consumeMarkdownFocus={overlays.consumeMarkdownFocus}
						create={actions.create}
						closeWorkspace={actions.closeWorkspace}
						closeMarkdown={closeMarkdown}
						openFiles={openFiles}
						openFileHistory={palette.openFileHistory}
						focusEditor={focusEditor}
						focusFile={focusFile}
						githubTabs={githubTabs}
						githubTabActionsRef={githubTabActionsRef}
						run={run}
						report={report}
					/>
				</div>
				<WorkspacePanels
					active={active}
					blocked={blocked}
					workspace={workspace}
					state={state}
					panels={panels}
					animations={settings.animations}
				/>
			</div>
			<StatusBar
				positions={positions}
				onConnect={handleStatusConnect}
				onSearch={handleStatusSearch}
				active={active}
				workspace={workspace}
				state={state}
				sessionCount={workspaces.length}
				branch={workspace?.kind === 'terminal' ? undefined : branch}
				onBranch={handleStatusBranch}
				onToggleTerminal={panels.toggleTerminal}
				onToggleDebugger={panels.toggleDebugger}
				onToggleReferences={panels.toggleReferences}
				onLineEnding={handleStatusLineEnding}
				onIndentation={handleStatusIndentation}
			/>
			<Notification workspaceId={active} animations={settings.animations} />
			<ErrorToast
				notice={errorNotice}
				animations={settings.animations}
				dismiss={dismissError}
				onClose={closeError}
			/>
			<PanelComponent
				settings={settings}
				workspaceId={active}
				buffer={state.current}
				symbols={state.symbols}
				initialFolder={workspace?.root || ''}
				folderKind={palette.folderKind}
				folderFavorites={palette.folderFavorites}
				favorites={favorites.favorites}
				favoriteBusy={favoriteBusy}
				openFavorite={actions.openFavorite}
				removeFavorite={favorites.toggleFavorite}
				creating={creating}
				openWorkspace={handleOpenWorkspace}
				workspaces={workspaces}
				activateWorkspace={actions.activate}
				panel={panel}
				fileHistoryCommit={palette.fileHistoryCommit}
				commandTitles={commandTitles}
				filtered={filtered}
				selection={palette.selection}
				query={query}
				loading={palette.loading}
				modal={modal}
				focusEditor={focusEditor}
				focusFile={focusFile}
				openGitHubTab={handleOpenGitHubTab}
				openFile={openFile}
				onRunTask={(task) => panels.runInTerminal(task.command)}
				setQuery={palette.setQuery}
				setSelection={palette.setSelection}
				confirmation={confirmation}
			/>
		</div>
	);
}

/** One explorer per awake workspace; only the selected one is shown and decorated. */
function Explorers({
	settings,
	awakeWorkspaces,
	states,
	active,
	decorations,
	openFile,
	report
}: {
	settings: EditorSettings;
	awakeWorkspaces: Workspace[];
	states: Record<string, WorkspaceState>;
	active: string;
	decorations: Record<string, Decoration>;
	openFile: (path: string) => void;
	report: (message: string) => void;
}): React.JSX.Element[] {
	return awakeWorkspaces.map((w) => {
		const state = states[w.id];
		return (
			<Sidebar
				gitFiles={w.id === active ? decorations : {}}
				width={settings.sidebarWidth}
				onResize={settings.resizeSidebar}
				key={w.id}
				workspace={w}
				active={w.id === active}
				currentFile={
					state?.buffers.find((buffer) => buffer.id === state?.current)?.name || ''
				}
				onOpen={openFile}
				onError={report}
			/>
		);
	});
}
