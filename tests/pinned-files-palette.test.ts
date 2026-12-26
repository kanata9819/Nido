import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvePinnedFilesState } from '../src/renderer/src/palette/pinnedFiles';

test('resolvePinnedFilesState keeps cached files for same workspace and reloads when workspaceRoot changes', () => {
	const storage = new Map<string, string>();
	const globalWithStorage = globalThis as { localStorage?: Storage };
	const previous = globalWithStorage.localStorage;
	globalWithStorage.localStorage = {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, value) => {
			storage.set(key, value);
		},
		removeItem: (key) => {
			storage.delete(key);
		},
		clear: () => storage.clear(),
		key: (index) => [...storage.keys()][index] ?? null,
		get length() {
			return storage.size;
		}
	};
	try {
		const cached = { root: '/repoA', files: ['src/a.ts'] };
		assert.deepEqual(
			resolvePinnedFilesState(cached, '/repoA', () => ['should-not-read']),
			['src/a.ts']
		);
		assert.deepEqual(
			resolvePinnedFilesState(cached, '/repoB', (root) => [`${root}/b.ts`]),
			['/repoB/b.ts']
		);
	} finally {
		globalWithStorage.localStorage = previous;
	}
});
