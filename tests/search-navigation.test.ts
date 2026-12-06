import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesGlobFilter, parseGlobFilter } from '../src/shared/glob';

test('parseGlobFilter and matchesGlobFilter handle include, exclude, and nested globs', () => {
	const empty = parseGlobFilter('');
	assert.equal(matchesGlobFilter('src/app.ts', empty), true);

	const tsOnly = parseGlobFilter('*.ts, !*.test.ts');
	assert.equal(matchesGlobFilter('src/app.ts', tsOnly), true);
	assert.equal(matchesGlobFilter('src/app.test.ts', tsOnly), false);
	assert.equal(matchesGlobFilter('src/app.css', tsOnly), false);

	const nested = parseGlobFilter('src/**/*.tsx, !**/popups/**');
	assert.equal(matchesGlobFilter('src/renderer/Editor.tsx', nested), true);
	assert.equal(matchesGlobFilter('src/renderer/popups/Hover.tsx', nested), false);
	assert.equal(matchesGlobFilter('tests/app.tsx', nested), false);

	const windowsPath = parseGlobFilter('src/*.ts');
	assert.equal(matchesGlobFilter('src\\main.ts', windowsPath), true);
});
