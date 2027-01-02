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
import type { GitChange, GitRemoteAction, GitRemoteInfo, GitStatus } from '../../../shared/types';
import { useGitDiff } from './useGitDiff';

/** The outcome of the last remote action, shown as a banner: an English message and its values. */
export interface GitRemoteNotice {
	message: string;
	values: Record<string, string | number>;
}

/** Identifies a change in the list; a file can be both staged and unstaged. */
export const gitChangeKey = (change: GitChange): string => `${change.staged}:${change.path}`;
const key = gitChangeKey;

/** State and Git actions of the Git panel. */
export function useGitPanel({
	workspaceId,
	onBusyChange,
	onLockedChange,
	message,
	setMessage
}: {
	workspaceId: string;
	onBusyChange?: (busy: boolean) => void;
	onLockedChange?: (locked: boolean) => void;
	message: string;
	setMessage: (message: string) => void;
}): {
	status: GitStatus | undefined;
	selected: string;
	setSelected: Dispatch<SetStateAction<string>>;
	error: string;
	notice: string;
	remoteNotice: GitRemoteNotice | undefined;
	busy: boolean;
	changes: GitChange[];
	current: GitChange | undefined;
	stagedCount: number;
	unstagedCount: number;
	/** The commit button can commit: something is staged, or a merge waits for its commit. */
	canCommit: boolean;
	diff: string;
	run: (action: () => Promise<unknown>) => Promise<void>;
	stage: () => void;
	stageAll: () => void;
	commit: () => void;
	remoteAction: (action: GitRemoteAction) => void;
} {
	const [status, setStatus] = useState<GitStatus>();
	const [selected, setSelected] = useState('');
	const [error, setError] = useState('');
	const [notice, setNotice] = useState('');
	const [remoteNotice, setRemoteNotice] = useState<GitRemoteNotice>();
	const [busy, setBusy] = useState(false);
	const [loadedWorkspace, setLoadedWorkspace] = useState<string>();
	// Set while an action runs, so a second one cannot start before React re-renders.
	const locked = useRef(false);
	const generation = useRef(0);
	const effectiveBusy = busy || loadedWorkspace !== workspaceId;
	// Staged changes first, then unstaged ones.
	const changes = useMemo(
		() => [...(status?.changes || [])].sort((a, b) => Number(b.staged) - Number(a.staged)),
		[status]
	);
	const current = useMemo(
		() => changes.find((change) => key(change) === selected),
		[changes, selected]
	);
	const stagedCount = useMemo(
		() => changes.reduce((total, change) => total + (change.staged ? 1 : 0), 0),
		[changes]
	);
	const unstagedCount = changes.length - stagedCount;
	const canCommit = stagedCount > 0 || !!status?.merging;

	// Show a new status, keeping the selection on the same change, or the same file on the other
	// side when it was staged or unstaged, or else the first change in the list. Git reports
	// changes by path, but the list shows the staged ones first.
	const applyStatus = useCallback((next: GitStatus): void => {
		setStatus(next);
		setSelected((previous) => {
			const first =
				next.changes.find((change) => key(change) === previous) ||
				next.changes.find(
					(change) => change.path === previous.slice(previous.indexOf(':') + 1)
				) ||
				next.changes.find((change) => change.staged) ||
				next.changes[0];
			if (first) {
				return key(first);
			}
			return '';
		});
	}, []);

	async function refresh(
		expectedGeneration = generation.current
	): Promise<GitStatus | undefined> {
		const next = await window.nido.gitStatus(workspaceId, true);
		if (expectedGeneration !== generation.current) {
			return undefined;
		}
		applyStatus(next);
		return next;
	}

	/** Run one Git action at a time, then reload the status and pass it to `after`. */
	async function run<T>(
		action: () => Promise<T>,
		after?: (next: GitStatus, result: T) => void
	): Promise<void> {
		if (locked.current) {
			return;
		}
		const requestGeneration = generation.current;
		locked.current = true;
		setBusy(true);
		setError('');
		setNotice('');
		setRemoteNotice(undefined);
		try {
			const result = await action();
			if (requestGeneration !== generation.current) {
				return;
			}
			const next = await refresh(requestGeneration);
			if (requestGeneration !== generation.current || !next) {
				return;
			}
			after?.(next, result);
		} catch (failure) {
			if (requestGeneration === generation.current) {
				setError(String(failure));
			}
		} finally {
			if (requestGeneration === generation.current) {
				locked.current = false;
				setBusy(false);
			}
		}
	}

	useLayoutEffect(() => {
		onBusyChange?.(effectiveBusy);
		onLockedChange?.(busy);
	}, [busy, effectiveBusy, onBusyChange, onLockedChange]);

	useLayoutEffect(() => {
		return () => {
			onBusyChange?.(false);
			onLockedChange?.(false);
		};
	}, [onBusyChange, onLockedChange]);

	// Load the status when the panel opens or the workspace changes.
	useEffect(() => {
		let cancelled = false;
		const gen = generation;
		gen.current++;
		locked.current = true;
		void window.nido
			.gitStatus(workspaceId, true)
			.then(
				(next) => {
					if (!cancelled) {
						setError('');
						setNotice('');
						setRemoteNotice(undefined);
						applyStatus(next);
					}
				},
				(failure) => {
					if (!cancelled) {
						setNotice('');
						setRemoteNotice(undefined);
						setError(String(failure));
					}
				}
			)
			.finally(() => {
				if (!cancelled) {
					locked.current = false;
					setBusy(false);
					setLoadedWorkspace(workspaceId);
				}
			});
		return () => {
			cancelled = true;
			gen.current++;
		};
	}, [workspaceId, applyStatus]);

	const diff = useGitDiff(workspaceId, current, status);

	/** Stage the selected change, or unstage it when it is staged. */
	function stage(): void {
		if (current) {
			void run(() => window.nido.gitStage(workspaceId, current.path, current.staged));
		}
	}

	function commit(): void {
		if (!message.trim() || !canCommit) {
			return;
		}
		void run(
			() => window.nido.gitCommit(workspaceId, message),
			(_next, result) => {
				setMessage('');
				setNotice(result);
			}
		);
	}

	function stageAll(): void {
		if (unstagedCount) {
			void run(() => window.nido.gitStageAll(workspaceId));
		}
	}

	/** A rejected Pull can still fetch, and Fetch all can update some remotes before failing. */
	const runRemote: typeof run = (action, after) => {
		const requestGeneration = generation.current;
		return run(
			() =>
				action().catch(async (failure) => {
					// Keep the action's error if refreshing the comparison also fails.
					if (requestGeneration === generation.current) {
						await refresh(requestGeneration).catch(() => {});
					}
					throw failure;
				}),
			after
		);
	};

	function remoteAction(action: GitRemoteAction): void {
		const target = status?.remote;
		const before = status?.sync;
		if (target) {
			void runRemote(
				() => window.nido.gitRemoteAction(workspaceId, action, target),
				(next, pulled) =>
					setRemoteNotice(remoteResult(action, target, before, next, pulled))
			);
		}
	}

	return {
		status,
		selected,
		setSelected,
		error,
		notice,
		remoteNotice,
		busy: effectiveBusy,
		changes,
		current,
		stagedCount,
		unstagedCount,
		canCommit,
		diff,
		run,
		stage,
		stageAll,
		commit,
		remoteAction
	};
}

/** What a finished push, pull or fetch did, from the sync state before and after it. */
function remoteResult(
	action: GitRemoteAction,
	target: GitRemoteInfo,
	before: GitStatus['sync'],
	next: GitStatus,
	pulled: number | undefined
): GitRemoteNotice {
	const sync = next.sync;
	const destination = sync?.upstream || '';
	const upstream =
		destination ||
		(target.upstream ? `${target.remote}/${target.upstream.slice('refs/heads/'.length)}` : '');
	if (action === 'push') {
		if (!target.upstream) {
			return {
				message: destination ? 'Published {branch} to {upstream}.' : 'Published {branch}.',
				values: { branch: next.branch, upstream: destination }
			};
		}
		const count = before?.ahead ?? 0;
		return count
			? {
					message:
						count === 1
							? 'Pushed 1 commit to {upstream}.'
							: 'Pushed {count} commits to {upstream}.',
					values: { count, upstream }
				}
			: {
					message: 'Push complete. {upstream} is up to date.',
					values: { upstream }
				};
	}
	if (action === 'pull') {
		if (pulled === undefined) {
			return { message: 'Pull complete.', values: {} };
		}
		const count = pulled;
		return count
			? {
					message:
						count === 1
							? 'Pulled 1 commit from {upstream}.'
							: 'Pulled {count} commits from {upstream}.',
					values: {
						count,
						upstream:
							destination ||
							`${target.remote}/${target.upstream.slice('refs/heads/'.length)}`
					}
				}
			: { message: 'Pull complete. Already up to date.', values: {} };
	}
	const behind = sync?.behind ?? 0;
	return behind
		? {
				message:
					behind === 1
						? 'Fetch complete. 1 commit to pull.'
						: 'Fetch complete. {count} commits to pull.',
				values: { count: behind }
			}
		: { message: 'Fetch complete.', values: {} };
}
