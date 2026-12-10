import { useCallback, useState } from 'react';
import type { Workspace } from '../../../shared/types';
import type { GitHubTab } from './githubModel';

type WorkspaceTabs = {
	tabs: readonly GitHubTab[];
	selected?: { url: string; buffer: number };
};

const emptyTabs: readonly GitHubTab[] = [];

interface GitHubTabs {
	tabs: readonly GitHubTab[];
	selectedUrl?: string;
	showTab: (tab: GitHubTab) => void;
	showFile: () => void;
	closeTab: (url: string) => void;
}

/** GitHub tabs belong to a workspace and never enter Neovim's buffer list. */
export function useGitHubTabs(
	workspaces: Workspace[],
	workspaceId: string,
	buffer: number
): GitHubTabs {
	const [byWorkspace, setByWorkspace] = useState<Record<string, WorkspaceTabs>>({});
	const current = byWorkspace[workspaceId];
	const selected = current?.selected;

	const entries = Object.entries(byWorkspace);
	const openEntries = entries.filter(([id]) =>
		workspaces.some((workspace) => workspace.id === id)
	);
	if (openEntries.length !== entries.length) {
		setByWorkspace(Object.fromEntries(openEntries));
	} else if (current && selected && selected.buffer !== buffer) {
		// Explorer and Neovim navigation can change the current buffer directly.
		setByWorkspace({ ...byWorkspace, [workspaceId]: { tabs: current.tabs } });
	}

	const showFile = useCallback(() => {
		setByWorkspace((previous) => {
			const entry = previous[workspaceId];
			return entry?.selected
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
						selected: { url: tab.url, buffer }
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
						selected: entry.selected?.url === url ? undefined : entry.selected
					}
				};
			});
		},
		[workspaceId]
	);

	return {
		tabs: current?.tabs ?? emptyTabs,
		selectedUrl: selected?.buffer === buffer ? selected.url : undefined,
		showTab,
		showFile,
		closeTab
	};
}
