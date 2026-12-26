import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitBranchEntry, GitWorktreeEntry, Workspace } from '../../../shared/types';
import { useErrorMessage, useI18n } from '../i18n';
import { filterItems } from './commands';
import PaletteItems from './PaletteItems';
import type { Item } from '../types';

type PendingWorktreeAction =
	| { kind: 'add'; branch: string; createBranch: boolean }
	| { kind: 'remove'; path: string; openWorkspaceId?: string };

function normalizePath(path: string): string {
	return path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

/** Palette for listing, opening as workspaces, creating, and removing Git worktrees. */
export default function WorktreePalette({
	workspaceId,
	workspaces,
	openWorkspace,
	activateWorkspace,
	closeWorkspace,
	onClose
}: {
	workspaceId: string;
	workspaces: Workspace[];
	openWorkspace: (path: string, kind: 'editor' | 'terminal') => Promise<void>;
	activateWorkspace: (id: string) => void;
	closeWorkspace: (id: string) => void | Promise<boolean>;
	onClose: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [query, setQuery] = useState('');
	const [selection, setSelection] = useState(0);
	const [worktrees, setWorktrees] = useState<GitWorktreeEntry[]>([]);
	const [branches, setBranches] = useState<GitBranchEntry[]>([]);
	const [loadedFor, setLoadedFor] = useState<string>();
	const [loadFailed, setLoadFailed] = useState(false);
	const [failure, setFailure] = useState('');
	const [pendingAction, setPendingAction] = useState<PendingWorktreeAction>();
	const loading = loadedFor !== workspaceId;
	const requestGenRef = useRef(0);

	const load = useCallback((): void => {
		const gen = ++requestGenRef.current;
		setLoadedFor(undefined);
		void Promise.all([
			window.nido.gitWorktrees(workspaceId),
			window.nido.gitBranches(workspaceId)
		])
			.then(([wtResult, branchResult]) => {
				if (gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(false);
				setFailure('');
				setWorktrees(wtResult);
				setBranches(branchResult);
				setLoadedFor(workspaceId);
			})
			.catch((error) => {
				if (gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(true);
				setWorktrees([]);
				setBranches([]);
				setFailure(String(error));
				setLoadedFor(workspaceId);
			});
	}, [workspaceId]);

	useEffect(() => {
		const gen = ++requestGenRef.current;
		let cancelled = false;
		void Promise.all([
			window.nido.gitWorktrees(workspaceId),
			window.nido.gitBranches(workspaceId)
		])
			.then(([wtResult, branchResult]) => {
				if (cancelled || gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(false);
				setFailure('');
				setWorktrees(wtResult);
				setBranches(branchResult);
				setLoadedFor(workspaceId);
			})
			.catch((error) => {
				if (cancelled || gen !== requestGenRef.current) {
					return;
				}
				setLoadFailed(true);
				setWorktrees([]);
				setBranches([]);
				setFailure(String(error));
				setLoadedFor(workspaceId);
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId]);

	useEffect(() => {
		if (!pendingAction) {
			return;
		}
		let cancelled = false;
		const run = async (): Promise<void> => {
			if (pendingAction.kind === 'add') {
				const created = await window.nido.gitWorktreeAdd(
					workspaceId,
					pendingAction.branch,
					pendingAction.createBranch
				);
				if (cancelled) {
					return;
				}
				await openWorkspace(created.path, 'editor');
				if (!cancelled) {
					onClose();
				}
				return;
			}
			if (pendingAction.openWorkspaceId) {
				const closed = await closeWorkspace(pendingAction.openWorkspaceId);
				if (closed === false || cancelled) {
					return;
				}
			}
			await window.nido.gitWorktreeRemove(workspaceId, pendingAction.path);
			if (!cancelled) {
				load();
			}
		};
		void run()
			.then(() => {
				if (!cancelled) {
					setPendingAction(undefined);
				}
			})
			.catch((error) => {
				if (!cancelled) {
					setPendingAction(undefined);
					setFailure(String(error));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [pendingAction, workspaceId, openWorkspace, closeWorkspace, onClose, load]);

	const filtered = useMemo(() => {
		const openByRoot = new Map<string, Workspace>();
		for (const ws of workspaces) {
			if (ws.kind !== 'terminal') {
				openByRoot.set(normalizePath(ws.root), ws);
			}
		}
		const list: Item[] = worktrees.map((wt) => {
			const openWs = openByRoot.get(normalizePath(wt.path));
			const isCurrent = openWs?.id === workspaceId;
			return {
				key: isCurrent ? '*' : wt.main ? t('main') : openWs ? t('open') : '',
				status: isCurrent ? 'current' : undefined,
				title: wt.branch || (wt.detached ? wt.head.slice(0, 7) : t('Bare worktree')),
				detail: wt.path,
				run: () => {
					if (openWs) {
						activateWorkspace(openWs.id);
						onClose();
						return;
					}
					void openWorkspace(wt.path, 'editor').then(
						() => onClose(),
						(error) => setFailure(String(error))
					);
				},
				...(!wt.main && !isCurrent
					? {
							close: () =>
								setPendingAction(
									(current) =>
										current ?? {
											kind: 'remove',
											path: wt.path,
											openWorkspaceId: openWs?.id
										}
								)
						}
					: {})
			};
		});
		const result = filterItems(list, query, 100);
		const trimmed = query.trim();
		if (trimmed && !loadFailed) {
			const checkedOutBranches = new Set(worktrees.map((wt) => wt.branch).filter(Boolean));
			const existingLocal = branches.some((b) => !b.remote && b.name === trimmed);
			if (!checkedOutBranches.has(trimmed)) {
				const createBranch = !existingLocal;
				result.push({
					key: '+',
					title: t('Create worktree for "{name}"', { name: trimmed }),
					detail: createBranch
						? t('Create new branch and open as workspace')
						: t('Checkout branch in new worktree and open as workspace'),
					run: () =>
						setPendingAction(
							(current) =>
								current ?? {
									kind: 'add',
									branch: trimmed,
									createBranch
								}
						)
				});
			}
		}
		return result;
	}, [
		worktrees,
		branches,
		workspaces,
		workspaceId,
		query,
		loadFailed,
		openWorkspace,
		activateWorkspace,
		onClose,
		t
	]);

	return (
		<PaletteItems
			panel="worktrees"
			filtered={loading ? [] : filtered}
			selection={selection}
			query={query}
			loading={loading}
			message={
				(!loading && failure && errorMessage(failure)) ||
				(!loading && !filtered.length
					? query
						? t('No matching worktrees.')
						: t('No worktrees found.')
					: '')
			}
			setQuery={setQuery}
			setSelection={setSelection}
			onClose={onClose}
		/>
	);
}
