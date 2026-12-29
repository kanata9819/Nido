import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterGuideCommands } from '../src/renderer/src/palette/guideCommands';
import {
	applyCustomLeaderBindings,
	leaderKeyLabel,
	matchesChord,
	parseCustomLeaderBindings,
	parseLeaderKey,
	validateCustomLeaderBindings
} from '../src/renderer/src/keyboard/customKeybindings';
import type { Item } from '../src/renderer/src/types';

function makeCommand(id: string, key: string): Item {
	return { id, title: id, detail: '', key, run: () => {} };
}

test('parseLeaderKey accepts Space, comma, backslash and defaults to Space', () => {
	assert.equal(parseLeaderKey(' '), ' ');
	assert.equal(parseLeaderKey(','), ',');
	assert.equal(parseLeaderKey('\\'), '\\');
	assert.equal(parseLeaderKey('x'), ' ');
	assert.equal(parseLeaderKey(null), ' ');
	assert.equal(leaderKeyLabel(' '), 'SPACE');
	assert.equal(leaderKeyLabel(','), ',');
	assert.equal(leaderKeyLabel('\\'), '\\');
});

test('parseCustomLeaderBindings and validateCustomLeaderBindings validate single-char maps', () => {
	assert.equal(validateCustomLeaderBindings(''), '');
	assert.equal(validateCustomLeaderBindings('{"Find file": "p", "Close file": ""}'), '');
	assert.notEqual(validateCustomLeaderBindings('not json'), '');
	assert.notEqual(validateCustomLeaderBindings('["a"]'), '');
	assert.notEqual(validateCustomLeaderBindings('{"Find file": "ab"}'), '');
	assert.notEqual(validateCustomLeaderBindings('{"Find file": "p", "Switch file": "p"}'), '');
	assert.equal(validateCustomLeaderBindings('{"Find file": "", "Switch file": ""}'), '');

	assert.deepEqual(
		parseCustomLeaderBindings('{"Find file": "p", "Close file": "", "Invalid": "xy"}'),
		{ 'Find file': 'p', 'Close file': '' }
	);
});

test('applyCustomLeaderBindings overrides keys and clears conflicting default bindings', () => {
	const commands = [
		makeCommand('Find file', 'f'),
		makeCommand('Switch file', 'b'),
		makeCommand('Search in files', 's')
	];
	const updated = applyCustomLeaderBindings(commands, {
		'Find file': 'b',
		'Search in files': ''
	});
	assert.equal(updated.find((c) => c.id === 'Find file')?.key, 'b');
	// Previous holder of 'b' is cleared to avoid duplicate leader keys.
	assert.equal(updated.find((c) => c.id === 'Switch file')?.key, '');
	assert.equal(updated.find((c) => c.id === 'Search in files')?.key, '');
});

test('applyCustomLeaderBindings avoids shadowing the active leader key', () => {
	const commands = [
		makeCommand('Find file', 'f'),
		makeCommand('Settings', ','),
		makeCommand('Search in files', 's')
	];
	const commaLeader = applyCustomLeaderBindings(commands, {}, ',');
	assert.equal(commaLeader.find((c) => c.id === 'Settings')?.key, '.');

	// A custom override matching the active leader key cannot be triggered (double-leader opens commands).
	const shadowed = applyCustomLeaderBindings(commands, { 'Find file': '\\' }, '\\');
	assert.equal(shadowed.find((c) => c.id === 'Find file')?.key, '');
	assert.equal(shadowed.find((c) => c.id === 'Settings')?.key, ',');
});

test('applyCustomLeaderBindings resolves duplicate keys across overrides without duplicates', () => {
	const commands = [
		makeCommand('Find file', 'f'),
		makeCommand('Switch file', 'b'),
		makeCommand('Search in files', 's')
	];
	const updated = applyCustomLeaderBindings(commands, {
		'Find file': 'p',
		'Switch file': 'p',
		'Unknown command': 'p'
	});
	assert.equal(updated.find((c) => c.id === 'Find file')?.key, '');
	assert.equal(updated.find((c) => c.id === 'Switch file')?.key, 'p');
	assert.equal(updated.find((c) => c.id === 'Search in files')?.key, 's');
	const keys = updated.map((c) => c.key).filter(Boolean);
	assert.equal(new Set(keys).size, keys.length);
});

test('filterGuideCommands keeps core commands when rebound outside default guide keys', () => {
	const commands = [
		makeCommand('Find file', 'f'),
		makeCommand('Switch file', 'b'),
		makeCommand('Settings', ',')
	];
	const updated = applyCustomLeaderBindings(commands, { 'Find file': 'p' });
	const shown = filterGuideCommands(updated, ' ');
	assert.deepEqual(
		shown.map((c) => [c.id, c.key]),
		[
			['Find file', 'p'],
			['Switch file', 'b'],
			['Settings', ',']
		]
	);
});

test('matchesChord does not match Ctrl+Shift+<non-ASCII letter> against Ctrl+<non-ASCII letter>', () => {
	assert.equal(
		matchesChord(
			{
				key: 'Ä',
				code: 'Quote',
				ctrlKey: true,
				altKey: false,
				shiftKey: true,
				metaKey: false
			} as KeyboardEvent,
			'Ctrl+Ä'
		),
		false
	);
	assert.equal(
		matchesChord(
			{
				key: 'ä',
				code: 'Quote',
				ctrlKey: true,
				altKey: false,
				shiftKey: false,
				metaKey: false
			} as KeyboardEvent,
			'Ctrl+Ä'
		),
		true
	);
});
