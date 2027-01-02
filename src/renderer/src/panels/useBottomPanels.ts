import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type Dispatch,
	type SetStateAction
} from 'react';
import type { DebugAction, TerminalShell, Workspace } from '../../../shared/types';
import type { WorkspaceState } from '../types';
import { onNidoEvent } from '../nidoEvents';

interface Options {
	active: string;
	workspace?: Workspace;
	state: WorkspaceState;
	terminalShell: TerminalShell;
	setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
	focusEditor: () => void;
	captureFocus: () => () => boolean;
	dismissLeader: () => void;
	closeOverlay: () => void;
	run: (promise: Promise<unknown>) => void;
}

/**
 * The panels below the editor (Run and Debug, references, terminal). Only `bottomPanel` is
 * shown at a time; each `*FocusTick` grows to ask that panel to take focus.
 */
export interface BottomPanels {
	bottomPanel: 'debug' | 'references' | 'terminal';
	debugVisible: boolean;
	debugFocusTick: number;
	consumeDebugFocus: () => void;
	referencesVisible: boolean;
	referencesFocusTick: number;
	terminalVisible: boolean;
	terminalFocusTick: number;
	closeReferences: () => void;
	closeDebugger: () => void;
	closeTerminal: () => void;
	toggleTerminal: () => void;
	runInTerminal: (command: string) => void;
	restartShell: (id: string) => void;
	/** Height of the terminal panel in pixels, and whether it covers the editor. */
	terminalHeight: number;
	resizeTerminal: (height: number) => void;
	terminalMaximized: boolean;
	toggleTerminalMaximized: () => void;
	/** Return a maximized terminal to its height without moving focus. */
	restoreTerminalSize: () => void;
	/** Start another shell in a terminal, or identify the shell to show or stop by its job ID. */
	addShell: (id: string) => void;
	selectShell: (id: string, job: number) => void;
	closeShell: (id: string, job: number) => void;
	openDebugger: () => void;
	showDebugger: () => void;
	toggleDebugger: () => void;
	toggleReferences: () => void;
	openReference: (index: number) => void;
	debug: (action: DebugAction, target?: number | string) => void;
}

/** Own bottom-panel visibility, session signals and explicit focus requests. */
export function useBottomPanels({
	active,
	workspace,
	state,
	terminalShell,
	setWorkspaces,
	focusEditor,
	captureFocus,
	dismissLeader,
	closeOverlay,
	run
}: Options): BottomPanels {
	const [debugVisible, setDebugVisible] = useState(false);
	const [debugFocusTick, setDebugFocusTick] = useState(0);
	const [referencesVisible, setReferencesVisible] = useState(false);
	// Per workspace, the references search the user closed, so it does not reopen by itself.
	const [dismissedReferences, setDismissedReferences] = useState<Record<string, number>>({});
	const [referencesFocusTick, setReferencesFocusTick] = useState(0);
	const [bottomPanel, setBottomPanel] = useState<'debug' | 'references' | 'terminal'>('debug');
	const [terminalVisible, setTerminalVisible] = useState(false);
	const [terminalFocusTick, setTerminalFocusTick] = useState(0);
	const [terminalHeight, setTerminalHeight] = useState(storedTerminalHeight);
	const [terminalMaximized, setTerminalMaximized] = useState(false);
	// Terminals being started per workspace, and whether to show them once they are running.
	const startingTerminals = useRef(
		new Map<
			string,
			{ show: boolean; canFocus: () => boolean; exited: Set<string>; commands: string[] }
		>()
	);
	const exitedTerminals = useRef(new Set<string>());
	useEffect(
		() =>
			onNidoEvent((event) => {
				if (event.type === 'exit') {
					exitedTerminals.current.add(event.id);
					for (const request of startingTerminals.current.values()) {
						request.exited.add(event.id);
					}
				}
			}),
		[]
	);
	const activeRef = useRef(active);
	useLayoutEffect(() => {
		activeRef.current = active;
	}, [active]);
	const terminalId = workspace?.terminalId;
	const previousTerminal = useRef({ active, terminalId });
	// When a workspace's terminal goes away (its shell exited), hide the panel.
	useEffect(() => {
		const previous = previousTerminal.current;
		previousTerminal.current = { active, terminalId };
		if (previous.active === active && previous.terminalId && !terminalId) {
			setTerminalVisible(false);
			setTerminalMaximized(false);
			if (
				terminalVisible &&
				bottomPanel === 'terminal' &&
				document.activeElement === document.body
			) {
				focusEditor();
			}
		}
	}, [active, terminalId, terminalVisible, bottomPanel, focusEditor]);
	const hasDebugger = !!state.debug;
	const referenceVersion = state.references?.search ?? state.references?.version;
	const latestReferenceSearch = useRef({ active, referenceVersion });
	useLayoutEffect(() => {
		latestReferenceSearch.current = { active, referenceVersion };
	}, [active, referenceVersion]);
	const debugStatus = state.debug?.status;
	const [beforeDebug, setBeforeDebug] = useState<{
		panel: BottomPanels['bottomPanel'];
		visible: boolean;
	}>();
	// Open panels when the session reports something new: references results, a debugger, or a
	// build or run starting.
	const [previous, setPrevious] = useState({
		active,
		referenceVersion,
		hasDebugger,
		debugStatus
	});
	const workspaceChanged = previous.active !== active;
	const referencesChanged = workspaceChanged || previous.referenceVersion !== referenceVersion;
	const newReferences = !workspaceChanged && previous.referenceVersion !== referenceVersion;
	const debuggerChanged = workspaceChanged || previous.hasDebugger !== hasDebugger;
	const debugStatusChanged = workspaceChanged || previous.debugStatus !== debugStatus;
	// Apply new session signals before committing UI, while preserving a user-closed panel.
	if (referencesChanged || debuggerChanged || debugStatusChanged) {
		setPrevious({ active, referenceVersion, hasDebugger, debugStatus });
		if (referencesChanged && state.references) {
			const visible = dismissedReferences[active] !== referenceVersion;
			setReferencesVisible(visible);
			if (visible && newReferences) {
				setBottomPanel('references');
				setReferencesFocusTick((value) => value + 1);
			}
		}
		if (workspaceChanged) {
			setBeforeDebug(undefined);
		}
		if (state.debug?.kind === 'debug' && debugStatusChanged) {
			if (debugStatus === 'finished' || debugStatus === 'error') {
				if (
					debugStatus === 'finished' &&
					beforeDebug &&
					!workspaceChanged &&
					bottomPanel === 'debug' &&
					debugVisible
				) {
					setBottomPanel(beforeDebug.panel);
					setDebugVisible(beforeDebug.visible);
				}
				setBeforeDebug(undefined);
			} else if ((workspaceChanged || !beforeDebug) && debugStatus !== 'idle') {
				setBeforeDebug({ panel: bottomPanel, visible: !workspaceChanged && debugVisible });
			}
		}
		if (debuggerChanged) {
			if (hasDebugger) {
				setDebugVisible(true);
			} else if (workspaceChanged) {
				setDebugVisible(false);
			}
		}
		if (
			debugStatusChanged &&
			(debugStatus === 'building' ||
				debugStatus === 'select' ||
				debugStatus === 'starting' ||
				(debugStatus === 'running' &&
					(workspaceChanged || previous.debugStatus !== 'paused')) ||
				(debugStatus === 'paused' && workspaceChanged))
		) {
			setBottomPanel('debug');
			setDebugVisible(true);
		}
	}

	// Show or hide the references, remembering a closed search so it stays closed.
	const setReferencesOpen = useCallback(
		(visible: boolean): void => {
			setReferencesVisible(visible);
			setDismissedReferences((old) => {
				if (visible) {
					if (old[active] === undefined) {
						return old;
					}
					const next = { ...old };
					delete next[active];
					return next;
				}
				if (referenceVersion === undefined || old[active] === referenceVersion) {
					return old;
				}
				return { ...old, [active]: referenceVersion };
			});
		},
		[active, referenceVersion]
	);
	const closeReferences = useCallback((): void => {
		setReferencesOpen(false);
		focusEditor();
	}, [setReferencesOpen, focusEditor]);
	const closeDebugger = useCallback((): void => {
		setDebugVisible(false);
		focusEditor();
	}, [focusEditor]);
	const closeTerminal = useCallback((): void => {
		const starting = startingTerminals.current.get(active);
		if (starting) {
			starting.show = false;
		}
		setTerminalVisible(false);
		setTerminalMaximized(false);
		focusEditor();
	}, [active, focusEditor]);
	const terminalHeightTimer = useRef<number | undefined>(undefined);
	const pendingTerminalHeight = useRef<number | undefined>(undefined);
	const flushTerminalHeight = useCallback((): void => {
		if (terminalHeightTimer.current !== undefined) {
			window.clearTimeout(terminalHeightTimer.current);
			terminalHeightTimer.current = undefined;
		}
		if (pendingTerminalHeight.current === undefined) {
			return;
		}
		const next = pendingTerminalHeight.current;
		pendingTerminalHeight.current = undefined;
		try {
			localStorage.setItem(terminalHeightKey, String(next));
		} catch {
			// Without storage the height lasts until Nido closes.
		}
	}, []);
	useEffect(() => {
		window.addEventListener('pagehide', flushTerminalHeight);
		window.addEventListener('beforeunload', flushTerminalHeight);
		return () => {
			window.removeEventListener('pagehide', flushTerminalHeight);
			window.removeEventListener('beforeunload', flushTerminalHeight);
			flushTerminalHeight();
		};
	}, [flushTerminalHeight]);
	const resizeTerminal = useCallback(
		(height: number): void => {
			const next = clampTerminalHeight(height);
			setTerminalHeight(next);
			pendingTerminalHeight.current = next;
			if (terminalHeightTimer.current !== undefined) {
				window.clearTimeout(terminalHeightTimer.current);
			}
			terminalHeightTimer.current = window.setTimeout(flushTerminalHeight, 150);
		},
		[flushTerminalHeight]
	);
	const toggleTerminalMaximized = useCallback((): void => {
		if (terminalVisible && bottomPanel === 'terminal') {
			setTerminalMaximized((value) => !value);
			setTerminalFocusTick((value) => value + 1);
		}
	}, [terminalVisible, bottomPanel]);
	const restoreTerminalSize = useCallback((): void => setTerminalMaximized(false), []);
	/** Run a shell action of a terminal, then give the terminal focus again. */
	const shellAction = useCallback(
		(id: string, action: Promise<void>): void => {
			const canFocus = captureFocus();
			run(
				action.then(() => {
					if (!canFocus()) {
						return;
					}
					if (id === active) {
						focusEditor();
					} else {
						setTerminalFocusTick((value) => value + 1);
					}
				})
			);
		},
		[active, focusEditor, run, captureFocus]
	);
	const addShell = useCallback(
		(id: string): void => shellAction(id, window.nido.addTerminalShell(id, terminalShell)),
		[shellAction, terminalShell]
	);
	const selectShell = useCallback(
		(id: string, job: number): void =>
			shellAction(id, window.nido.selectTerminalShell(id, job)),
		[shellAction]
	);
	const closeShell = useCallback(
		(id: string, job: number): void => shellAction(id, window.nido.closeTerminalShell(id, job)),
		[shellAction]
	);
	/** Show the terminal panel and focus it. */
	const revealTerminal = useCallback((): void => {
		setBottomPanel('terminal');
		setTerminalVisible(true);
		setTerminalFocusTick((value) => value + 1);
	}, []);
	// Show the workspace's terminal, starting it first when it has none. A terminal workspace
	// is a terminal itself, so it only gets focus.
	const showTerminal = useCallback((): void => {
		if (!active || workspace?.sleeping) {
			return;
		}
		if (workspace?.kind === 'terminal') {
			focusEditor();
			return;
		}
		dismissLeader();
		if (workspace?.terminalId) {
			revealTerminal();
			return;
		}
		const owner = active;
		const pending = startingTerminals.current.get(owner);
		if (pending) {
			pending.show = true;
			pending.canFocus = captureFocus();
			return;
		}
		const request = {
			show: true,
			canFocus: captureFocus(),
			exited: new Set<string>(),
			commands: [] as string[]
		};
		startingTerminals.current.set(owner, request);
		run(
			window.nido
				.openTerminal(owner, terminalShell)
				.then((terminal) => {
					// An exit can reach the renderer before the IPC response identifies the shell.
					if (
						request.exited.has(terminal.id) ||
						exitedTerminals.current.has(terminal.id)
					) {
						return;
					}
					setWorkspaces((old) =>
						old.map((w) => (w.id === owner ? { ...w, terminalId: terminal.id } : w))
					);
					if (request.commands.length > 0) {
						const queued = [...request.commands];
						window.setTimeout(() => {
							if (
								request.exited.has(terminal.id) ||
								exitedTerminals.current.has(terminal.id)
							) {
								return;
							}
							let chain = Promise.resolve();
							for (const cmd of queued) {
								chain = chain
									.then(() => window.nido.paste(terminal.id, cmd))
									.then(() => window.nido.input(terminal.id, '<CR>'));
							}
							run(chain);
						}, 150);
					}
					if (request.show && request.canFocus()) {
						revealTerminal();
					}
				})
				.finally(() => {
					startingTerminals.current.delete(owner);
				})
		);
	}, [
		active,
		workspace?.sleeping,
		workspace?.kind,
		workspace?.terminalId,
		focusEditor,
		dismissLeader,
		revealTerminal,
		captureFocus,
		run,
		terminalShell,
		setWorkspaces
	]);
	/** Ctrl+@: show or hide the terminal. While it starts, this toggles whether it will be shown. */
	const toggleTerminal = useCallback((): void => {
		const starting = startingTerminals.current.get(active);
		if (starting) {
			starting.show = !starting.show;
			starting.canFocus = captureFocus();
			return;
		}
		if (terminalVisible && bottomPanel === 'terminal' && workspace?.terminalId) {
			closeTerminal();
		} else {
			showTerminal();
		}
	}, [
		active,
		captureFocus,
		terminalVisible,
		bottomPanel,
		workspace?.terminalId,
		closeTerminal,
		showTerminal
	]);

	/** Run `command` in the workspace's terminal, opening it first if needed. */
	const runInTerminal = useCallback(
		(command: string): void => {
			if (!active || workspace?.sleeping) {
				return;
			}
			const sendCommand = (terminalId: string): void => {
				run(
					window.nido
						.paste(terminalId, command)
						.then(() => window.nido.input(terminalId, '<CR>'))
				);
			};
			if (workspace?.kind === 'terminal') {
				focusEditor();
				sendCommand(active);
				return;
			}
			closeOverlay();
			if (workspace?.terminalId) {
				revealTerminal();
				sendCommand(workspace.terminalId);
				return;
			}
			const owner = active;
			// Closing the invoking overlay (e.g. TaskPalette or CommandPalette) shifts focus away
			// from the overlay before openTerminal resolves; reveal as long as the user stayed in
			// this workspace and did not open another modal dialog.
			const canReveal = (): boolean =>
				activeRef.current === owner && !document.querySelector('[role="dialog"]');
			const pending = startingTerminals.current.get(owner);
			if (pending) {
				pending.show = true;
				pending.canFocus = canReveal;
				pending.commands.push(command);
				return;
			}
			const request = {
				show: true,
				canFocus: canReveal,
				exited: new Set<string>(),
				commands: [command]
			};
			startingTerminals.current.set(owner, request);
			run(
				window.nido
					.openTerminal(owner, terminalShell)
					.then((terminal) => {
						if (
							request.exited.has(terminal.id) ||
							exitedTerminals.current.has(terminal.id)
						) {
							return;
						}
						setWorkspaces((old) =>
							old.map((w) => (w.id === owner ? { ...w, terminalId: terminal.id } : w))
						);
						if (request.show && request.canFocus()) {
							revealTerminal();
						}
						const queued = [...request.commands];
						window.setTimeout(() => {
							if (
								request.exited.has(terminal.id) ||
								exitedTerminals.current.has(terminal.id)
							) {
								return;
							}
							let chain = Promise.resolve();
							for (const cmd of queued) {
								chain = chain
									.then(() => window.nido.paste(terminal.id, cmd))
									.then(() => window.nido.input(terminal.id, '<CR>'));
							}
							run(chain);
						}, 150);
					})
					.finally(() => {
						startingTerminals.current.delete(owner);
					})
			);
		},
		[
			active,
			workspace,
			focusEditor,
			closeOverlay,
			revealTerminal,
			run,
			terminalShell,
			setWorkspaces
		]
	);
	/** Restart a terminal's shell, then focus it again. */
	const restartShell = useCallback(
		(id: string): void => {
			const canFocus = captureFocus();
			run(
				window.nido.restartTerminal(id, terminalShell).then(() => {
					if (!canFocus()) {
						return;
					}
					if (id === active) {
						focusEditor();
					} else {
						setTerminalFocusTick((value) => value + 1);
					}
				})
			);
		},
		[run, terminalShell, active, focusEditor, captureFocus]
	);
	/** Show and focus the Run and Debug panel. */
	const openDebugger = useCallback((): void => {
		closeOverlay();
		setBottomPanel('debug');
		setDebugVisible(true);
		setDebugFocusTick((value) => value + 1);
	}, [closeOverlay]);
	/** Focus the bottom panel that is most relevant now: terminal, references or Run and Debug. */
	const showDebugger = useCallback((): void => {
		dismissLeader();
		if (
			bottomPanel === 'terminal' ||
			workspace?.kind === 'terminal' ||
			(workspace?.terminalId && !state.debug && !state.references)
		) {
			showTerminal();
		} else if (bottomPanel === 'references' && state.references) {
			setReferencesOpen(true);
			setReferencesFocusTick((value) => value + 1);
		} else {
			openDebugger();
		}
	}, [
		dismissLeader,
		bottomPanel,
		workspace?.kind,
		workspace?.terminalId,
		state.debug,
		state.references,
		showTerminal,
		setReferencesOpen,
		openDebugger
	]);
	const toggleDebugger = useCallback((): void => {
		if (!active || workspace?.kind === 'terminal' || workspace?.sleeping) {
			return;
		}
		const opening = bottomPanel !== 'debug' || !debugVisible;
		setBottomPanel('debug');
		setDebugVisible(opening);
		if (opening) {
			setDebugFocusTick((value) => value + 1);
		} else {
			focusEditor();
		}
	}, [active, workspace?.kind, workspace?.sleeping, bottomPanel, debugVisible, focusEditor]);
	const toggleReferences = useCallback((): void => {
		if (!active || workspace?.kind === 'terminal' || workspace?.sleeping) {
			return;
		}
		const opening = bottomPanel !== 'references' || !referencesVisible;
		setBottomPanel('references');
		setReferencesOpen(opening);
		if (opening) {
			setReferencesFocusTick((value) => value + 1);
		} else {
			focusEditor();
		}
	}, [
		active,
		workspace?.kind,
		workspace?.sleeping,
		bottomPanel,
		referencesVisible,
		setReferencesOpen,
		focusEditor
	]);
	/** Open a reference and close its result list after the jump succeeds. */
	const openReference = useCallback(
		(index: number): void => {
			const canFocus = captureFocus();
			run(
				window.nido.openReference(active, index, state.references!.version).then(() => {
					const latest = latestReferenceSearch.current;
					if (latest.active !== active || latest.referenceVersion !== referenceVersion) {
						return;
					}
					setReferencesOpen(false);
					if (canFocus()) {
						focusEditor();
					}
				})
			);
		},
		[
			captureFocus,
			run,
			active,
			state.references,
			referenceVersion,
			setReferencesOpen,
			focusEditor
		]
	);
	const debug = useCallback(
		(action: DebugAction, target?: number | string): void => {
			run(window.nido.debug(active, action, target));
		},
		[active, run]
	);

	const consumeDebugFocus = useCallback(() => setDebugFocusTick(0), []);
	return useMemo(
		() => ({
			bottomPanel,
			debugVisible,
			debugFocusTick,
			consumeDebugFocus,
			referencesVisible,
			referencesFocusTick,
			terminalVisible,
			terminalFocusTick,
			closeReferences,
			closeDebugger,
			closeTerminal,
			toggleTerminal,
			runInTerminal,
			restartShell,
			terminalHeight,
			resizeTerminal,
			terminalMaximized,
			toggleTerminalMaximized,
			restoreTerminalSize,
			addShell,
			selectShell,
			closeShell,
			openDebugger,
			showDebugger,
			toggleDebugger,
			toggleReferences,
			openReference,
			debug
		}),
		[
			bottomPanel,
			debugVisible,
			debugFocusTick,
			consumeDebugFocus,
			referencesVisible,
			referencesFocusTick,
			terminalVisible,
			terminalFocusTick,
			closeReferences,
			closeDebugger,
			closeTerminal,
			toggleTerminal,
			runInTerminal,
			restartShell,
			terminalHeight,
			resizeTerminal,
			terminalMaximized,
			toggleTerminalMaximized,
			restoreTerminalSize,
			addShell,
			selectShell,
			closeShell,
			openDebugger,
			showDebugger,
			toggleDebugger,
			toggleReferences,
			openReference,
			debug
		]
	);
}

const terminalHeightKey = 'nido.terminalHeight';
const defaultTerminalHeight = 280;

/** Keep the terminal between a few rows and most of the window. */
export function clampTerminalHeight(height: number): number {
	const max = Math.max(160, (typeof window === 'undefined' ? 900 : window.innerHeight) - 200);
	return Math.round(Math.max(120, Math.min(max, height)));
}

function storedTerminalHeight(): number {
	try {
		const saved = Number(localStorage.getItem(terminalHeightKey));
		return saved > 0 ? clampTerminalHeight(saved) : defaultTerminalHeight;
	} catch {
		return defaultTerminalHeight;
	}
}
