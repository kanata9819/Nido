import { useCallback, useMemo, useState } from 'react';
import type { Workspace } from '../../../shared/types';
import type { GitHubTab, GitHubTabLayout } from '../../../shared/github';

type WorkspaceTabs = GitHubTabLayout & { buffer?: number };

const emptyTabs: readonly GitHubTab[] = [];

interface GitHubTabs {
	layout: Record<string, GitHubTabLayout>;
	tabs: readonly GitHubTab[];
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
	buffers: readonly { id: number }[]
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

	return {
		layout,
		tabs: current?.tabs ?? emptyTabs,
		selectedUrl: current?.selectedUrl,
		showTab,
		showFile,
		closeTab,
		updateTitle
	};
}
