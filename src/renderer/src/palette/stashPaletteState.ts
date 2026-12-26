export type PendingStashAction =
	{ kind: 'push' } | { kind: 'apply'; ref: string } | { kind: 'drop'; ref: string };

/** Compute busy/message visibility for StashPalette while loading or running a stash action. */
export function stashPaletteViewState({
	loading,
	pendingAction,
	failure,
	filteredCount
}: {
	loading: boolean;
	pendingAction: PendingStashAction | undefined;
	failure: string;
	filteredCount: number;
}): {
	busy: boolean;
	showFailure: boolean;
	showEmpty: boolean;
} {
	const busy = loading || pendingAction !== undefined;
	return {
		busy,
		showFailure: !busy && Boolean(failure),
		showEmpty: !busy && !failure && filteredCount === 0
	};
}
