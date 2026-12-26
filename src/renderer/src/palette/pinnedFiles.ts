import { explorerPathKey } from '../explorer/explorerPaths';

const storageKey = 'nido.pinnedFiles';
const maxPinned = 9;

function normalizeRoot(root: string): string {
	return explorerPathKey(root).replace(/\/+$/, '');
}

function normalizeRelativePath(path: string): string | null {
	const normalized = path.replaceAll('\\', '/').trim();
	if (
		!normalized ||
		normalized.startsWith('/') ||
		normalized.startsWith('\\\\') ||
		/^[A-Za-z]:\//.test(normalized) ||
		normalized === '..' ||
		normalized.startsWith('../') ||
		normalized.includes('/../') ||
		normalized.endsWith('/..')
	) {
		return null;
	}
	return normalized;
}

function sanitizeList(list: unknown[]): string[] {
	const seen = new Set<string>();
	const cleaned: string[] = [];
	for (const item of list) {
		if (typeof item !== 'string') {
			continue;
		}
		const norm = normalizeRelativePath(item);
		if (norm && !seen.has(norm)) {
			seen.add(norm);
			cleaned.push(norm);
		}
	}
	return cleaned.slice(-maxPinned);
}

function loadMap(): Record<string, string[]> {
	const result = Object.create(null) as Record<string, string[]>;
	try {
		const raw = localStorage.getItem(storageKey);
		if (!raw) {
			return result;
		}
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return result;
		}
		for (const [root, list] of Object.entries(parsed)) {
			if (!Array.isArray(list)) {
				continue;
			}
			const key = normalizeRoot(root);
			if (!key) {
				continue;
			}
			const merged = sanitizeList([
				...(Object.hasOwn(result, key) ? result[key] : []),
				...list
			]);
			if (merged.length > 0) {
				result[key] = merged;
			}
		}
		return result;
	} catch {
		return result;
	}
}

function saveMap(map: Record<string, string[]>): void {
	try {
		localStorage.setItem(storageKey, JSON.stringify(map));
	} catch {
		// Ignore storage quota or private-mode errors.
	}
}

/** Up to 9 pinned relative file paths for `root`. */
export function getPinnedFiles(root: string): string[] {
	const key = normalizeRoot(root);
	if (!key) {
		return [];
	}
	const map = loadMap();
	return Object.hasOwn(map, key) ? map[key] : [];
}

/** Toggle `path` in `root`'s pinned files list (adding at the end up to 9, or removing if present). */
export function togglePinnedFile(root: string, path: string): { pinned: boolean; files: string[] } {
	const key = normalizeRoot(root);
	const normPath = normalizeRelativePath(path);
	if (!key || !normPath) {
		return { pinned: false, files: [] };
	}
	const map = loadMap();
	const current = Object.hasOwn(map, key) ? map[key] : [];
	const existing = current.indexOf(normPath);
	let next: string[];
	let pinned: boolean;
	if (existing >= 0) {
		next = current.filter((_, idx) => idx !== existing);
		pinned = false;
	} else {
		next = [...current, normPath].slice(-maxPinned);
		pinned = true;
	}
	if (next.length > 0) {
		map[key] = next;
	} else {
		delete map[key];
	}
	saveMap(map);
	return { pinned, files: next };
}

/** Remove `path` from `root`'s pinned files list. */
export function removePinnedFile(root: string, path: string): string[] {
	const key = normalizeRoot(root);
	const normPath = normalizeRelativePath(path);
	if (!key || !normPath) {
		return getPinnedFiles(root);
	}
	const map = loadMap();
	const current = Object.hasOwn(map, key) ? map[key] : [];
	const next = current.filter((item) => item !== normPath);
	if (next.length > 0) {
		map[key] = next;
	} else {
		delete map[key];
	}
	saveMap(map);
	return next;
}

/** Return the cached list for `workspaceRoot`, or read fresh pins when `workspaceRoot` changed. */
export function resolvePinnedFilesState(
	state: { root: string; files: string[] },
	workspaceRoot: string,
	read: (root: string) => string[] = getPinnedFiles
): string[] {
	return state.root === workspaceRoot ? state.files : read(workspaceRoot);
}
