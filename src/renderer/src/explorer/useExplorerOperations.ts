import { useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Workspace } from '../../../shared/types';
import type { FileRequest } from './ExplorerCommands';
import type { getVisibleEntries } from './sidebarTree';
import { copyName } from './explorerPaths';

type ExplorerEntry = ReturnType<typeof getVisibleEntries>[number];

/** The explorer's file commands (new file or folder, rename, copy, move, delete) and their dialog. */
export function useExplorerOperations({
	workspace,
	selectedEntry,
	tree,
	invalidate,
	setSelected,
	setExpanded
}: {
	workspace: Workspace;
	selectedEntry: ExplorerEntry | undefined;
	tree: RefObject<HTMLDivElement | null>;
	invalidate: () => void;
	setSelected: Dispatch<SetStateAction<string>>;
	setExpanded: Dispatch<SetStateAction<Set<string>>>;
}): {
	operation: { request?: FileRequest } | undefined;
	setOperation: Dispatch<SetStateAction<{ request?: FileRequest } | undefined>>;
	clipboard: { path: string; name: string; cut: boolean; directory: boolean } | undefined;
	commands: { title: string; key: string; disabled?: boolean; run: () => void }[];
	closeOperation: () => void;
	onDone: (path: string, request?: FileRequest) => void;
} {
	const [operation, setOperation] = useState<{ request?: FileRequest }>();
	const [clipboard, setClipboard] = useState<{
		path: string;
		name: string;
		cut: boolean;
		directory: boolean;
	}>();
	let targetDirectory = '';
	if (selectedEntry?.directory) {
		targetDirectory = selectedEntry.path;
	} else if (selectedEntry) {
		targetDirectory = selectedEntry.path.replace(/[\\/]?[^\\/]+$/, '');
	}
	const separator = workspace.root.includes('\\') ? '\\' : '/';
	const pathInTargetDirectory = (name: string): string =>
		targetDirectory ? `${targetDirectory}${separator}${name}` : name;
	const closeOperation = (): void => {
		setOperation(undefined);
		requestAnimationFrame(() => tree.current?.focus());
	};
	const requestFileOperation = (
		action: FileRequest['action'],
		title: string,
		value: string,
		path = selectedEntry?.path || '',
		pasteCut = false
	): void => setOperation({ request: { action, title, value, path, pasteCut } });
	const copySelectedEntry = (cut: boolean): void => {
		if (!selectedEntry) {
			return;
		}
		setClipboard({
			path: selectedEntry.path,
			name: selectedEntry.name,
			cut,
			directory: selectedEntry.directory
		});
		closeOperation();
	};
	const pasteClipboard = (): void => {
		if (!clipboard) {
			return;
		}
		const destination = pathInTargetDirectory(clipboard.name);
		const sourcePath = clipboard.path.replace(/\\/g, '/');
		const destinationPath = destination.replace(/\\/g, '/');
		let destinationName = destination;
		if (sourcePath === destinationPath) {
			if (clipboard.cut) {
				// Moving a file into the folder it is already in changes nothing.
				if (operation) {
					closeOperation();
				}
				return;
			}
			// Pasting beside the original must suggest a new name instead of overwriting it.
			destinationName = pathInTargetDirectory(copyName(clipboard.name, clipboard.directory));
		}
		requestFileOperation(
			clipboard.cut ? 'rename' : 'copy',
			clipboard.cut ? 'Move here' : 'Paste copy',
			destinationName,
			clipboard.path,
			clipboard.cut
		);
	};
	const commands = [
		{
			title: 'New file',
			key: 'a',
			run: () => requestFileOperation('createFile', 'New file', pathInTargetDirectory(''))
		},
		{
			title: 'New folder',
			key: 'A',
			run: () =>
				requestFileOperation('createDirectory', 'New folder', pathInTargetDirectory(''))
		},
		{
			title: 'Rename',
			key: 'r',
			disabled: !selectedEntry,
			run: () => requestFileOperation('rename', 'Rename', selectedEntry!.name)
		},
		{
			title: 'Move to…',
			key: 'm',
			disabled: !selectedEntry,
			run: () => requestFileOperation('rename', 'Move to…', selectedEntry!.path)
		},
		{ title: 'Copy', key: 'c', disabled: !selectedEntry, run: () => copySelectedEntry(false) },
		{ title: 'Cut', key: 'x', disabled: !selectedEntry, run: () => copySelectedEntry(true) },
		{ title: 'Paste', key: 'p', disabled: !clipboard, run: pasteClipboard },
		{
			title: 'Delete',
			key: 'd',
			disabled: !selectedEntry,
			run: () => requestFileOperation('delete', 'Delete', '', selectedEntry!.path)
		}
	];

	const finishFileOperation = (selected: string, request?: FileRequest): void => {
		invalidate();
		setSelected(selected);
		setExpanded((old) => {
			const next = new Set(old);
			if (request?.action === 'rename' || request?.action === 'delete') {
				const source = request.path;
				// Expanded descendants move with their folder, or disappear with a deletion.
				for (const folder of old) {
					if (folder === source || folder.startsWith(source + separator)) {
						next.delete(folder);
						if (request.action === 'rename') {
							next.add(selected + folder.slice(source.length));
						}
					}
				}
			}
			const ancestorSegments = selected.split(separator);
			ancestorSegments.pop();
			while (ancestorSegments.length) {
				next.add(ancestorSegments.join(separator));
				ancestorSegments.pop();
			}
			return next;
		});
		if (clipboard && (request?.action === 'rename' || request?.action === 'delete')) {
			const source = request.path;
			if (clipboard.path === source || clipboard.path.startsWith(source + separator)) {
				if (request.action === 'delete' || request.pasteCut) {
					setClipboard(undefined);
				} else {
					// A rename may affect the copied entry itself or an ancestor.
					const path = selected + clipboard.path.slice(source.length);
					setClipboard({
						...clipboard,
						path,
						name: path.slice(path.lastIndexOf(separator) + 1)
					});
				}
			}
		}
	};

	return {
		operation,
		setOperation,
		clipboard,
		commands,
		closeOperation,
		onDone: finishFileOperation
	};
}
