import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { FavoriteWorkspace, SavedWorkspace } from '../../shared/types';
import type { GitHubTab, GitHubTabLayout } from '../../shared/github';

// Reading and writing the JSON files that Nido keeps in its user data folder: the workspace
// layout (restored on the next launch) and the favorite workspaces. Every file is validated
// when read, and written through a temporary file so an interrupted write leaves the old file.

/** The saved window and workspaces, in workspaces.json. `active` indexes `workspaces`. */
export interface SavedLayout {
	version: 1;
	window?: { width: number; height: number; maximized: boolean };
	workspaces: SavedWorkspace[];
	active: number;
}

/** Read the layout, falling back to its backup (.bak) when the file is missing or damaged. */
export async function readLayout(path: string): Promise<SavedLayout> {
	try {
		return parseLayout(await readFile(path, 'utf8'));
	} catch (error) {
		// Keep a last-known-good layout available after interrupted or corrupt writes.
		try {
			return parseLayout(await readFile(`${path}.bak`, 'utf8'));
		} catch (backupError) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				if ((backupError as NodeJS.ErrnoException).code === 'ENOENT') {
					return { version: 1, workspaces: [], active: 0 };
				}
				throw backupError;
			}
			throw error;
		}
	}
}

// Limits for untitled buffers kept in the layout, matching untitledRecoveryLimitMessage.
const maxUntitledBuffers = 100;
const maxUntitledBytes = 8 * 1024 * 1024;
const maxTotalUntitledBytes = 16 * 1024 * 1024;

type SavedDraft = NonNullable<SavedWorkspace['untitled']>[number];

/** Whether a saved untitled buffer is well formed before inspecting its lines. */
function validDraftMetadata(draft: SavedDraft): boolean {
	return (
		!!draft &&
		(draft.id === undefined ||
			(typeof draft.id === 'string' && /^[a-f0-9-]{36}:\d+$/.test(draft.id))) &&
		(draft.index === undefined || (Number.isSafeInteger(draft.index) && draft.index > 0)) &&
		Array.isArray(draft.lines) &&
		draft.lines.length > 0 &&
		typeof draft.endOfLine === 'boolean' &&
		['unix', 'dos', 'mac'].includes(draft.fileformat) &&
		Number.isSafeInteger(draft.line) &&
		draft.line > 0 &&
		Number.isSafeInteger(draft.column) &&
		draft.column >= 0
	);
}

/** Whether a workspace's untitled buffers are valid and together within the total limit. */
function validDrafts(drafts: SavedWorkspace['untitled']): boolean {
	if (drafts === undefined) {
		return true;
	}
	if (!Array.isArray(drafts) || drafts.length > maxUntitledBuffers) {
		return false;
	}
	let total = 0;
	for (const draft of drafts) {
		if (!validDraftMetadata(draft)) {
			return false;
		}
		let bytes = 0;
		for (const line of draft.lines) {
			if (typeof line !== 'string' || line.includes('\n')) {
				return false;
			}
			bytes += Buffer.byteLength(line) + 1;
			if (bytes > maxUntitledBytes + 1) {
				return false;
			}
		}
		total += bytes;
		if (total > maxTotalUntitledBytes + drafts.length) {
			return false;
		}
	}
	return true;
}

/** Whether an open file entry has an absolute path and a valid cursor. */
function validFile(file: SavedWorkspace['files'][number]): boolean {
	return (
		!!file &&
		typeof file.path === 'string' &&
		isAbsolute(file.path) &&
		Number.isSafeInteger(file.line) &&
		file.line > 0 &&
		Number.isSafeInteger(file.column) &&
		file.column >= 0
	);
}

function validGitHubTab(tab: GitHubTab): boolean {
	if (
		!tab ||
		(tab.kind !== 'issue' && tab.kind !== 'pr') ||
		(tab.filesBefore !== undefined &&
			(!Number.isSafeInteger(tab.filesBefore) || tab.filesBefore < 0)) ||
		!Number.isSafeInteger(tab.number) ||
		tab.number < 1 ||
		typeof tab.title !== 'string' ||
		typeof tab.url !== 'string'
	) {
		return false;
	}
	const url = URL.parse(tab.url);
	return (
		!!url &&
		(url.protocol === 'https:' || url.protocol === 'http:') &&
		!url.username &&
		!url.password
	);
}

/** Validate the metadata shared by layout checkpoints and layout updates from the renderer. */
export function validGitHubTabLayout(value: unknown): value is GitHubTabLayout {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const layout = value as GitHubTabLayout;
	return (
		Array.isArray(layout.tabs) &&
		layout.tabs.every(validGitHubTab) &&
		new Set(layout.tabs.map(({ url }) => url)).size === layout.tabs.length &&
		(layout.selectedUrl === undefined ||
			layout.tabs.some(({ url }) => url === layout.selectedUrl))
	);
}

/** Whether a saved workspace is well formed. */
function validWorkspace(w: SavedWorkspace): boolean {
	return (
		!!w &&
		(w.kind === undefined || w.kind === 'editor' || w.kind === 'terminal') &&
		(w.terminal === undefined || typeof w.terminal === 'boolean') &&
		typeof w.root === 'string' &&
		isAbsolute(w.root) &&
		typeof w.current === 'string' &&
		(w.githubTabs === undefined || validGitHubTabLayout(w.githubTabs)) &&
		validDrafts(w.untitled) &&
		(w.currentUntitled === undefined ||
			(Number.isSafeInteger(w.currentUntitled) &&
				w.currentUntitled >= 0 &&
				w.currentUntitled < (w.untitled?.length ?? 0))) &&
		Array.isArray(w.files) &&
		w.files.every(validFile)
	);
}

/** Validate a layout object; throws on anything malformed. */
function validateLayout(data: SavedLayout): SavedLayout {
	if (
		!data ||
		data.version !== 1 ||
		!Number.isInteger(data.active) ||
		!Array.isArray(data.workspaces) ||
		!data.workspaces.every(validWorkspace)
	) {
		throw new Error('Invalid saved workspace data.');
	}
	return data;
}

/** Parse and validate a layout file; throws on anything malformed. */
function parseLayout(content: string): SavedLayout {
	return validateLayout(JSON.parse(content) as SavedLayout);
}

/**
 * Write the layout. The previous valid layout is kept as a backup first, so a crash during the
 * write can still restore it. `replaceBackup` writes the new layout to both files instead.
 */
export async function writeLayout(
	path: string,
	data: SavedLayout,
	options: { replaceBackup?: boolean } = {}
): Promise<void> {
	validateLayout(data);
	const serialized = JSON.stringify(data);
	const backup = `${path}.bak`;
	let afterWrite = options.replaceBackup ? serialized : undefined;
	if (!options.replaceBackup) {
		for (const source of [path, backup]) {
			let previous: SavedLayout;
			let content: string;
			try {
				content = await readFile(source, 'utf8');
				if (content === serialized) {
					// A prior repair may have written the primary but failed to prune the backup.
					continue;
				}
				previous = parseLayout(content);
			} catch (error) {
				if (
					(error as NodeJS.ErrnoException).code === 'ENOENT' ||
					error instanceof SyntaxError ||
					(error instanceof Error && error.message === 'Invalid saved workspace data.')
				) {
					continue;
				}
				throw error;
			}
			const retained = retainExistingDrafts(previous, data);
			if (source === path) {
				await writeJson(backup, retained === previous ? content : JSON.stringify(retained));
			} else if (retained !== previous) {
				// Keep the only valid copy intact until the repaired primary is on disk.
				afterWrite = JSON.stringify(retained);
			}
			break;
		}
	}
	await writeJson(path, serialized);
	if (afterWrite !== undefined) {
		await writeJson(backup, afterWrite);
	}
}

/** A backup must not resurrect drafts that have since been saved or discarded. */
function retainExistingDrafts(previous: SavedLayout, current: SavedLayout): SavedLayout {
	const ids = new Set<string>();
	for (const workspace of current.workspaces) {
		if (!workspace.untitled) {
			continue;
		}
		for (const draft of workspace.untitled) {
			if (draft.id) {
				ids.add(draft.id);
			}
		}
	}
	let changed = false;
	const workspaces = previous.workspaces.map((workspace) => {
		if (!workspace.untitled) {
			return workspace;
		}
		const retained: SavedDraft[] = [];
		const removedPositions: number[] = [];
		for (const draft of workspace.untitled) {
			if (draft.id && ids.has(draft.id)) {
				retained.push(draft);
			} else if (draft.index !== undefined) {
				removedPositions.push(draft.index);
			}
		}
		if (retained.length === workspace.untitled.length && retained.length > 0) {
			return workspace;
		}
		changed = true;
		const active =
			workspace.currentUntitled === undefined
				? undefined
				: workspace.untitled[workspace.currentUntitled];
		const currentUntitled = active ? retained.indexOf(active) : -1;
		const rest = { ...workspace };
		delete rest.untitled;
		delete rest.currentUntitled;
		return {
			...rest,
			...(retained.length
				? {
						untitled: retained.map((draft) => {
							const index = draft.index;
							if (index === undefined || !removedPositions.length) {
								return draft;
							}
							let shift = 0;
							for (const position of removedPositions) {
								if (position < index) {
									shift++;
								}
							}
							return shift ? { ...draft, index: index - shift } : draft;
						})
					}
				: {}),
			...(currentUntitled >= 0 ? { currentUntitled } : {})
		};
	});
	return changed ? { ...previous, workspaces } : previous;
}

/**
 * Favorites have no backup, so damaged data would make every later read and change fail until
 * the file was deleted by hand. It is moved aside to `favorites.json.invalid`, where it can
 * still be recovered, and the list starts empty.
 */
export async function readFavorites(path: string): Promise<FavoriteWorkspace[]> {
	let content: string;
	try {
		content = await readFile(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return [];
		}
		throw error;
	}
	try {
		return parseFavorites(content);
	} catch {
		try {
			await rename(path, `${path}.invalid`);
		} catch (error) {
			// A simultaneous read may have moved it already.
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw error;
			}
		}
		return [];
	}
}

function parseFavorites(content: string): FavoriteWorkspace[] {
	const data: unknown = JSON.parse(content);
	if (
		!Array.isArray(data) ||
		!data.every(
			(w) =>
				w &&
				typeof w.root === 'string' &&
				isAbsolute(w.root) &&
				typeof w.name === 'string' &&
				(w.kind === 'editor' || w.kind === 'terminal')
		)
	) {
		throw new Error('Invalid favorite workspace data.');
	}
	return data;
}

export async function writeFavorites(path: string, data: FavoriteWorkspace[]): Promise<void> {
	await writeJson(path, JSON.stringify(data));
}

/** Write JSON atomically: to a unique temporary file first, then renamed over the target. */
async function writeJson(path: string, serialized: string): Promise<void> {
	const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
		await rename(tempPath, path);
	} catch (error) {
		await rm(tempPath, { force: true }).catch(() => {});
		throw error;
	}
}
