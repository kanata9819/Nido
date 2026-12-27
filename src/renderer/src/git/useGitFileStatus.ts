import { onNidoEvent } from '../nidoEvents';
import { useEffect, useRef, useState } from 'react';
import type { BufferInfo, GitStatus } from '../../../shared/types';

import { gitFileKey, type Decoration } from '../explorer/fileDecorations';
export { gitFileKey, type Decoration } from '../explorer/fileDecorations';

const emptyDecorations: Record<string, Decoration> = {};

/** Names of Git's one-letter statuses, used in the decoration's tooltip. */
const statusLabels: Record<string, string> = {
	'?': 'Untracked',
	U: 'Conflict',
	M: 'Modified',
	A: 'Added',
	D: 'Deleted',
	R: 'Renamed',
	C: 'Copied',
	T: 'Type changed'
};

/** Map a Git status reply into explorer and tab decorations keyed by `gitFileKey`. */
export function gitStatusDecorations(
	status: Pick<GitStatus, 'root' | 'changes'>
): Record<string, Decoration> {
	const root = status.root.replace(/[\\/]+$/, '');
	const next: Record<string, Decoration> = {};
	// Worktree changes take precedence over the staged version of the same file.
	for (const change of [...status.changes].sort((a, b) => Number(b.staged) - Number(a.staged))) {
		// Untracked files (? in Git) are marked U.
		const code = change.status === '?' ? 'U' : change.status;
		const label = statusLabels[change.status] || change.status;
		next[gitFileKey(`${root}/${change.path}`)] = {
			code,
			title: `Git: ${label}${change.staged ? ' (staged)' : ''}`
		};
	}
	return next;
}

/**
 * Git status marks for the explorer and tabs, keyed by gitFileKey, and the checked-out branch
 * for the status bar. Polls git status every 3 seconds, slowing down to 30 seconds while
 * nothing changes, and refreshes at once when the window gains focus or files change.
 */
export function useGitFileStatus(
	workspaceId: string,
	buffers: BufferInfo[]
): { decorations: Record<string, Decoration>; branch: string | undefined } {
	const [result, setResult] = useState<{
		workspaceId: string;
		decorations: Record<string, Decoration>;
		branch: string;
	}>();
	const refreshRef = useRef<((activity?: boolean) => Promise<void>) | undefined>(undefined);
	const prevModifiedRef = useRef<{ workspaceId: string; map: Map<string, boolean> }>({
		workspaceId: '',
		map: new Map()
	});

	useEffect(() => {
		if (!workspaceId) {
			return;
		}
		const prev = prevModifiedRef.current;
		const nextMap = new Map<string, boolean>();
		let saved = false;
		for (const buf of buffers) {
			if (!buf.name) {
				continue;
			}
			nextMap.set(buf.name, buf.modified);
			if (
				prev.workspaceId === workspaceId &&
				prev.map.get(buf.name) === true &&
				!buf.modified
			) {
				saved = true;
			}
		}
		prevModifiedRef.current = { workspaceId, map: nextMap };
		if (saved) {
			void refreshRef.current?.(true);
		}
	}, [workspaceId, buffers]);

	useEffect(() => {
		if (!workspaceId) {
			return;
		}
		let cancelled = false;
		let pending = false;
		let queued = false;
		let timer: number | undefined;
		let interval = 3000;
		let snapshot: string | undefined;
		// The snapshot of a failed refresh, which matches no successful status.
		const failed = '\0failed';
		const refresh = async (activity = false): Promise<void> => {
			if (cancelled) {
				return;
			}
			window.clearTimeout(timer);
			if (activity) {
				interval = 3000;
				snapshot = undefined;
			}
			if (document.hidden) {
				timer = window.setTimeout(() => void refresh(), interval);
				return;
			}
			if (pending) {
				queued = true;
				return;
			}
			pending = true;
			try {
				const status = await window.nido.gitStatus(workspaceId);
				const next = gitStatusDecorations(status);
				if (!cancelled) {
					// A branch switch changes the status bar even when no file changed.
					const signature = JSON.stringify([status.branch, next]);
					interval = signature === snapshot ? Math.min(30_000, interval * 2) : 3000;
					snapshot = signature;
					setResult((previous) => {
						const paths = Object.keys(next);
						if (
							previous?.workspaceId === workspaceId &&
							previous.branch === status.branch &&
							Object.keys(previous.decorations).length === paths.length &&
							paths.every(
								(path) =>
									previous.decorations[path]?.code === next[path].code &&
									previous.decorations[path]?.title === next[path].title
							)
						) {
							return previous;
						}
						return { workspaceId, decorations: next, branch: status.branch };
					});
				}
			} catch {
				// A failed refresh says nothing about file status; keep the last successful snapshot.
				// Outside a repository every refresh fails, so failures back off like an unchanged
				// status instead of starting Git every 3 seconds; activity still refreshes at once.
				interval = snapshot === failed ? Math.min(30_000, interval * 2) : 3000;
				snapshot = failed;
			} finally {
				pending = false;
				if (queued) {
					queued = false;
					void refresh();
				} else if (!cancelled) {
					timer = window.setTimeout(() => void refresh(), interval);
				}
			}
		};
		const initial = window.setTimeout(() => void refresh(), 200);
		refreshRef.current = refresh;
		// Back off unchanged snapshots, retaining polling for external Git commands.
		const focus = (): void => {
			void refresh(true);
		};
		window.addEventListener('focus', focus);
		document.addEventListener('visibilitychange', focus);
		const unsubscribe = onNidoEvent((event) => {
			if (event.type === 'filesChanged' && event.id === workspaceId) {
				void refresh(true);
			}
		});
		return () => {
			cancelled = true;
			if (refreshRef.current === refresh) {
				refreshRef.current = undefined;
			}
			window.clearTimeout(initial);
			window.clearTimeout(timer);
			window.removeEventListener('focus', focus);
			document.removeEventListener('visibilitychange', focus);
			unsubscribe();
		};
	}, [workspaceId]);

	return result?.workspaceId === workspaceId
		? { decorations: result.decorations, branch: result.branch || undefined }
		: { decorations: emptyDecorations, branch: undefined };
}
