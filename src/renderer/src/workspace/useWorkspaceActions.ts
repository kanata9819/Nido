import {
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
	type Dispatch,
	type SetStateAction
} from 'react';
import type { FavoriteWorkspace, TerminalShell, Workspace } from '../../../shared/types';

/** State and callbacks the workspace actions use. */
interface Options {
	workspaces: Workspace[];
	active: string;
	restoring: boolean;
	folderPickerOpen: boolean;
	terminalShell: TerminalShell;
	setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
	setActive: Dispatch<SetStateAction<string>>;
	focusEditor: () => void;
	requestEditorFocus: () => void;
	captureFocus: () => () => boolean;
	dismissLeader: () => void;
	showFolders: (kind: 'editor' | 'terminal', favorites?: boolean) => void;
	closeOverlay: () => void;
	report: (message: string) => void;
	run: (promise: Promise<unknown>) => void;
}

/** Actions that open, select, reorder and close workspaces. */
interface WorkspaceActions {
	creating: boolean;
	create: () => Promise<void>;
	createTerminal: () => Promise<void>;
	/** Open the folder picker on its favorites view. */
	showFavorites: () => Promise<void>;
	activate: (id: string) => void;
	openWorkspace: (path: string, kind: 'editor' | 'terminal') => Promise<Workspace | undefined>;
	openFavorite: (favorite: FavoriteWorkspace) => Promise<void>;
	nextWorkspace: (offset: number) => void;
	moveWorkspace: (offset: number) => void;
	reorderWorkspace: (id: string, targetId: string) => void;
	closeWorkspace: (id: string) => void;
}

/** Own workspace creation, activation, ordering and close requests. */
export function useWorkspaceActions({
	workspaces,
	active,
	restoring,
	folderPickerOpen,
	terminalShell,
	setWorkspaces,
	setActive,
	focusEditor,
	requestEditorFocus,
	captureFocus,
	dismissLeader,
	showFolders,
	closeOverlay,
	report,
	run
}: Options): WorkspaceActions {
	const [creating, setCreating] = useState(false);
	const creatingRef = useRef(false);
	const latestRef = useRef({ workspaces, active, restoring, terminalShell, creating });
	useLayoutEffect(() => {
		latestRef.current = { workspaces, active, restoring, terminalShell, creating };
	}, [workspaces, active, restoring, terminalShell, creating]);
	// A workspace can finish opening after the user has left the picker.
	const pickerRevision = useRef(0);
	useLayoutEffect(() => {
		pickerRevision.current++;
	}, [active, folderPickerOpen]);
	const activate = useCallback(
		(id: string): void => {
			setActive(id);
			focusEditor();
		},
		[setActive, focusEditor]
	);
	const create = useCallback(
		async (kind: 'editor' | 'terminal' = 'editor', favorites = false): Promise<void> => {
			if (latestRef.current.creating || creatingRef.current) {
				return;
			}
			dismissLeader();
			showFolders(kind, favorites);
		},
		[dismissLeader, showFolders]
	);
	const createTerminal = useCallback(() => create('terminal'), [create]);
	const showFavorites = useCallback(() => create('editor', true), [create]);
	const openWorkspace = useCallback(
		async (path: string, kind: 'editor' | 'terminal'): Promise<Workspace | undefined> => {
			const {
				creating: isCreating,
				restoring: isRestoring,
				terminalShell: shell
			} = latestRef.current;
			if (isCreating || creatingRef.current || isRestoring) {
				return undefined;
			}
			creatingRef.current = true;
			setCreating(true);
			dismissLeader();
			const canFocus = captureFocus();
			const revision = pickerRevision.current;
			try {
				const added = await window.nido.createWorkspace(path, kind, shell);
				if (added) {
					setWorkspaces((old) => [...old, added]);
					if (revision === pickerRevision.current) {
						setActive(added.id);
						closeOverlay();
					}
					return added;
				}
				return undefined;
			} catch (error) {
				report(String(error));
				return undefined;
			} finally {
				creatingRef.current = false;
				setCreating(false);
				if (revision === pickerRevision.current && canFocus()) {
					requestEditorFocus();
				}
			}
		},
		[
			dismissLeader,
			captureFocus,
			setWorkspaces,
			setActive,
			closeOverlay,
			report,
			requestEditorFocus
		]
	);
	const openFavorite = useCallback(
		async (favorite: FavoriteWorkspace): Promise<void> => {
			const opened = latestRef.current.workspaces.find(
				(w) => w.root === favorite.root && (w.kind || 'editor') === favorite.kind
			);
			if (opened) {
				activate(opened.id);
			} else {
				await openWorkspace(favorite.root, favorite.kind);
			}
		},
		[activate, openWorkspace]
	);
	const nextWorkspace = useCallback(
		(offset: number): void => {
			const { workspaces: list, active: current } = latestRef.current;
			if (!list.length) {
				return;
			}
			activate(
				list[(list.findIndex((w) => w.id === current) + offset + list.length) % list.length]
					.id
			);
		},
		[activate]
	);
	const reorderWorkspace = useCallback(
		(id: string, targetId: string): void => {
			setWorkspaces((old) => {
				const index = old.findIndex((w) => w.id === id);
				const target = old.findIndex((w) => w.id === targetId);
				if (index < 0 || target < 0 || index === target) {
					return old;
				}
				const next = [...old];
				next.splice(index, 1);
				next.splice(target, 0, old[index]);
				return next;
			});
		},
		[setWorkspaces]
	);
	const moveWorkspace = useCallback(
		(offset: number): void => {
			const { workspaces: list, active: current } = latestRef.current;
			const index = list.findIndex((w) => w.id === current);
			const target = list[index + offset];
			if (index >= 0 && target) {
				reorderWorkspace(current, target.id);
			}
			focusEditor();
		},
		[reorderWorkspace, focusEditor]
	);
	const closeWorkspace = useCallback(
		(id: string): void => {
			const canFocus = captureFocus();
			run(
				window.nido.closeWorkspace(id).then(() => {
					if (canFocus()) {
						requestEditorFocus();
					}
				})
			);
		},
		[captureFocus, run, requestEditorFocus]
	);

	return {
		creating,
		create,
		createTerminal,
		showFavorites,
		activate,
		openWorkspace,
		openFavorite,
		nextWorkspace,
		moveWorkspace,
		reorderWorkspace,
		closeWorkspace
	};
}
