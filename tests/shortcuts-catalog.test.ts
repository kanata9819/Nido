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
