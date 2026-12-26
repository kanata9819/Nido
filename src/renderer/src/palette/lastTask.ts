import type { WorkspaceTask } from '../../../shared/types';
import { explorerPathKey } from '../explorer/explorerPaths';

const storageKey = 'nido.lastTasks';

function normalizeRoot(root: string): string {
	return explorerPathKey(root).replace(/\/+$/, '');
}

function loadMap(): Record<string, WorkspaceTask> {
	const result = Object.create(null) as Record<string, WorkspaceTask>;
	try {
		const raw = localStorage.getItem(storageKey);
		if (!raw) {
			return result;
		}
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return result;
		}
		for (const [root, entry] of Object.entries(parsed)) {
			const key = normalizeRoot(root);
			if (key && entry && typeof entry === 'object' && !Array.isArray(entry)) {
				result[key] = entry as WorkspaceTask;
			}
		}
		return result;
	} catch {
		return result;
	}
}

/** Last task run in `root`, if any. */
export function getLastTask(root: string): WorkspaceTask | undefined {
	const key = normalizeRoot(root);
	if (!key) {
		return undefined;
	}
	const map = loadMap();
	const entry = Object.hasOwn(map, key) ? map[key] : undefined;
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
	const key = normalizeRoot(root);
	if (!key) {
		return;
	}
	try {
		const map = loadMap();
		map[key] = task;
		localStorage.setItem(storageKey, JSON.stringify(map));
	} catch {
		// Ignore storage quota or private-mode errors.
	}
}
