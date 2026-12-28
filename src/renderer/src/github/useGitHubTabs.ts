import { useCallback, useMemo, useState } from 'react';
import type { BufferInfo, Workspace } from '../../../shared/types';
import type { GitHubTab, GitHubTabLayout } from '../../../shared/github';

type WorkspaceTabs = GitHubTabLayout & { buffer?: number };

const emptyTabs: readonly GitHubTab[] = [];

export type EditorTab = BufferInfo | GitHubTab;
export const tabId = (tab: { id: number } | GitHubTab): number | string =>
	'url' in tab ? tab.url : tab.id;

export interface EditorTabs {
	items: readonly EditorTab[];
	selectedUrl?: string;
	showTab: (tab: GitHubTab) => void;
	move: (source: number | string, target: number | string) => Promise<void>;
}

export function moveEditorTab(
	active: string,
	tabs: EditorTabs | undefined,
	source: string | number,
	target: string | number,
	win?: number
): Promise<void> {
	if (tabs) {
		return tabs.move(source, target);
	}
	if (typeof source === 'number' && typeof target === 'number') {
		return window.nido.moveBuffer(active, source, target, win);
	}
	return Promise.resolve();
}

interface GitHubTabs {
	editorTabs?: EditorTabs;
	layout: Record<string, GitHubTabLayout>;
	selectedUrl?: string;
	showTab: (tab: GitHubTab) => void;
	showFile: () => void;
	closeTab: (url: string) => void;
	updateTitle: (workspaceId: string, url: string, title: string) => void;
}

/** GitHub tabs belong to a workspace and never enter Neovim's buffer list. */
export function useGitHubTabs(
	workspaces: Workspace[],
	workspaceId: string,
	buffer: number | undefined,
	buffers: readonly BufferInfo[]
): GitHubTabs {
	const [knownWorkspaces, setKnownWorkspaces] = useState<Workspace[]>();
	const [byWorkspace, setByWorkspace] = useState<Record<string, WorkspaceTabs>>({});
	const current = byWorkspace[workspaceId];

	if (knownWorkspaces !== workspaces) {
		setKnownWorkspaces(workspaces);
		setByWorkspace(
			Object.fromEntries(
				workspaces.flatMap((workspace) => {
					const entry = byWorkspace[workspace.id] ?? workspace.githubTabs;
					if (!entry) {
						return [];
					}
					return [
						[workspace.id, workspace.sleeping ? { ...entry, buffer: undefined } : entry]
					];
				})
			)
		);
	} else if (current?.selectedUrl && buffer !== undefined && current.buffer !== buffer) {
		// Restore and buffer removal both assign a new backing buffer to the open preview.
		const previousBufferStillOpen = buffers.some(({ id }) => id === current.buffer);
		setByWorkspace({
			...byWorkspace,
			[workspaceId]: previousBufferStillOpen ? { tabs: current.tabs } : { ...current, buffer }
		});
	}

	const layout = useMemo(
		() =>
			Object.fromEntries(
				Object.entries(byWorkspace).flatMap(([id, { tabs, selectedUrl }]) =>
					tabs.length ? [[id, { tabs, selectedUrl }]] : []
				)
			),
		[byWorkspace]
	);

	const showFile = useCallback(() => {
		setByWorkspace((previous) => {
			const entry = previous[workspaceId];
			return entry?.selectedUrl
				? { ...previous, [workspaceId]: { tabs: entry.tabs } }
				: previous;
		});
	}, [workspaceId]);

	const showTab = useCallback(
		(tab: GitHubTab): void => {
			setByWorkspace((previous) => {
				const tabs = previous[workspaceId]?.tabs ?? emptyTabs;
				return {
					...previous,
					[workspaceId]: {
						tabs: tabs.some(({ url }) => url === tab.url) ? tabs : [...tabs, tab],
						selectedUrl: tab.url,
						buffer
					}
				};
			});
		},
		[workspaceId, buffer]
	);

	const closeTab = useCallback(
		(url: string): void => {
			setByWorkspace((previous) => {
				const entry = previous[workspaceId];
				if (!entry) {
					return previous;
				}
				return {
					...previous,
					[workspaceId]: {
						tabs: entry.tabs.filter((tab) => tab.url !== url),
						selectedUrl: entry.selectedUrl === url ? undefined : entry.selectedUrl,
						buffer: entry.buffer
					}
				};
			});
		},
		[workspaceId]
	);

	const updateTitle = useCallback((id: string, url: string, title: string): void => {
		setByWorkspace((previous) => {
			const entry = previous[id];
			const tab = entry?.tabs.find((tab) => tab.url === url);
			if (!entry || !tab || tab.title === title) {
				return previous;
			}
			return {
				...previous,
				[id]: {
					...entry,
					tabs: entry.tabs.map((existing) =>
						existing === tab ? { ...tab, title } : existing
					)
				}
			};
		});
	}, []);

	const tabs = current?.tabs ?? emptyTabs;
	const selectedUrl = current?.selectedUrl;
	const editorTabs = useMemo<EditorTabs | undefined>(() => {
		if (!tabs.length) {
			return;
		}
		const items: EditorTab[] = [...buffers];
		tabs.forEach((tab, index) =>
			items.splice((tab.filesBefore ?? buffers.length) + index, 0, tab)
		);
		return {
			items,
			selectedUrl,
			showTab,
			async move(source, target) {
				const from = items.findIndex((tab) => tabId(tab) === source);
				const to = items.findIndex((tab) => tabId(tab) === target);
				if (from < 0 || to < 0 || from === to) {
					return;
				}
				const next = [...items];
				next.splice(to, 0, ...next.splice(from, 1));
				// Neovim only knows files. Move a file there only if it crossed another file.
				if (typeof source === 'number') {
					const files = next.filter((tab) => 'id' in tab);
					const destination = buffers[files.findIndex((file) => file.id === source)];
					if (destination.id !== source) {
						await window.nido.moveBuffer(workspaceId, source, destination.id);
					}
				}
				let filesBefore = 0;
				const ordered: GitHubTab[] = [];
				for (const tab of next) {
					if ('id' in tab) {
						filesBefore++;
					} else {
						ordered.push({
							...tab,
							filesBefore: filesBefore === buffers.length ? undefined : filesBefore
						});
					}
				}
				setByWorkspace((previous) => {
					const entry = previous[workspaceId];
					if (entry?.tabs !== tabs) {
						return previous;
					}
					return { ...previous, [workspaceId]: { ...entry, tabs: ordered } };
				});
			}
		};
	}, [buffers, tabs, selectedUrl, showTab, workspaceId]);

	return useMemo(
		() => ({
			editorTabs,
			layout,
			selectedUrl,
			showTab,
			showFile,
			closeTab,
			updateTitle
		}),
		[editorTabs, layout, selectedUrl, showTab, showFile, closeTab, updateTitle]
	);
}
