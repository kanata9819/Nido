import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NidoEvent } from '../src/shared/types';
import {
	autoSaveDelayMs,
	shouldSaveSwitchedWorkspace,
	startDelayedAutoSave
} from '../src/renderer/src/app/useAutoSave';

test('afterDelay auto-save debounces across subsequent edits in the active workspace', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let listener: ((event: NidoEvent) => void) | undefined;
	let unsubscribed = false;
	let saves = 0;

	const stop = startDelayedAutoSave({
		workspaceId: 'ws-1',
		save: () => {
			saves++;
		},
		subscribe: (cb) => {
			listener = cb;
			return () => {
				unsubscribed = true;
				listener = undefined;
			};
		}
	});

	// Edit again 1200ms after the first edit: must reset the 1500ms timer.
	t.mock.timers.tick(1200);
	assert.equal(saves, 0);
	listener!({
		type: 'redraw',
		id: 'ws-1',
		events: [
			['nido_edit', []],
			['flush', []]
		]
	});

	// 650ms after the second edit (1850ms after the first): still must not save.
	t.mock.timers.tick(650);
	assert.equal(saves, 0);

	// Non-edit redraws and edits from other workspaces must not reset the timer.
	listener!({ type: 'redraw', id: 'ws-1', events: [['flush', []]] });
	listener!({
		type: 'redraw',
		id: 'ws-2',
		events: [
			['nido_edit', []],
			['flush', []]
		]
	});

	// 849ms more (1499ms after the second edit): still not saved.
	t.mock.timers.tick(849);
	assert.equal(saves, 0);

	// 1ms more (1500ms after the second edit): saves once.
	t.mock.timers.tick(1);
	assert.equal(saves, 1);

	stop();
	assert.equal(unsubscribed, true);
});

test('stopping delayed auto-save cancels pending timers', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let saves = 0;
	const stop = startDelayedAutoSave({
		workspaceId: 'ws-1',
		save: () => {
			saves++;
		},
		subscribe: () => () => {}
	});

	t.mock.timers.tick(autoSaveDelayMs - 100);
	stop();
	t.mock.timers.tick(500);
	assert.equal(saves, 0);
});

test('switching away from a modified workspace flushes auto-save when enabled', () => {
	assert.equal(
		shouldSaveSwitchedWorkspace(
			{
				autoSave: 'afterDelay',
				active: 'ws-1',
				kind: 'editor',
				sleeping: false,
				hasModifiedNamedBuffers: true
			},
			'ws-2'
		),
		true
	);
	assert.equal(
		shouldSaveSwitchedWorkspace(
			{
				autoSave: 'onFocusChange',
				active: 'ws-1',
				kind: 'editor',
				sleeping: false,
				hasModifiedNamedBuffers: true
			},
			'ws-2'
		),
		true
	);
	assert.equal(
		shouldSaveSwitchedWorkspace(
			{
				autoSave: 'off',
				active: 'ws-1',
				kind: 'editor',
				sleeping: false,
				hasModifiedNamedBuffers: true
			},
			'ws-2'
		),
		false
	);
	assert.equal(
		shouldSaveSwitchedWorkspace(
			{
				autoSave: 'afterDelay',
				active: 'ws-1',
				kind: 'editor',
				sleeping: false,
				hasModifiedNamedBuffers: true
			},
			'ws-1'
		),
		false
	);
});
