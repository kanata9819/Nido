import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import type { FileAction, NidoEvent } from '../../shared/types';
import type { SearchOptions } from '../../shared/search';
import type { Session } from '../session/session';
import { workspaceRelative as relative } from '../workspace/workspacePaths';

/** IPC handlers for the explorer, file search, text search and replacement. */
export function registerFileHandlers({
	handle,
	session,
	text,
	integer,
	sessions,
	sleepingFiles,
	send,
	trash
}: {
	handle: (name: string, action: (...args: unknown[]) => unknown) => void;
	session: (id: unknown) => Session;
	text: (value: unknown) => string;
	integer: (value: unknown, max?: number) => number;
	sessions: Map<string, Session>;
	/** Files open in sleeping workspaces, which have no Session until they wake. */
	sleepingFiles: () => string[];
	send: (event: NidoEvent) => void;
	trash: (path: string) => Promise<void>;
}): void {
	/** Refresh the explorer and Git marks of every workspace showing the same folder. */
	const filesChanged = (current: Session): void => {
		for (const open of sessions.values()) {
			if (open.workspace.root === current.workspace.root) {
				send({ type: 'filesChanged', id: open.workspace.id });
			}
		}
	};
	/** Whether another running or sleeping workspace holds this path or a child of it. */
	const openInOtherWorkspace = (
		current: Session,
		path: string,
		asleepFiles: readonly string[] = sleepingFiles()
	): boolean => {
		const inside = (file: string): boolean => {
			const child = relative(path, file);
			return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
		};
		for (const open of sessions.values()) {
			if (
				open !== current &&
				open.state.buffers.some((buffer) => !!buffer.name && inside(buffer.name))
			) {
				return true;
			}
		}
		return asleepFiles.some(inside);
	};
	// List one folder of the explorer.
	handle('files', (id, path) => session(id).files(text(path)));
	// Watch the folders expanded in the explorer, so it refreshes when their contents change.
	handle('watchDirectories', (id, paths) => {
		if (
			!Array.isArray(paths) ||
			paths.some((path) => typeof path !== 'string' || path.length > 4096)
		) {
			throw new Error('Invalid directory selection.');
		}
		return session(id).watchDirectories(paths);
	});
	handle('findFiles', (id, query) =>
		session(id).findFiles(query === undefined ? '' : text(query))
	);
	handle('cancelFindFiles', (id, scope) =>
		session(id).cancelFindFiles(scope === 'files' ? 'files' : 'all')
	);
	handle('searchText', (id, query, options) => {
		if (
			options !== undefined &&
			(!options || typeof options !== 'object' || Array.isArray(options))
		) {
			throw new Error('Invalid search options.');
		}
		return session(id).searchText(text(query), options as SearchOptions | undefined);
	});
	handle('previewReplacement', (id, token, replacement, selected) => {
		if (!Array.isArray(selected)) {
			throw new Error('Choose matching lines to replace.');
		}
		return session(id).previewReplacement(text(token), text(replacement), selected);
	});
	handle('applyReplacement', (id, token) => session(id).applyReplacement(text(token)));
	handle('openFile', (id, path, line, column) =>
		session(id).openFile(
			text(path),
			line === undefined ? undefined : integer(line, 2_000_000),
			column === undefined ? undefined : integer(column, 2_000_000)
		)
	);
	// Create, rename, copy or delete a file or folder from the explorer.
	handle('fileAction', async (id, action, path, target) => {
		if (
			typeof action !== 'string' ||
			!['createFile', 'createDirectory', 'rename', 'copy', 'delete'].includes(action)
		) {
			throw new Error('Invalid file action.');
		}
		const current = session(id);
		const protectOtherWorkspaces = (path: string): void => {
			if (openInOtherWorkspace(current, path)) {
				throw new Error('Close this file or folder in the other workspace session first.');
			}
		};
		if (action === 'rename' || action === 'delete') {
			protectOtherWorkspaces(await current.path(text(path)));
		}
		const destination = target === undefined ? '' : text(target);
		if ((action === 'rename' || action === 'copy') && destination) {
			// The destination does not exist on disk yet, but a tab can still hold its old
			// contents. Resolve the parent so in-workspace links use the same host path.
			const parent = await current.path(dirname(destination));
			protectOtherWorkspaces(resolve(parent, basename(destination)));
		}
		const selected = await current.fileAction(
			action as FileAction,
			text(path),
			destination,
			trash
		);
		filesChanged(current);
		return selected;
	});
	// Copy files and folders dropped from the operating system into an explorer folder.
	handle('importFiles', async (id, sources, directory) => {
		if (
			!Array.isArray(sources) ||
			!sources.length ||
			sources.length > 1000 ||
			sources.some((source) => typeof source !== 'string' || !source || source.length > 4096)
		) {
			throw new Error('Invalid file selection.');
		}
		const current = session(id);
		const folder = text(directory);
		const asleepFiles = sleepingFiles();
		try {
			return await current.importFiles(sources as string[], folder, (path) =>
				openInOtherWorkspace(current, path, asleepFiles)
			);
		} finally {
			// Some items may have been copied before an error, so refresh either way.
			filesChanged(current);
		}
	});
}
