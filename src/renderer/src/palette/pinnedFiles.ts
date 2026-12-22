const storageKey = 'nido.pinnedFiles';
const maxPinned = 9;

function loadMap(): Record<string, string[]> {
	try {
		const raw = localStorage.getItem(storageKey);
		if (!raw) {
			return {};
		}
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {};
		}
		const result: Record<string, string[]> = {};
		for (const [root, list] of Object.entries(parsed)) {
			if (Array.isArray(list)) {
				result[root] = list.filter((item): item is string => typeof item === 'string');
			}
		}
		return result;
	} catch {
		return {};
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
	if (!root) {
		return [];
	}
	return loadMap()[root] ?? [];
}

/** Toggle `path` in `root`'s pinned files list (adding at the end up to 9, or removing if present). */
export function togglePinnedFile(root: string, path: string): { pinned: boolean; files: string[] } {
	if (!root || !path) {
		return { pinned: false, files: [] };
	}
	const map = loadMap();
	const current = map[root] ?? [];
	const existing = current.indexOf(path);
	let next: string[];
	let pinned: boolean;
	if (existing >= 0) {
		next = current.filter((_, idx) => idx !== existing);
		pinned = false;
	} else {
		next = [...current, path].slice(-maxPinned);
		pinned = true;
	}
	map[root] = next;
	saveMap(map);
	return { pinned, files: next };
}

/** Remove `path` from `root`'s pinned files list. */
export function removePinnedFile(root: string, path: string): string[] {
	if (!root || !path) {
		return [];
	}
	const map = loadMap();
	const next = (map[root] ?? []).filter((item) => item !== path);
	map[root] = next;
	saveMap(map);
	return next;
}
