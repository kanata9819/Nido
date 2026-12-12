import { explorerPathKey } from '../explorer/explorerPaths';

// Recently opened files per workspace, so Quick Open lifts them to the top.
// Saved in localStorage keyed by workspace root.

const storageKey = 'nido.recentFiles';
const maxFilesPerWorkspace = 20;
const maxWorkspaces = 20;

type RecentMap = Record<string, string[]>;

let cachedStorage: Storage | undefined;
let cachedRaw: string | null | undefined;
let cachedMap: RecentMap = {};

function normalizeKey(root: string): string {
	return explorerPathKey(root).replace(/\/+$/, '');
}

function readMap(): RecentMap {
	try {
		const storage = globalThis.localStorage;
		const raw = storage?.getItem(storageKey) ?? null;
		if (storage === cachedStorage && raw === cachedRaw) {
			return cachedMap;
		}
		const parsed: unknown = JSON.parse(raw ?? '{}');
		const map: RecentMap = {};
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			for (const [key, value] of Object.entries(parsed)) {
				if (Array.isArray(value)) {
					map[key] = value.filter((item): item is string => typeof item === 'string');
				}
			}
		}
		cachedStorage = storage;
		cachedRaw = raw;
		cachedMap = map;
		return map;
	} catch {
		return {};
	}
}

/** The recently opened relative file paths for a workspace, newest first. */
export function recentFilePaths(workspaceRoot: string): string[] {
	if (!workspaceRoot) {
		return [];
	}
	return readMap()[normalizeKey(workspaceRoot)] ?? [];
}

/** Record a successful open or remove a failed path from Quick Open history. */
export function rememberFile(workspaceRoot: string, filePath: string, opened = true): void {
	if (!workspaceRoot || !filePath) {
		return;
	}
	try {
		const storage = globalThis.localStorage;
		const key = normalizeKey(workspaceRoot);
		const map = { ...readMap() };
		const existing = map[key] ?? [];
		const normalizedPath = filePath.replaceAll('\\', '/');
		const remaining = existing.filter(
			(other) => other.replaceAll('\\', '/') !== normalizedPath
		);
		if (!opened && remaining.length === existing.length) {
			return;
		}
		const next = opened ? [filePath, ...remaining].slice(0, maxFilesPerWorkspace) : remaining;
		// Re-insert key at the end so oldest workspaces can be pruned.
		delete map[key];
		if (next.length) {
			map[key] = next;
		}
		const keys = Object.keys(map);
		while (keys.length > maxWorkspaces) {
			delete map[keys.shift()!];
		}
		const raw = JSON.stringify(map);
		storage?.setItem(storageKey, raw);
		cachedStorage = storage;
		cachedRaw = raw;
		cachedMap = map;
	} catch {
		// Remembering recent files is a convenience; opening still works without storage.
	}
}
