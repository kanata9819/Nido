import { defaultSearchOptions } from '../../../shared/search';
import type { SearchMatch } from '../../../shared/types';
import { onNidoEvent } from '../nidoEvents';
import type { SavedSearchSelection } from './useWorkspaceSearch';

export interface LastSearchEntry {
	query: string;
	options: typeof defaultSearchOptions;
	replacement: string;
	replace: boolean;
	selection: SavedSearchSelection;
	hasOpened: boolean;
	excluded: SearchMatch[];
	matches: SearchMatch[];
}

/**
 * Each workspace's last search, so reopening the panel continues it and Alt+N / Alt+P can
 * step through matches from the editor.
 */
export const lastSearches = new Map<string, LastSearchEntry>();

let exitListenerRegistered = false;

export function ensureExitCleanup(): void {
	if (exitListenerRegistered || typeof window === 'undefined' || !window.nido?.onEvent) {
		return;
	}
	exitListenerRegistered = true;
	onNidoEvent((event) => {
		if (event.type === 'exit') {
			lastSearches.delete(event.id);
		}
	});
}

/** Seed the workspace search query before opening the panel (e.g. word under cursor). */
export function seedWorkspaceSearch(workspaceId: string, query: string): void {
	const previous = lastSearches.get(workspaceId);
	lastSearches.set(workspaceId, {
		query,
		options: { ...(previous?.options ?? defaultSearchOptions), regex: false },
		replacement: previous?.replacement ?? '',
		replace: previous?.replace ?? false,
		selection: { index: 0, match: undefined },
		hasOpened: false,
		excluded: [],
		matches: []
	});
}

// Repeated shortcuts advance from the last successful open in this result list.
const pendingSteps = new WeakMap<SearchMatch[], Promise<boolean>>();

/**
 * Jump to the next (+1) or previous (-1) match of the workspace's last search without
 * reopening the search panel. Returns true when a match was opened.
 */
export async function stepLastSearchMatch(workspaceId: string, offset: 1 | -1): Promise<boolean> {
	const saved = lastSearches.get(workspaceId);
	if (!saved || saved.matches.length === 0) {
		return false;
	}
	const { matches } = saved;
	const jump = (): Promise<boolean> => openAdjacentMatch(workspaceId, matches, offset);
	const previous = pendingSteps.get(matches);
	const step = previous ? previous.then(jump, jump) : jump();
	pendingSteps.set(matches, step);
	try {
		return await step;
	} finally {
		if (pendingSteps.get(matches) === step) {
			pendingSteps.delete(matches);
		}
	}
}

async function openAdjacentMatch(
	workspaceId: string,
	matches: SearchMatch[],
	offset: 1 | -1
): Promise<boolean> {
	const saved = lastSearches.get(workspaceId);
	if (saved?.matches !== matches) {
		return false;
	}
	const count = matches.length;
	// The panel highlights row zero automatically, even before the first jump.
	const start =
		!saved.hasOpened && saved.selection.index === 0 && offset === 1
			? -1
			: saved.selection.index;
	const nextIndex = (start + offset + count) % count;
	const match = saved.matches[nextIndex];
	if (!match) {
		return false;
	}
	await window.nido.openFile(workspaceId, match.path, match.line, match.column);
	if (lastSearches.get(workspaceId) !== saved) {
		return false;
	}
	lastSearches.set(workspaceId, {
		...saved,
		hasOpened: true,
		selection: { index: nextIndex, match }
	});
	return true;
}
