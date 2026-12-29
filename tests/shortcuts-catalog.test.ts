import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	resolveShortcutCatalog,
	shortcutCatalog
} from '../src/renderer/src/palette/shortcutCatalog';
import { japanese } from '../src/shared/i18n';

test('shortcutCatalog entries are non-empty and translated in Japanese', () => {
	assert.ok(shortcutCatalog.length >= 30);
	for (const entry of shortcutCatalog) {
		assert.ok(entry.category.trim(), 'Missing category');
		assert.ok(entry.title.trim(), 'Missing title');
		assert.ok(entry.keys.trim(), 'Missing keys');
		assert.ok(
			Object.hasOwn(japanese, entry.category),
			`Missing Japanese translation for category: ${entry.category}`
		);
		assert.ok(
			Object.hasOwn(japanese, entry.title),
			`Missing Japanese translation for title: ${entry.title}`
		);
	}
});

test('resolveShortcutCatalog reflects custom leaderKey and customLeaderBindings', () => {
	const resolved = resolveShortcutCatalog(',', {
		'Find file': 'p',
		'Close file': ''
	});
	assert.equal(resolved.find((e) => e.title === 'Open leader menu')?.keys, ',');
	assert.equal(resolved.find((e) => e.title === 'All commands')?.keys, 'Ctrl+Shift+P · , ,');
	assert.equal(resolved.find((e) => e.title === 'Settings')?.keys, ', .');
	assert.equal(resolved.find((e) => e.title === 'Find file')?.keys, 'Ctrl+P · , p');
	assert.equal(resolved.find((e) => e.title === 'Close file')?.keys, '');
});

test('resolveShortcutCatalog ignores unknown leader claims, avoids duplicate leader display, and shows customGlobalShortcuts', () => {
	const resolved = resolveShortcutCatalog(
		' ',
		{
			UnknownCommand: 'f',
			'Find file': 'p',
			'Switch file': 'p'
		},
		{
			'Run task': 'Ctrl+Alt+T',
			'Custom command': 'Ctrl+Alt+Z'
		}
	);
	// Duplicate leader key 'p' only shows on the winning command ('Switch file').
	assert.equal(resolved.find((e) => e.title === 'Switch file')?.keys, 'Space p');
	assert.equal(resolved.find((e) => e.title === 'Find file')?.keys, 'Ctrl+P');
	// Run task includes Space r and the custom global shortcut.
	assert.equal(
		resolved.find((e) => e.title === 'Run task')?.keys,
		'Ctrl+Shift+B · Space r · Ctrl+Alt+T'
	);
	// Unknown custom global shortcut is appended.
	assert.equal(resolved.find((e) => e.title === 'Custom command')?.keys, 'Ctrl+Alt+Z');
});

test('resolveShortcutCatalog includes custom leader bindings for live commands outside the static catalog', () => {
	const resolved = resolveShortcutCatalog(
		' ',
		{ 'Git stashes': 'f' },
		{ 'Git stashes': 'Ctrl+Alt+S' },
		new Set(['Git stashes'])
	);
	// Built-in 'Find file' loses 'Space f' because 'Git stashes' claimed 'f'.
	assert.equal(resolved.find((e) => e.title === 'Find file')?.keys, 'Ctrl+P');
	// 'Git stashes' appears once with both leader and global shortcuts merged.
	const stashes = resolved.filter((e) => e.title === 'Git stashes');
	assert.equal(stashes.length, 1);
	assert.equal(stashes[0].keys, 'Space f · Ctrl+Alt+S');
});
