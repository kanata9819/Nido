import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFuzzyMatcher, fuzzyMatch, fuzzyMatchFile } from '../src/shared/fuzzy';
import { filterItems } from '../src/renderer/src/palette/commands';
import { recentFilePaths, rememberFile } from '../src/renderer/src/palette/recentFiles';
import type { Item } from '../src/renderer/src/types';

function makeItem(title: string, detail = '', recent = false): Item {
	return {
		key: '',
		title,
		detail,
		recent,
		run: () => {}
	};
}

test('fuzzyMatch supports subsequence, camelCase, path boundaries and space-separated tokens', () => {
	const camel = fuzzyMatch('EditorArea.tsx', 'eat');
	assert.ok(camel);
	assert.deepEqual(camel.indices, [0, 6, 11]);

	const slash = fuzzyMatch('src\\renderer\\src\\editor\\Editor.tsx', 'src/ed/editor');
	assert.ok(slash);

	const multi = fuzzyMatch('src/renderer/src/palette/PaletteItem.tsx', 'palette tsx');
	assert.ok(multi);
	assert.ok(multi.indices.length >= 10);

	assert.equal(fuzzyMatch('Editor.tsx', 'xyz'), null);
	assert.equal(fuzzyMatch('short', 'longerthan'), null);
	// Space-separated tokens must appear in order from left to right.
	assert.equal(fuzzyMatch('src\\main\\index.ts', 'index.ts src'), null);
	assert.equal(fuzzyMatch('Convert line endings to LF', 'Convert line endings to CRLF'), null);
	assert.equal(
		fuzzyMatch('C:\\Users\\runner\\nido-problems\\sample.txt:3:2', 'Sample error'),
		null
	);

	// Multi-token queries match directory segments before basename tokens without stranding later tokens.
	assert.ok(fuzzyMatch('src/search/useWorkspaceSearch.ts', 'search use'));
	assert.ok(fuzzyMatch('foo/bar/foo.ts', 'foo bar'));
	assert.ok(fuzzyMatch('src/app/App.tsx', 'app app'));
	assert.ok(fuzzyMatch('src/a_b/c_a.ts', 'a b'));
});

test('prepared queries keep token bounds and highlights independent across candidates', () => {
	const match = createFuzzyMatcher('  SRC/  日 ');
	const first = match('src\\folder\\日.ts');
	assert.equal(match('日/src/'), null);
	assert.deepEqual(match('src/日')?.indices, [0, 1, 2, 3, 4]);
	assert.deepEqual(first?.indices, [0, 1, 2, 3, 11]);
});

test('fuzzyMatchFile ranks filename matches above deeper directory matches', () => {
	const direct = fuzzyMatchFile('Editor.tsx', 'src/renderer/src/editor/Editor.tsx', 'editor');
	const nested = fuzzyMatchFile('index.ts', 'src/renderer/src/editor/index.ts', 'editor');
	assert.ok(direct && nested);
	assert.ok(direct.score > nested.score);
});

test('filterItems ranks title matches and recent items first and attaches match indices', () => {
	const items = [
		makeItem('Other command', 'Contains editor in detail'),
		makeItem('Editor settings', 'Configure editor'),
		makeItem('Editor settings recent', 'Configure editor', true)
	];
	const results = filterItems(items, 'edset');
	assert.equal(results.length, 2);
	assert.equal(results[0].title, 'Editor settings recent');
	assert.equal(results[1].title, 'Editor settings');
	assert.ok(results[0].titleMatches && results[0].titleMatches.length === 5);
});

test('recentFiles remembers files in MRU order per workspace', () => {
	const store = new Map<string, string>();
	const previous = globalThis.localStorage;
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value)
		}
	});
	try {
		rememberFile('C:\\Work\\Nido', 'src/a.ts');
		rememberFile('C:\\Work\\Nido', 'src/b.ts');
		rememberFile('C:\\Work\\Nido', 'src\\a.ts');
		rememberFile('C:\\Work\\Other', 'README.md');

		assert.deepEqual(recentFilePaths('c:/work/nido/'), ['src\\a.ts', 'src/b.ts']);
		assert.deepEqual(recentFilePaths('C:\\Work\\Other'), ['README.md']);

		const upper = '\\\\wsl.localhost\\Ubuntu\\home\\me\\Repo';
		const lower = '//wsl$/ubuntu/home/me/repo';
		rememberFile(upper, 'upper.ts');
		rememberFile(lower, 'lower.ts');
		assert.deepEqual(recentFilePaths('//wsl$/UBUNTU/home/me/Repo/'), ['upper.ts']);
		assert.deepEqual(recentFilePaths('//wsl.localhost/Ubuntu/home/me/repo'), ['lower.ts']);
		rememberFile(upper, 'upper.ts', false);
		assert.deepEqual(recentFilePaths(upper), []);
		assert.deepEqual(recentFilePaths(lower), ['lower.ts']);
	} finally {
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: previous
		});
	}
});

test('Quick Open keeps source offsets when lowercase expands a character', () => {
	const name = 'İx.ts';
	assert.deepEqual(fuzzyMatch(name, 'ix')?.indices, [0, 1]);
	assert.deepEqual(fuzzyMatchFile(name, name, 's')?.indices, [4]);
	assert.deepEqual(fuzzyMatch(name, 'İ x')?.indices, [0, 1]);
	assert.equal(fuzzyMatch(name, 'İx.tx'), null);
});

test('fuzzy matching never combines surrogate halves across characters', () => {
	assert.equal(fuzzyMatchFile('😁🈀.ts', '😁🈀.ts', '😀'), null);
	assert.deepEqual(fuzzyMatch('a😀b.ts', '😀 b')?.indices, [1, 2, 3]);
	assert.deepEqual(fuzzyMatch('𠮷野.ts', '野')?.indices, [2]);
});
