import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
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
	openWorkspace: (path: string, kind: 'editor' | 'terminal') => Promise<void>;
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
	// A workspace can finish opening after the user has left the picker.
	const pickerRevision = useRef(0);
	useLayoutEffect(() => {
		pickerRevision.current++;
	}, [active, folderPickerOpen]);
	const activate = (id: string): void => {
		setActive(id);
		focusEditor();
	};
	const create = async (
		kind: 'editor' | 'terminal' = 'editor',
		favorites = false
	): Promise<void> => {
		if (creating || creatingRef.current) {
			return;
		}
		dismissLeader();
		showFolders(kind, favorites);
	};
	const openWorkspace = async (path: string, kind: 'editor' | 'terminal'): Promise<void> => {
		if (creating || creatingRef.current || restoring) {
			return;
		}
		creatingRef.current = true;
		setCreating(true);
		dismissLeader();
		const canFocus = captureFocus();
		const revision = pickerRevision.current;
		try {
			const added = await window.nido.createWorkspace(path, kind, terminalShell);
			if (added) {
				setWorkspaces((old) => [...old, added]);
				if (revision === pickerRevision.current) {
					setActive(added.id);
					closeOverlay();
				}
			}
		} catch (error) {
			report(String(error));
		} finally {
			creatingRef.current = false;
			setCreating(false);
			if (revision === pickerRevision.current && canFocus()) {
				requestEditorFocus();
			}
		}
	};
	const openFavorite = async (favorite: FavoriteWorkspace): Promise<void> => {
		const opened = workspaces.find(
			(w) => w.root === favorite.root && (w.kind || 'editor') === favorite.kind
		);
		if (opened) {
			activate(opened.id);
		} else {
			await openWorkspace(favorite.root, favorite.kind);
		}
	};
	const nextWorkspace = (offset: number): void => {
		if (!workspaces.length) {
			return;
		}
		activate(
			workspaces[
				(workspaces.findIndex((w) => w.id === active) + offset + workspaces.length) %
					workspaces.length
			].id
		);
	};
	const reorderWorkspace = (id: string, targetId: string): void => {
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
	};
	const moveWorkspace = (offset: number): void => {
		const index = workspaces.findIndex((w) => w.id === active);
		const target = workspaces[index + offset];
		if (index >= 0 && target) {
			reorderWorkspace(active, target.id);
		}
		focusEditor();
	};
	const closeWorkspace = (id: string): void => {
		const canFocus = captureFocus();
		run(
			window.nido.closeWorkspace(id).then(() => {
				if (canFocus()) {
					requestEditorFocus();
				}
			})
		);
	};

	return {
		creating,
		create,
		createTerminal: () => create('terminal'),
		showFavorites: () => create('editor', true),
		activate,
		openWorkspace,
		openFavorite,
		nextWorkspace,
		moveWorkspace,
		reorderWorkspace,
		closeWorkspace
	};
}
