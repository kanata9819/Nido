import { onNidoEvent } from '../nidoEvents';
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type Dispatch,
	type SetStateAction,
	type RefObject
} from 'react';
import {
	terminalShells,
	type TerminalShell,
	type SessionState,
	type Workspace
} from '../../../shared/types';
import type { WorkspacePosition, WorkspaceState } from '../types';
import { groupBuffers } from '../layout/tabActions';
import { useGitHubTabs } from '../github/useGitHubTabs';

/** The open workspaces, the selected one, and each workspace's session state. */
interface WorkspaceSessions {
	workspaces: Workspace[];
	setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
	active: string;
	setActive: Dispatch<SetStateAction<string>>;
	states: Record<string, WorkspaceState>;
	positions: WorkspacePositions;
	/** Each workspace's Neovim mode as last reported, read by the keyboard shortcuts. */
	mode: RefObject<Record<string, string>>;
	restoring: boolean;
	forgetSession: (id: string) => void;
	activeBuffers: SessionState['buffers'];
	githubTabs: ReturnType<typeof useGitHubTabs>;
}

/** The state of a workspace before Neovim has reported any. */
export const initialSessionState: WorkspaceState = {
	buffers: [],
	current: 0,
	mode: 'n',
	filetype: ''
};

const initialPosition: WorkspacePosition = { line: 1, column: 1 };

export interface WorkspacePositions {
	get: (id: string) => WorkspacePosition;
	subscribe: (listener: () => void) => () => void;
}

function createWorkspacePositions(): WorkspacePositions & {
	set: (id: string, position: WorkspacePosition) => void;
	remove: (id: string) => void;
} {
	const positions = new Map<string, WorkspacePosition>();
	const listeners = new Set<() => void>();
	const get = (id: string): WorkspacePosition => positions.get(id) ?? initialPosition;
	const notify = (): void => listeners.forEach((listener) => listener());
	return {
		get,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		set(id, position) {
			const previous = get(id);
			if (
				previous.line !== position.line ||
				previous.column !== position.column ||
				previous.scrollPercent !== position.scrollPercent
			) {
				positions.set(id, position);
				notify();
			}
		},
		remove(id) {
			if (positions.delete(id)) {
				notify();
			}
		}
	};
}

export function useWorkspacePosition(positions: WorkspacePositions, id: string): WorkspacePosition {
	return useSyncExternalStore(positions.subscribe, () => positions.get(id));
}

/**
 * The workspaces and their session state, restored at startup and kept up to date from the
 * main process's events.
 */
export function useWorkspaceSessions(report: (message: string) => void): WorkspaceSessions {
	const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
	const [selectedWorkspace, setActive] = useState('');
	const [states, setStates] = useState<Record<string, WorkspaceState>>({});
	const [positions] = useState(createWorkspacePositions);
	const [restoring, setRestoring] = useState(true);
	const mode = useRef<Record<string, string>>({});
	// The selected workspace, or the first one when it closed.
	const active = workspaces.some((w) => w.id === selectedWorkspace)
		? selectedWorkspace
		: workspaces[0]?.id || '';
	const sleeping = workspaces.some((w) => w.id === active && w.sleeping);
	const activeState = states[active] ?? initialSessionState;
	const { buffers, split } = activeState;
	const activeBuffers = useMemo(
		() => groupBuffers(buffers, split?.groups[split.active - 1].tabs),
		[buffers, split]
	);
	const githubTabs = useGitHubTabs(
		workspaces,
		active,
		restoring || sleeping ? undefined : activeState.current || undefined,
		activeBuffers
	);
	const githubLayout = githubTabs.layout;
	const githubLayoutKey = useMemo(() => JSON.stringify(githubLayout), [githubLayout]);
	// Exit events arrive outside render; they read the tab order from here.
	const latestWorkspaces = useRef(workspaces);
	const pendingStates = useRef(
		new Map<string, { replace?: boolean; state: Partial<SessionState> }>()
	);
	useEffect(() => {
		latestWorkspaces.current = workspaces;
	});

	// Apply session events: state (batched to one render per frame), errors and exits.
	useEffect(() => {
		const pending = pendingStates.current;
		let frame = 0;
		const unsubscribe = onNidoEvent((event) => {
			switch (event.type) {
				case 'state':
				case 'statePatch': {
					// Scrolling can deliver several states before a paint. Render the shell once.
					const previousPending = pending.get(event.id);
					pending.set(
						event.id,
						event.type === 'state'
							? { replace: true, state: event.state }
							: {
									replace: previousPending?.replace,
									state: { ...previousPending?.state, ...event.state }
								}
					);
					if (!frame) {
						frame = requestAnimationFrame(() => {
							frame = 0;
							const updates: [string, Partial<WorkspaceState>, boolean][] = [];
							for (const [id, entry] of pending) {
								const { line, column, scrollPercent, ...state } = entry.state;
								const previous = entry.replace ? undefined : positions.get(id);
								positions.set(id, {
									line: line ?? previous?.line ?? 1,
									column: column ?? previous?.column ?? 1,
									scrollPercent:
										'scrollPercent' in entry.state
											? scrollPercent
											: previous?.scrollPercent
								});
								if (entry.replace || Object.keys(state).length) {
									updates.push([id, state, !!entry.replace]);
								}
							}
							pending.clear();
							if (updates.length) {
								setStates((old) => {
									const next = { ...old };
									for (const [id, update, replace] of updates) {
										next[id] = {
											...(replace
												? initialSessionState
												: old[id] || initialSessionState),
											...update
										};
									}
									return next;
								});
							}
						});
					}
					break;
				}
				case 'redraw': {
					for (const entry of event.events) {
						if (entry[0] === 'mode_change' && entry.length > 1) {
							const last = entry[entry.length - 1] as unknown[];
							mode.current[event.id] = String(last[0]);
						}
					}
					break;
				}
				case 'error': {
					report(event.message);
					break;
				}
				case 'exit': {
					pending.delete(event.id);
					positions.remove(event.id);
					const list = latestWorkspaces.current;
					const index = list.findIndex((w) => w.id === event.id);
					if (index >= 0) {
						const remaining = list.filter((w) => w.id !== event.id);
						// Several exits can arrive before the next render.
						latestWorkspaces.current = remaining;
						// Closing the selected tab selects the one that takes its place, as
						// browsers do, rather than the first tab, which may be asleep.
						setActive((selected) => {
							const shown = list.some((w) => w.id === selected)
								? selected
								: list[0]?.id;
							return shown === event.id
								? (remaining[Math.min(index, remaining.length - 1)]?.id ?? '')
								: selected;
						});
					}
					setWorkspaces((old) =>
						old
							.filter((w) => w.id !== event.id)
							.map((w) =>
								w.terminalId === event.id ? { ...w, terminalId: undefined } : w
							)
					);
					setStates((old) => {
						const next = { ...old };
						delete next[event.id];
						return next;
					});
					break;
				}
			}
		});
		return () => {
			unsubscribe();
			cancelAnimationFrame(frame);
			pending.clear();
		};
	}, [report, positions]);

	// Restore the workspaces of the last run, with the saved terminal shell.
	useEffect(() => {
		let cancelled = false;
		void window.nido
			.restoreWorkspaces(
				terminalShells.find(
					(shell) => shell === localStorage.getItem('nido.terminalShell')
				) as TerminalShell | undefined
			)
			.then((result) => {
				if (cancelled) {
					return;
				}
				setWorkspaces(result.workspaces);
				setActive(result.active);
				if (result.errors.length) {
					report(result.errors.join('\n'));
				}
			})
			.catch((e) => {
				if (!cancelled) {
					report(String(e));
				}
			})
			.finally(() => {
				if (!cancelled) {
					setRestoring(false);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [report]);

	// Tell the main process the tab order and the selected workspace, to save them.
	const layoutKey = `${workspaces.map((w) => w.id).join('\0')}\0${active}\0${githubLayoutKey}`;
	const lastLayoutKey = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!restoring && lastLayoutKey.current !== layoutKey) {
			lastLayoutKey.current = layoutKey;
			void window.nido
				.workspaceLayout(
					workspaces.map((w) => w.id),
					active,
					githubLayout
				)
				.catch((e) => report(String(e)));
		}
	}, [layoutKey, workspaces, active, githubLayout, restoring, report]);

	const forgetSession = useCallback(
		(id: string): void => {
			pendingStates.current.delete(id);
			positions.remove(id);
			delete mode.current[id];
			setStates((old) => {
				if (!(id in old)) {
					return old;
				}
				const next = { ...old };
				delete next[id];
				return next;
			});
		},
		[positions]
	);

	return {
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
	};
}
