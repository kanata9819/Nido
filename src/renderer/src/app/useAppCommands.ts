import { useCallback, useMemo } from 'react';
import { useI18n } from '../i18n';
import { buildItems, buildProblemItems, filterItems } from '../palette/commands';
import type { CommandsCallbacks } from '../palette/commandItems';
import type { CustomLeaderBindings, LeaderKey } from '../keyboard/customKeybindings';
import type { FileEntry, Workspace } from '../../../shared/types';
import type { Item, Panel, WorkspaceState } from '../types';

type Callbacks = CommandsCallbacks & { reorderWorkspace: (id: string, target: string) => void };

const emptyItems: Item[] = [];

/**
 * Every command, and the items of the open palette filtered by its query. Commands and palette
 * items are memoized on their data inputs and skipped while neither a palette nor the leader
 * menu is open.
 */
export function useAppCommands({
	active,
	panel,
	leader,
	workspaces,
	fileList,
	state,
	query,
	runThenFocus,
	callbacks,
	customLeaderBindings,
	leaderKey
}: {
	active: string;
	panel: Panel;
	leader: boolean;
	workspaces: Workspace[];
	fileList: FileEntry[];
	state: WorkspaceState;
	query: string;
	/** Runs a session request, then returns focus to the editor if nothing stole it. */
	runThenFocus: (request: () => Promise<unknown>) => void;
	callbacks: Callbacks;
	customLeaderBindings?: CustomLeaderBindings;
	leaderKey?: LeaderKey;
}): { commands: Item[]; filtered: Item[] } {
	const t = useI18n();
	const openProblem = useCallback(
		(index: number): void =>
			runThenFocus(() =>
				window.nido.openProblem(active, index + 1, state.diagnosticsVersion!)
			),
		[active, state.diagnosticsVersion, runThenFocus]
	);
	const problemItems = useMemo(
		() =>
			panel === 'problems' ? buildProblemItems(state.problems, openProblem, t) : emptyItems,
		[panel, state.problems, openProblem, t]
	);
	const filteredProblems = useMemo(
		() => (panel === 'problems' ? filterItems(problemItems, query) : emptyItems),
		[panel, problemItems, query]
	);
	const { buffers, current, filetype, indentation, lsp } = state;
	return useMemo(() => {
		if (!panel && !leader) {
			return { commands: emptyItems, filtered: emptyItems };
		}
		const { commands, filtered } = buildItems(
			active,
			panel,
			workspaces,
			fileList,
			{ buffers, current, filetype, indentation, lsp } as WorkspaceState,
			query,
			callbacks,
			t,
			{ items: problemItems, filtered: filteredProblems },
			customLeaderBindings,
			leaderKey
		);
		return { commands, filtered };
	}, [
		active,
		panel,
		leader,
		workspaces,
		fileList,
		buffers,
		current,
		filetype,
		indentation,
		lsp,
		query,
		callbacks,
		t,
		problemItems,
		filteredProblems,
		customLeaderBindings,
		leaderKey
	]);
}
