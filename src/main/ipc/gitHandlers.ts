import { dirname, isAbsolute, join } from 'node:path';
import { workspaceRelative as relative } from '../workspace/workspacePaths';
import type { Session } from '../session/session';
import type { GitStatus, NidoEvent } from '../../shared/types';
import { integer } from './validation';
import {
	gitStatus,
	gitDiff,
	gitStage,
	gitStageHunk,
	gitBlameLine,
	gitStageAll,
	gitCommit,
	gitStashes,
	gitStashPush,
	gitStashApply,
	gitStashDrop,
	gitHistory,
	gitCommitFiles,
	gitCommitDiff,
	gitFileHistory,
	gitFileCommitDiff,
	gitFileShow,
	gitBranches,
	gitSwitch,
	gitWorktrees,
	gitWorktreeAdd,
	gitWorktreeRemove,
	gitRemoteAction,
	gitRemoteAndSync,
	gitRoot
} from '../git/git';

/** IPC handlers for the Git panel and Git browser. */
export function registerGitHandlers({
	handle,
	session,
	text,
	sessions,
	send
}: {
	handle: (name: string, action: (...args: unknown[]) => unknown) => void;
	session: (id: unknown) => Session;
	text: (value: unknown) => string;
	sessions: Map<string, Session>;
	send: (event: NidoEvent) => void;
}): { changeBranch: <T>(current: Session, change: () => Promise<T>) => Promise<T> } {
	// Concurrent status requests for one folder share a single `git status` run.
	const statusRequests = new Map<string, ReturnType<typeof gitStatus>>();
	const statusGenerations = new Map<string, number>();
	const remoteSyncRequests = new Map<string, ReturnType<typeof gitRemoteAndSync>>();
	const previewStatuses = new WeakMap<Session, GitStatus>();
	const previews = new WeakMap<Session, object>();
	const pendingPreviews = new WeakMap<Session, Promise<string>>();
	// Show one diff at a time per session: a new preview supersedes the previous request, and
	// previews wait for each other so git processes do not pile up while moving through a list.
	function preview(current: Session, read: () => Promise<string>): Promise<string> {
		const request = {};
		previews.set(current, request);
		const pending = (pendingPreviews.get(current) || Promise.resolve())
			.catch(() => {})
			.then(() => {
				if (previews.get(current) !== request) {
					throw new Error('Git preview was superseded.');
				}
				if (sessions.get(current.workspace.id) !== current) {
					throw new Error('Git preview session is closed.');
				}
				return read();
			});
		pendingPreviews.set(current, pending);
		void pending
			.finally(() => {
				if (pendingPreviews.get(current) === pending) {
					pendingPreviews.delete(current);
					previews.delete(current);
				}
			})
			.catch(() => {});
		return pending;
	}
	// After Git changes files or the index, refresh the change marks in the editor and the
	// explorer of each session.
	const isActive = (open: Session): boolean =>
		sessions.get(open.workspace.id) === open && open.running !== false;

	async function refreshGitState(selected: Iterable<Session> = sessions.values()): Promise<void> {
		const list = [...selected].filter(isActive);
		await Promise.all(
			list.map(async (open) => {
				statusRequests.delete(open.workspace.root);
				statusGenerations.set(
					open.workspace.root,
					(statusGenerations.get(open.workspace.root) ?? 0) + 1
				);
				remoteSyncRequests.delete(open.workspace.root);
				previewStatuses.delete(open);
				try {
					await open.refreshGitSigns();
				} catch (error) {
					if (!isActive(open)) {
						return;
					}
					send({
						type: 'error',
						id: open.workspace.id,
						message: `Git updated, but editor marks could not refresh: ${String(error)}`
					});
				}
				if (isActive(open)) {
					send({ type: 'filesChanged', id: open.workspace.id });
				}
			})
		);
	}
	handle('gitStatus', (id, includeRemote) => {
		const current = session(id);
		const root = current.workspace.root;
		const generation = statusGenerations.get(root) ?? 0;
		let pending = statusRequests.get(root);
		if (!pending) {
			pending = gitStatus(root).finally(() => {
				if (statusRequests.get(root) === pending) {
					statusRequests.delete(root);
				}
			});
			statusRequests.set(root, pending);
		}
		void pending.then(
			(snapshot) => {
				if ((statusGenerations.get(root) ?? 0) === generation) {
					previewStatuses.set(current, snapshot);
				}
			},
			() => {}
		);
		if (includeRemote !== true) {
			return pending;
		}
		let pendingRemote = remoteSyncRequests.get(root);
		if (!pendingRemote) {
			pendingRemote = gitRemoteAndSync(root).finally(() => {
				if (remoteSyncRequests.get(root) === pendingRemote) {
					remoteSyncRequests.delete(root);
				}
			});
			remoteSyncRequests.set(root, pendingRemote);
		}
		return Promise.all([pending, pendingRemote]).then(([status, { remote, sync }]) => ({
			...status,
			remote,
			sync
		}));
	});
	handle('gitHistory', (id, skip, anchor) => {
		if (typeof skip !== 'number') {
			throw new Error('Invalid history offset.');
		}
		return gitHistory(
			session(id).workspace.root,
			skip,
			anchor === undefined ? undefined : text(anchor)
		);
	});
	handle('gitCommitFiles', (id, hash) => gitCommitFiles(session(id).workspace.root, text(hash)));
	handle('gitCommitDiff', (id, hash, path) => {
		const current = session(id);
		const commit = text(hash);
		const file = text(path);
		return preview(current, () => gitCommitDiff(current.workspace.root, commit, file));
	});
	handle('gitFileHistory', (id, path, skip = 0) => {
		const current = session(id);
		if (typeof skip !== 'number') {
			throw new Error('Invalid history offset.');
		}
		const target =
			typeof path === 'string' && path.trim()
				? path
				: current.state.buffers.find((buffer) => buffer.id === current.state.current)?.name;
		if (!target) {
			throw new Error('Open a saved file to view its Git history.');
		}
		return gitFileHistory(current.workspace.root, target, skip);
	});
	handle('gitFileCommitDiff', (id, hash, path, againstWorkingTree = false, commitPath) => {
		const current = session(id);
		const commit = text(hash);
		const file = text(path);
		const historicalPath = commitPath === undefined ? undefined : text(commitPath);
		return preview(current, () =>
			gitFileCommitDiff(
				current.workspace.root,
				commit,
				file,
				againstWorkingTree === true,
				historicalPath
			)
		);
	});
	handle('gitFileRestore', async (id, hash, path, commitPath) => {
		const current = session(id);
		const commit = text(hash);
		const file = text(path);
		const historicalPath = commitPath === undefined ? undefined : text(commitPath);
		const content = await gitFileShow(current.workspace.root, commit, file, historicalPath);
		const root = await gitRoot(current.workspace.root);
		const fullPath = isAbsolute(file) ? file : join(root, file);
		await current.replaceBufferContent(fullPath, content);
	});
	handle('gitBranches', (id) => gitBranches(session(id).workspace.root));
	/**
	 * Run `change`, which can rewrite the files of the repository of `current`. Refuses while
	 * any session with files from that repository has unsaved changes, then reloads the files.
	 */
	async function changeBranch<T>(
		current: Session,
		change: () => Promise<T>,
		unsavedMessage = 'Save unsaved editor changes before switching branches.',
		refreshOnError = false
	): Promise<T> {
		const root = await gitRoot(current.workspace.root);
		const affected: Session[] = [];
		const resolvedRoots = new Map<string, Promise<string | undefined>>();
		const resolveRoot = (directory: string): Promise<string | undefined> => {
			let lookup = resolvedRoots.get(directory);
			if (!lookup) {
				lookup = gitRoot(directory).catch(() => undefined);
				resolvedRoots.set(directory, lookup);
			}
			return lookup;
		};
		const matches = await Promise.all(
			[...sessions.values()].map(async (open) => {
				let sameRepository = open === current;
				if (!sameRepository) {
					// Navigation can open a file from this repository in another project's session.
					const directories = new Set([
						open.workspace.root,
						...open.state.buffers
							// Git resolves Windows short paths and junctions to the repository root.
							// A lexical containment check here would discard those aliases first.
							.filter(({ name }) => isAbsolute(name))
							.map(({ name }) => dirname(name))
					]);
					const roots = await Promise.all([...directories].map(resolveRoot));
					sameRepository = roots.some(
						(openRoot) => openRoot !== undefined && relative(root, openRoot) === ''
					);
				}
				if (!sameRepository) {
					return undefined;
				}
				return { open, modified: await open.modified() };
			})
		);
		for (const entry of matches) {
			if (!entry) {
				continue;
			}
			affected.push(entry.open);
			if (entry.modified) {
				throw new Error(unsavedMessage);
			}
		}
		const refreshAfter = async (): Promise<void> => {
			const running = affected.filter(isActive);
			try {
				await Promise.all(
					running.map(async (open) => {
						try {
							await open.refreshFiles();
						} catch (error) {
							if (isActive(open)) {
								throw error;
							}
						}
					})
				);
			} finally {
				await refreshGitState(running);
			}
		};
		let result: T;
		try {
			result = await change();
		} catch (error) {
			if (refreshOnError) {
				await refreshAfter().catch(() => {});
			}
			throw error;
		}
		await refreshAfter();
		return result;
	}
	// Switch (or create and switch to) a branch.
	handle('gitSwitch', async (id, name, create) => {
		const current = session(id);
		if (typeof create !== 'boolean') {
			throw new Error('Invalid branch action.');
		}
		await changeBranch(current, () => gitSwitch(current.workspace.root, text(name), create));
	});
	handle('gitWorktrees', (id) => gitWorktrees(session(id).workspace.root));
	handle('gitWorktreeAdd', (id, branch, createBranch) => {
		if (typeof createBranch !== 'boolean') {
			throw new Error('Invalid worktree action.');
		}
		return gitWorktreeAdd(session(id).workspace.root, text(branch), createBranch);
	});
	handle('gitWorktreeRemove', (id, worktreePath, force) =>
		gitWorktreeRemove(session(id).workspace.root, text(worktreePath), force === true)
	);
	handle('gitRemoteAction', (id, action, expected) => {
		if (
			(action !== 'fetch' && action !== 'pull' && action !== 'push') ||
			!expected ||
			typeof expected !== 'object' ||
			!('branch' in expected && 'remote' in expected && 'upstream' in expected)
		) {
			throw new Error('Invalid Git selection.');
		}
		const current = session(id);
		const target = {
			branch: text(expected.branch),
			remote: text(expected.remote),
			upstream: text(expected.upstream)
		};
		const change = async (): Promise<number | undefined> => {
			try {
				return await gitRemoteAction(current.workspace.root, action, target);
			} finally {
				const repoRoot = await gitRoot(current.workspace.root).catch(
					() => current.workspace.root
				);
				for (const open of sessions.values()) {
					const openRoot = await gitRoot(open.workspace.root).catch(
						() => open.workspace.root
					);
					if (open === current || relative(repoRoot, openRoot) === '') {
						remoteSyncRequests.delete(open.workspace.root);
						statusRequests.delete(open.workspace.root);
					}
				}
			}
		};
		return action === 'pull'
			? changeBranch(current, change, 'Save unsaved editor changes before pulling.', true)
			: change();
	});
	// `staged` chooses between the staged and the unstaged side of a file.
	function stagedFlag(value: unknown): boolean {
		if (typeof value !== 'boolean') {
			throw new Error('Invalid Git selection.');
		}
		return value;
	}
	// Show the diff of one changed file.
	handle('gitDiff', (id, path, staged) => {
		const isStaged = stagedFlag(staged);
		const current = session(id);
		const file = text(path);
		return preview(current, () =>
			gitDiff(current.workspace.root, file, isStaged, previewStatuses.get(current))
		);
	});
	// Toggle one change: stage it when it is unstaged, unstage it when `staged` is true.
	handle('gitStage', async (id, path, staged) => {
		const isStaged = stagedFlag(staged);
		const current = session(id);
		await gitStage(current.workspace.root, text(path), isStaged, previewStatuses.get(current));
		previewStatuses.delete(current);
		await refreshGitState();
	});
	handle('gitStageHunk', async (id, path, line, staged) => {
		const isStaged = stagedFlag(staged);
		const current = session(id);
		await gitStageHunk(current.workspace.root, text(path), integer(line), isStaged);
		previewStatuses.delete(current);
		await refreshGitState();
	});
	handle('gitBlameLine', async (id, path, line) => {
		const current = session(id);
		const info = await gitBlameLine(current.workspace.root, text(path), integer(line));
		send({
			type: 'notification',
			id: current.workspace.id,
			title: 'Git blame',
			message: info.uncommitted
				? 'Not committed yet'
				: `${info.shortHash} · ${info.author} (${info.date}) — ${info.summary}`,
			severity: 'info'
		});
		return info;
	});
	handle('gitStageAll', async (id) => {
		await gitStageAll(session(id).workspace.root);
		await refreshGitState();
	});
	handle('gitCommit', async (id, message) => {
		const result = await gitCommit(session(id).workspace.root, text(message));
		await refreshGitState();
		return result;
	});
	handle('gitStashes', (id) => gitStashes(session(id).workspace.root));
	handle('gitStashPush', async (id, message) => {
		const current = session(id);
		await changeBranch(
			current,
			() =>
				gitStashPush(
					current.workspace.root,
					message === undefined ? undefined : text(message)
				),
			'Save unsaved editor changes before stashing changes.'
		);
	});
	handle('gitStashApply', async (id, ref, pop) => {
		if (typeof pop !== 'boolean') {
			throw new Error('Invalid Git selection.');
		}
		const current = session(id);
		await changeBranch(
			current,
			() => gitStashApply(current.workspace.root, text(ref), pop),
			'Save unsaved editor changes before applying a stash.',
			true
		);
	});
	handle('gitStashDrop', async (id, ref) => {
		await gitStashDrop(session(id).workspace.root, text(ref));
		await refreshGitState();
	});
	return { changeBranch };
}
