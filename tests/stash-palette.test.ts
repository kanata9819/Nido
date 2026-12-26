import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stashPaletteViewState } from '../src/renderer/src/palette/stashPaletteState';

test('stashPaletteViewState marks busy and hides stale failure/empty state during pendingAction', () => {
	assert.deepEqual(
		stashPaletteViewState({
			loading: false,
			pendingAction: { kind: 'push' },
			failure: 'Previous error',
			filteredCount: 0
		}),
		{
			busy: true,
			showFailure: false,
			showEmpty: false
		}
	);

	assert.deepEqual(
		stashPaletteViewState({
			loading: false,
			pendingAction: undefined,
			failure: 'Stash failed',
			filteredCount: 2
		}),
		{
			busy: false,
			showFailure: true,
			showEmpty: false
		}
	);

	assert.deepEqual(
		stashPaletteViewState({
			loading: false,
			pendingAction: undefined,
			failure: '',
			filteredCount: 0
		}),
		{
			busy: false,
			showFailure: false,
			showEmpty: true
		}
	);
});
