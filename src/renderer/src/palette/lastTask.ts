import type { WorkspaceTask } from '../../../shared/types';

const storageKey = 'nido.lastTasks';

function loadMap(): Record<string, WorkspaceTask> {
	try {
		const raw = localStorage.getItem(storageKey);
		if (!raw) {
			return {};
		}
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, WorkspaceTask>)
			: {};
	} catch {
		return {};
	}
}

/** Last task run in `root`, if any. */
export function getLastTask(root: string): WorkspaceTask | undefined {
	if (!root) {
		return undefined;
	}
	const entry = loadMap()[root];
	if (
		entry &&
		typeof entry.id === 'string' &&
		typeof entry.label === 'string' &&
		typeof entry.command === 'string'
	) {
		return entry;
	}
	return undefined;
}

/** Remember `task` as the most recently run task for `root`. */
export function setLastTask(root: string, task: WorkspaceTask): void {
	if (!root) {
		return;
	}
	try {
		const map = loadMap();
		map[root] = task;
		localStorage.setItem(storageKey, JSON.stringify(map));
	} catch {
		// Ignore storage quota or private-mode errors.
	}
}
